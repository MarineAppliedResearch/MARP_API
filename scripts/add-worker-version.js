'use strict';

/**
 * Gives MARP a worker version, from the folder the worker's build made (MARP#40).
 *
 * The same thing the Workers page's button does, on the machine MARP runs on:
 *
 *     node scripts/add-worker-version.js <folder with release.json>
 *
 * It then fetches MARP's own copy of everything the installer downloads, which is about 20 GB the
 * first time and little after that. It can be stopped and run again. Workers are not offered the
 * version until scripts/approve-worker-release.js or the Workers page says so.
 *
 * @fileoverview Adds a worker version from the command line.
 * @author Isaac Travers
 * @module scripts/add-worker-version
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');

const db = require('../model');
const workerFiles = require('../service/worker-files.service');

/**
 * @returns {Promise<void>}
 */
async function main() {
    const folder = process.argv[2];
    if (!folder) throw new Error('Say which folder: node scripts/add-worker-version.js <folder with release.json>');
    // Windows PowerShell may have written a byte-order mark.
    const release = JSON.parse(fs.readFileSync(path.join(folder, 'release.json'), 'utf8').replace(/^\uFEFF/, ''));
    for (const own of [release.package, release.installer]) {
        if (own) await workerFiles.receive(own.sha256, fs.createReadStream(path.join(folder, path.basename(own.name))));
    }
    const { version, platform } = await workerFiles.addVersion(release, null);
    process.stdout.write(`MARP has worker ${version} for ${platform}. Fetching what its installer downloads...\n`);
    const { had, fetched, failed } = await workerFiles.collect();
    process.stdout.write(`${had} files were here already, ${fetched} fetched.\n`);
    for (const { name, error } of failed) process.stderr.write(`Could not fetch ${name}: ${error}\n`);
    if (failed.length) process.exitCode = 1;
}

main()
    .catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    })
    .finally(() => db.sequelize.close());
