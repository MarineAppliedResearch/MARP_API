/**
 * Copies the map tiles on this server's disk to the MARP File Server (MARP#40).
 *
 * The file server checks each one against its sha256. Nothing is deleted here, and tiles it
 * already has are left alone, so it can be run again.
 *
 *     node scripts/copy-map-tiles-to-file-server.js
 *
 * @fileoverview Copy kept map tiles to the file server.
 * @module scripts/copy-map-tiles-to-file-server
 */

'use strict';

require('dotenv').config({ quiet: true });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../model');
const fileServer = require('../service/file-server.service');
const { keptTiles, storageDir } = require('../service/map-tile-storage/on-disk');
const mapTiles = require('../service/map-tile-cache.service');

const AT_ONCE = 16;

async function main() {
    await fileServer.ready();
    if (!fileServer.isSetUp()) throw new Error('No file server is set up. See the admin page, or MARP_FILES_URL in .env.');
    const { totalBytes } = await mapTiles.status();          // tells it the limit first
    if (totalBytes === null) throw new Error('The file server is not answering.');

    // Oldest first, so they are still the first to go.
    const tiles = (await keptTiles()).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const done = { copied: 0, bytes: 0, already: 0 };
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (next < tiles.length) {
            const { file } = tiles[next++];
            const name = path.relative(storageDir(), file).split(path.sep).join('/');
            if (await fileServer.find('map-tiles', name, { bytes: false })) { done.already += 1; continue; }
            const bytes = await fs.promises.readFile(file);
            await fileServer.put('map-tiles', name, bytes, `image/${name.endsWith('.jpg') ? 'jpeg' : 'png'}`,
                crypto.createHash('sha256').update(bytes).digest('hex'));
            done.copied += 1; done.bytes += bytes.length;
        }
    }));
    console.log(`${tiles.length} tiles here: ${done.copied} copied (${(done.bytes / 1048576).toFixed(1)} MiB), ${done.already} already there.`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => db.sequelize.close());
