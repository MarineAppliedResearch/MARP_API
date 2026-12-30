/**
 * Moves pictures and map tiles from MARP's old folders into its own file server (MARP#40).
 *
 * They have a size limit, and what is still in the old folders would not count towards it.
 * Only these: they can be made again. Everything else stays in its folder and is found there,
 * until somebody runs scripts/copy-files-to-file-server.js.
 *
 * A file leaves its folder only once the file server has it and its sha256 matches.
 *
 * @module service/file-servers/take-in
 */

'use strict';

const fs = require('fs');
const path = require('path');
const fileServer = require('../file-server.service');

const AT_ONCE = 4;
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

/** Every picture in a folder, the oldest first, so that they are still the first to go. */
async function picturesIn(dir) {
    const found = [];
    async function walk(at) {
        for (const entry of await fs.promises.readdir(at, { withFileTypes: true }).catch(() => [])) {
            const full = path.join(at, entry.name);
            if (entry.isDirectory()) await walk(full);
            else if (TYPES[path.extname(entry.name).toLowerCase()]) found.push({ full, at: (await fs.promises.stat(full).catch(() => null))?.mtimeMs ?? 0 });
        }
    }
    await walk(dir);
    return found.sort((a, b) => a.at - b.at).map(({ full }) => full);
}

let working = null;
/** Move what there is. One run at a time; stopping part way loses nothing. */
function takeIn() {
    working ??= (async () => {
        const storedFiles = require('../stored-files');
        const mapTiles = require('../map-tile-cache.service');
        const { storageDir } = require('../map-tile-storage/on-disk');
        const tile = async (name, file) => {
            await mapTiles.tell();
            const bytes = await fs.promises.readFile(file);
            await fileServer.put('map-tiles', name, bytes, TYPES[path.extname(name)], require('crypto').createHash('sha256').update(bytes).digest('hex'));
            await fs.promises.rm(file, { force: true });
        };
        const picture = (kind) => (name, file) => storedFiles.take(kind, name, file, { type: TYPES[path.extname(name).toLowerCase()] });
        let moved = 0;
        for (const [kind, dir, move] of [['thumbnails', storedFiles.KINDS.thumbnails.dir(), picture('thumbnails')], ['full-frames', storedFiles.KINDS['full-frames'].dir(), picture('full-frames')], ['map-tiles', storageDir(), tile]]) {
            const files = await picturesIn(dir);
            if (!files.length) continue;
            if (kind !== 'map-tiles') await require('../review-imagery-storage.service').tellLimit();
            let next = 0;
            await Promise.all(Array.from({ length: AT_ONCE }, async () => {
                while (next < files.length) {
                    const file = files[next++];
                    const name = path.relative(dir, file).split(path.sep).join('/');
                    // One made again since is newer than the old file, which then only goes.
                    if (await fileServer.find(kind, name, { bytes: false })) await fs.promises.rm(file, { force: true });
                    else await move(name, file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
                    moved += 1;
                }
            }));
        }
        if (moved) console.log(`${moved} pictures and map tiles moved from their folders into MARP's file server.`);
        return moved;
    })().finally(() => { working = null; });
    return working;
}

module.exports = { takeIn };
