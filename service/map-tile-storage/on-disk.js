/**
 * Map tiles kept on this server's own disk (#393), for a MARP with no file server.
 *
 * @module service/map-tile-storage/on-disk
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const REDUCE_TO = 0.9;

/** Where the tiles are kept: MAP_TILE_STORAGE_DIR, relative to the repository, or storage/map-tiles. */
function storageDir() {
    const setting = String(process.env.MAP_TILE_STORAGE_DIR || '').trim() || 'storage/map-tiles';
    return path.isAbsolute(setting) ? setting : path.join(REPO_ROOT, setting);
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

/** @param {() => Promise<number>} maxBytes - The limit set on the admin page. */
module.exports = function onDisk(maxBytes) {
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
        if (now.bytes > await maxBytes()) enforce().catch(() => { /* tried again on the next tile */ });
    }

    /**
     * Remove the oldest kept tiles until they use REDUCE_TO of the limit; nothing when under it.
     *
     * @returns {Promise<{evicted: number, bytesFreed: number}>}
     */
    function enforce() {
        if (enforcing) return enforcing;
        enforcing = (async () => {
            const limit = await maxBytes();
            const all = await keptTiles();
            let bytes = all.reduce((n, t) => n + t.size, 0);
            let evicted = 0, bytesFreed = 0;
            if (bytes > limit) {
                const target = limit * REDUCE_TO;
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

    const fileOf = (name) => path.join(storageDir(), name);

    return {
        async find(name) {
            const stat = await fs.promises.stat(fileOf(name)).catch(() => null);
            return stat && { storedAt: stat.mtimeMs, file: fileOf(name) };
        },
        async keep(name, bytes) {
            const file = fileOf(name);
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
            return { file };
        },
        directAddress: async () => null,
        enforce,
        usage: currentUsage,
        location: storageDir,
    };
};

module.exports.storageDir = storageDir;
module.exports.keptTiles = keptTiles;
