/**
 * The Dive map's base-map tiles, kept on this server (#393).
 *
 * The map asks MARP for its tiles rather than the tile servers, and MARP fetches each one
 * once, keeps it on disk and serves it from there to everyone after -- so a view anybody has
 * looked at loads from here, and still draws when this server has no internet connection.
 * Only tiles somebody actually looked at are fetched: nothing is downloaded ahead.
 *
 * A tile older than REFRESH_DAYS is still served, and fetched again behind it. When the tile
 * server cannot be reached, the kept tile is served whatever its age.
 *
 * The tiles may use at most the size set in the admin panel (`map_tile_settings`). Past it,
 * the oldest kept tiles are removed until they use REDUCE_TO of it -- the gap keeps the cache
 * from removing one tile for every new one.
 *
 * @fileoverview Fetch, keep and serve map tiles.
 * @module service/map-tile-cache
 */

'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../model');

const REPO_ROOT = path.join(__dirname, '..');
const REFRESH_DAYS = 60;
const TIMEOUT_MS = 15000;
const REDUCE_TO = 0.9;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;   // until the setting can be read
const SETTINGS_SECONDS = 60;                        // the setting is read again at most this often
// Who is asking, as OpenStreetMap's tile policy asks of a client. Names the application only.
const USER_AGENT = 'MARP-API map tile cache (marine survey software)';

/** Where the tiles are kept: MAP_TILE_STORAGE_DIR, relative to the repository, or storage/map-tiles. */
function storageDir() {
    const setting = String(process.env.MAP_TILE_STORAGE_DIR || '').trim() || 'storage/map-tiles';
    return path.isAbsolute(setting) ? setting : path.join(REPO_ROOT, setting);
}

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

/** The tile's file, or null for a layer or a tile that does not exist. */
function fileOf(layer, z, x, y) {
    const l = LAYERS[layer];
    if (!l || !Number.isInteger(z) || z < 0 || z > l.maxZoom) return null;
    const n = 2 ** z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) return null;
    return path.join(storageDir(), layer, String(z), String(x), `${y}.${l.ext}`);
}

/* One fetch per tile at a time: a map asks for the same tile from several browsers at once. */
const inFlight = new Map();

/**
 * Fetch a tile from its server and keep it. Resolves to the file, or rejects.
 *
 * @returns {Promise<string>}
 */
function fetchAndKeep(layer, z, x, y, file) {
    if (inFlight.has(file)) return inFlight.get(file);
    const work = (async () => {
        const response = await fetch(LAYERS[layer].url(z, x, y), {
            headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const type = response.headers.get('content-type') || '';
        // A real picture only: an error page or a refusal is never kept in a tile's place.
        if (!response.ok || !type.startsWith('image/')) throw new Error(`${layer} tile ${z}/${x}/${y}: ${response.status} ${type}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        // Counted before this tile lands, so the first count from the disk does not include it twice.
        await currentUsage();
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        // Written beside and renamed, so a reader never meets half a tile.
        const part = `${file}.${process.pid}.part`;
        await fs.promises.writeFile(part, bytes);
        // A refreshed tile replaces one already counted: only the difference is new.
        const before = await fs.promises.stat(file).catch(() => null);
        await fs.promises.rename(part, file);
        await added(bytes.length - (before ? before.size : 0), before ? 0 : 1);
        return file;
    })().finally(() => inFlight.delete(file));
    inFlight.set(file, work);
    return work;
}

/**
 * The file to serve for a tile: the kept one, fetching it first when there is none.
 *
 * @param {string} layer - One of LAYERS.
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @returns {Promise<{file: string, type: string}|null>} null for a tile that does not exist.
 * @throws {Error} When there is no kept tile and the tile server cannot give one.
 */
async function tile(layer, z, x, y) {
    const file = fileOf(layer, z, x, y);
    if (!file) return null;
    const type = LAYERS[layer].ext === 'jpg' ? 'jpeg' : 'png';
    let kept = null;
    try { kept = await fs.promises.stat(file); } catch (e) { kept = null; }
    if (!kept) return { file: await fetchAndKeep(layer, z, x, y, file), type };
    if (Date.now() - kept.mtimeMs > REFRESH_DAYS * 864e5) {
        fetchAndKeep(layer, z, x, y, file).catch(() => { /* the kept one goes on being served */ });
    }
    return { file, type };
}

/* ---------------------------------------------------------------- the size cap */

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

/** Every kept tile, with its size and when it was kept. */
async function keptTiles() {
    const out = [];
    async function walk(dir) {
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) await walk(full);
            else if (!entry.name.endsWith('.part')) {
                const stat = await fs.promises.stat(full).catch(() => null);
                if (stat) out.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
            }
        }
    }
    await walk(storageDir());
    return out;
}

/* What the kept tiles use, counted once from the disk and kept up to date after. */
let usage = null;             // { bytes, tiles }
async function currentUsage() {
    if (!usage) {
        const all = await keptTiles();
        usage = { bytes: all.reduce((n, t) => n + t.size, 0), tiles: all.length };
    }
    return usage;
}

let enforcing = null;
async function added(bytes, tiles) {
    const now = await currentUsage();
    now.bytes += bytes; now.tiles += tiles;
    if (now.bytes > (await readSettings()).maxBytes) enforce().catch(() => { /* tried again on the next tile */ });
}

/**
 * Remove the oldest kept tiles until they use REDUCE_TO of the limit; nothing when under it.
 *
 * @returns {Promise<{evicted: number, bytesFreed: number}>}
 */
function enforce() {
    if (enforcing) return enforcing;
    enforcing = (async () => {
        const { maxBytes } = await readSettings();
        const all = await keptTiles();
        let bytes = all.reduce((n, t) => n + t.size, 0);
        let evicted = 0, bytesFreed = 0;
        if (bytes > maxBytes) {
            const target = maxBytes * REDUCE_TO;
            all.sort((a, b) => a.mtimeMs - b.mtimeMs);
            for (const t of all) {
                if (bytes <= target) break;
                try { await fs.promises.unlink(t.file); } catch (e) { continue; }
                bytes -= t.size; bytesFreed += t.size; evicted += 1;
            }
        }
        usage = { bytes, tiles: all.length - evicted };
        return { evicted, bytesFreed };
    })().finally(() => { enforcing = null; });
    return enforcing;
}

/** The limit, what the tiles use now, and where they are: what the admin panel shows. */
async function status() {
    const s = await readSettings(true);
    const now = await currentUsage();
    return { maxBytes: s.maxBytes, totalBytes: now.bytes, tiles: now.tiles, changedAt: s.changedAt, storageLocation: storageDir() };
}

/**
 * Set the limit, and bring the tiles under it at once when it was lowered.
 *
 * @param {number} maxBytes - At least 100 MiB.
 * @param {number|null} userId - Who changed it.
 * @returns {Promise<Object>} {@link status}, with `eviction`.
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
    const eviction = await enforce();
    return { ...(await status()), eviction };
}

module.exports = { tile, LAYERS, storageDir, status, updateSettings, enforce };
