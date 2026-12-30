/**
 * The Dive map's base-map tiles, kept by MARP (#393): on the file server when one is set up
 * (MARP#40), on this server's disk when not.
 *
 * The map asks MARP for its tiles rather than the tile servers, and MARP fetches each one
 * once, keeps it and serves the kept one to everyone after -- so a view anybody has
 * looked at loads from here, and still draws when this server has no internet connection.
 * Only tiles somebody actually looked at are fetched: nothing is downloaded ahead.
 *
 * A tile older than REFRESH_DAYS is still served, and fetched again behind it. When the tile
 * server cannot be reached, the kept tile is served whatever its age.
 *
 * The tiles may use at most the size set in the admin panel (`map_tile_settings`). Past it,
 * the oldest kept tiles are removed until they use 90% of it -- the gap keeps the cache
 * from removing one tile for every new one.
 *
 * @fileoverview Fetch, keep and serve map tiles.
 * @module service/map-tile-cache
 */

'use strict';

const db = require('../model');
const fileServer = require('./file-server.service');
const onDisk = require('./map-tile-storage/on-disk');
const onFileServer = require('./map-tile-storage/on-file-server');

const REFRESH_DAYS = 60;
const TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;   // until the setting can be read
const SETTINGS_SECONDS = 60;                        // the setting is read again at most this often
// Who is asking, as OpenStreetMap's tile policy asks of a client. Names the application only.
const USER_AGENT = 'MARP-API map tile cache (marine survey software)';

/* A tile's box in Web Mercator metres, for the servers that draw a box rather than serve a tile. */
const HALF = 20037508.342789244;
function box(z, x, y) {
    const size = (2 * HALF) / 2 ** z;
    const west = -HALF + x * size;
    const north = HALF - y * size;
    return [west, north - size, west + size, north];
}

/**
 * The base maps and overlays the Dive map draws, by the name it asks for. `maxZoom` is the
 * closest each one has anything to show; the map enlarges that tile further in.
 */
const LAYERS = {
    osm: { ext: 'png', maxZoom: 19, url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png` },
    ocean: {
        ext: 'jpg', maxZoom: 13,
        url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/${z}/${y}/${x}`,
    },
    // GEBCO is a ~450 m grid: past zoom 12 a tile is the same picture enlarged.
    gebco: {
        ext: 'png', maxZoom: 12,
        url: (z, x, y) => 'https://wms.gebco.net/mapserv?service=WMS&request=GetMap&version=1.3.0&layers=GEBCO_LATEST'
            + `&styles=&format=image/png&transparent=false&crs=EPSG:3857&width=256&height=256&bbox=${box(z, x, y).join(',')}`,
    },
    relief: {
        ext: 'png', maxZoom: 18,
        url: (z, x, y) => 'https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_global_mosaic_hillshade/ImageServer/exportImage'
            + `?bbox=${box(z, x, y).join(',')}&bboxSR=3857&imageSR=3857&size=256,256&format=png&f=image`,
    },
};

/** The name a tile is kept under, or null for a layer or a tile that does not exist. */
function nameOf(layer, z, x, y) {
    const l = LAYERS[layer];
    if (!l || !Number.isInteger(z) || z < 0 || z > l.maxZoom) return null;
    const n = 2 ** z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) return null;
    return `${layer}/${z}/${x}/${y}.${l.ext}`;
}

/* One fetch per tile at a time: a map asks for the same tile from several browsers at once. */
const inFlight = new Map();

/**
 * Fetch a tile from its server and keep it. Resolves to what to serve, or rejects.
 *
 * @returns {Promise<{file: string}|{bytes: Buffer}>}
 */
function fetchAndKeep(layer, z, x, y, name) {
    if (inFlight.has(name)) return inFlight.get(name);
    const work = (async () => {
        const response = await fetch(LAYERS[layer].url(z, x, y), {
            headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const type = response.headers.get('content-type') || '';
        // A real picture only: an error page or a refusal is never kept in a tile's place.
        if (!response.ok || !type.startsWith('image/')) throw new Error(`${layer} tile ${z}/${x}/${y}: ${response.status} ${type}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        try {
            return await storage().keep(name, bytes, `image/${typeOf(layer)}`);
        } catch (error) {
            // The map draws whether or not the tile could be kept.
            if (error instanceof fileServer.FileServerError) return { bytes };
            throw error;
        }
    })().finally(() => inFlight.delete(name));
    inFlight.set(name, work);
    return work;
}

const typeOf = (layer) => (LAYERS[layer].ext === 'jpg' ? 'jpeg' : 'png');

/**
 * What to serve for a tile: the kept one, fetching it first when there is none.
 *
 * @param {string} layer - One of LAYERS.
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @param {Object} [options]
 * @param {boolean} [options.mayRedirect] - The asker is a browser, which can be sent to the file server.
 * @returns {Promise<{type: string, file?: string, bytes?: Buffer, redirect?: string}|null>} null
 *   for a tile that does not exist.
 * @throws {Error} When there is no kept tile and the tile server cannot give one.
 */
async function tile(layer, z, x, y, { mayRedirect = false } = {}) {
    const name = nameOf(layer, z, x, y);
    if (!name) return null;
    const type = typeOf(layer);
    await fileServer.ready();
    const store = storage();
    let kept = null;
    try {
        const direct = mayRedirect && store.direct ? await store.direct(name) : { url: null };
        if (direct?.url) kept = { storedAt: direct.storedAt, redirect: direct.url };
        else if (direct) kept = await store.find(name);
    } catch (error) {
        if (!(error instanceof fileServer.FileServerError)) throw error;
    }
    if (!kept) return { ...(await fetchAndKeep(layer, z, x, y, name)), type };
    if (Date.now() - kept.storedAt > REFRESH_DAYS * 864e5) {
        fetchAndKeep(layer, z, x, y, name).catch(() => { /* the kept one goes on being served */ });
    }
    const { storedAt, size, sha256, ...serve } = kept;
    return { ...serve, type };
}

/* ---------------------------------------------------------------- the size cap */

const maxBytesNow = async () => (await readSettings()).maxBytes;
const disk = onDisk(maxBytesNow);
const server = onFileServer(maxBytesNow);
const storage = () => (fileServer.isSetUp() ? server : disk);

let settings = null;          // { maxBytes, changedAt, changedBy, readAt }
async function readSettings(fresh = false) {
    if (!fresh && settings && Date.now() - settings.readAt < SETTINGS_SECONDS * 1000) return settings;
    try {
        const [row] = await db.sequelize.query(
            'SELECT max_bytes, changed_at, changed_by_user_id FROM map_tile_settings WHERE id = 1',
            { type: db.Sequelize.QueryTypes.SELECT });
        settings = { maxBytes: Number(row.max_bytes), changedAt: row.changed_at, changedBy: row.changed_by_user_id, readAt: Date.now() };
    } catch (e) {
        // No setting to read (the migration has not run): the default, asked again later.
        settings = { maxBytes: DEFAULT_MAX_BYTES, changedAt: null, changedBy: null, readAt: Date.now() };
    }
    return settings;
}

/**
 * The limit, what the tiles use now, and where they are: what the admin page shows. The use is
 * null when the file server is not answering.
 */
async function status() {
    const s = await readSettings(true);
    await fileServer.ready();
    const store = storage();
    let now = { bytes: null, tiles: null };
    try { now = await store.usage(); } catch (error) { if (!(error instanceof fileServer.FileServerError)) throw error; }
    return {
        maxBytes: s.maxBytes, totalBytes: now.bytes, tiles: now.tiles, changedAt: s.changedAt,
        storageLocation: store.location(), onFileServer: store === server,
    };
}

/**
 * Set the limit, and bring the tiles under it at once when it was lowered.
 *
 * @param {number} maxBytes - At least 100 MiB.
 * @param {number|null} userId - Who changed it.
 * @returns {Promise<Object>} {@link status}, with `eviction`: null when the file server was not
 *   answering, which is told the new limit when it does.
 * @throws {TypeError} For a limit that is not a whole number of bytes, 100 MiB or more.
 */
async function updateSettings(maxBytes, userId) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 100 * 1024 * 1024) {
        throw new TypeError('maxBytes must be a whole number of bytes, at least 100 MiB.');
    }
    await db.sequelize.query(
        'UPDATE map_tile_settings SET max_bytes = :maxBytes, changed_by_user_id = :userId, changed_at = NOW() WHERE id = 1',
        { replacements: { maxBytes, userId: userId ?? null } });
    await readSettings(true);
    let eviction = null;
    try { eviction = await storage().enforce(); } catch (error) { if (!(error instanceof fileServer.FileServerError)) throw error; }
    return { ...(await status()), eviction };
}

/** Tell the file servers the limit now, when it or they have changed. */
const tell = () => server.tell();

module.exports = { tile, LAYERS, status, updateSettings, tell };
