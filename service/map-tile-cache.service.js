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
 * @fileoverview Fetch, keep and serve map tiles.
 * @module service/map-tile-cache
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const REFRESH_DAYS = 60;
const TIMEOUT_MS = 15000;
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
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        // Written beside and renamed, so a reader never meets half a tile.
        const part = `${file}.${process.pid}.part`;
        await fs.promises.writeFile(part, bytes);
        await fs.promises.rename(part, file);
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

module.exports = { tile, LAYERS, storageDir };
