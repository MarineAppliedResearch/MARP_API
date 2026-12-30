/**
 * Copies the files on this server's disk to the MARP File Server (MARP#40).
 *
 *     node scripts/copy-files-to-file-server.js              every kind
 *     node scripts/copy-files-to-file-server.js thumbnails   only one, or several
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
const fs = require('fs');
const path = require('path');
const db = require('../model');
const fileServer = require('../service/file-server.service');
const modelArtifacts = require('../service/model-artifact.service');
const pictures = require('../service/review-imagery-storage.service');
const storedFiles = require('../service/stored-files');

const AT_ONCE = 32;
const LARGE = new Set(['datasets', 'models']);      // these are gigabytes, a few at a time
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.tar': 'application/x-tar' };

/** Every whole file under a folder, by its path from there. */
async function filesIn(dir) {
    const out = [];
    async function walk(at) {
        for (const entry of await fs.promises.readdir(at, { withFileTypes: true }).catch(() => [])) {
            const full = path.join(at, entry.name);
            if (entry.isDirectory()) await walk(full);
            // What is half written, or half removed, is not a file yet or any more.
            else if (!/\.(part|partial|evicting)$/.test(entry.name)) out.push(path.relative(dir, full).split(path.sep).join('/'));
        }
    }
    await walk(dir);
    return out;
}

/** The model store holds other things too, so only what a model's row names is copied. */
async function modelFiles(dir) {
    const rows = await db.ml_models.findAll({ attributes: ['storage_path'], raw: true });
    const names = [...new Set(rows.map((row) => modelArtifacts.weightsName(row)).filter(Boolean))];
    const here = await Promise.all(names.map((name) => fs.promises.stat(path.join(dir, name)).then((s) => s.isFile(), () => false)));
    return names.filter((_, i) => here[i]);
}

async function copyKind(kind) {
    const dir = storedFiles.KINDS[kind].dir();
    let names = kind === 'models' ? await modelFiles(dir) : await filesIn(dir);
    // The crops are kept beneath the archives, and are a kind of their own.
    if (kind === 'datasets') names = names.filter((name) => /^[0-9a-f]{64}\.tar$/.test(name));
    let missing = await storedFiles.withKind(kind, () => fileServer.missing(kind, names));
    // Oldest first, so that for a kind with a limit they are still the first to go.
    if (!storedFiles.KINDS[kind].about.keep) {
        const age = new Map();
        for (const name of missing) age.set(name, (await fs.promises.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0);
        missing = missing.sort((a, b) => age.get(a) - age.get(b));
    }
    const began = Date.now();
    let next = 0; let bytes = 0; let copied = 0; let gone = 0;
    const progress = setInterval(() => console.log(`${kind}: ${copied} of ${missing.length}`), 15000);
    try {
        await Promise.all(Array.from({ length: LARGE.has(kind) ? 3 : AT_ONCE }, async () => {
            while (next < missing.length) {
                const name = missing[next++];
                const file = path.join(dir, name);
                const stat = await fs.promises.stat(file).catch(() => null);
                if (!stat) { gone += 1; continue; }              // removed since it was listed
                await storedFiles.copyIn(kind, name, file, { type: TYPES[path.extname(name).toLowerCase()] });
                copied += 1; bytes += stat.size;
            }
        }));
    } finally { clearInterval(progress); }
    const seconds = (Date.now() - began) / 1000;
    const left = (await fileServer.missing(kind, names)).length - gone;
    console.log(`${kind}: ${names.length} here, ${names.length - missing.length} already there, ${copied} copied (${(bytes / 1048576).toFixed(0)} MB in ${seconds.toFixed(0)} s)${left > 0 ? `, ${left} NOT there` : ''}`);
    return left <= 0;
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
