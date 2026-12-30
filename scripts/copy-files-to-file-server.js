/**
 * Copies the files on this server's disk to the MARP File Server (MARP#40).
 *
 *     node scripts/copy-files-to-file-server.js              every kind
 *     node scripts/copy-files-to-file-server.js thumbnails   only one, or several
 *
 * **MARP does this by itself**, slowly and in the background, once a file server is in use. This is
 * for doing it now, and as fast as it goes.
 *
 * Each file is checked against its sha256 as it arrives. **Nothing here is deleted**, and files
 * it already has are left alone, so it can be stopped and run again. MARP can be running, and
 * using the file server already: a file not copied yet is still found here.
 *
 * Map tiles have a script of their own, copy-map-tiles-to-file-server.js.
 *
 * @fileoverview Copy kept files to the file server.
 * @module scripts/copy-files-to-file-server
 */

'use strict';

require('dotenv').config({ quiet: true });
const db = require('../model');
const fileServer = require('../service/file-server.service');
const olderFiles = require('../service/file-servers/older-files');
const pictures = require('../service/review-imagery-storage.service');
const storedFiles = require('../service/stored-files');

const AT_ONCE = 32;

async function copyKind(kind) {
    const began = Date.now();
    let now = '';
    const progress = setInterval(() => console.log(`${kind}: ${now}`), 15000);
    try {
        const { here, copied, bytes, left } = await olderFiles.copyKind(kind, { atOnce: AT_ONCE, say: (done, of) => { now = `${done} of ${of}`; } });
        console.log(`${kind}: ${here} here, ${copied} copied (${(bytes / 1048576).toFixed(0)} MB in ${((Date.now() - began) / 1000).toFixed(0)} s)${left > 0 ? `, ${left} NOT there` : ''}`);
        return left <= 0;
    } finally { clearInterval(progress); }
}

async function main() {
    await fileServer.ready();
    if (!fileServer.isSetUp()) throw new Error('No file server is set up. See the admin page, or MARP_FILES_URL in .env.');
    const kinds = process.argv.slice(2);
    for (const kind of kinds) if (!storedFiles.KINDS[kind]) throw new Error(`There is no kind called ${kind}. There are: ${Object.keys(storedFiles.KINDS).join(', ')}.`);
    await pictures.enforceLimit();                               // so it knows the limit before it is filled
    let all = true;
    for (const kind of kinds.length ? kinds : Object.keys(storedFiles.KINDS)) all = await copyKind(kind) && all;
    if (!all) process.exitCode = 1;
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => db.sequelize.close());
