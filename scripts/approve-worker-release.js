'use strict';

/**
 * Offers a worker version MARP hosts to every worker it suits (#424).
 *
 * The same thing the Workers page's button does, for a machine with no browser to hand:
 *
 *     node scripts/approve-worker-release.js            the newest version MARP has
 *     node scripts/approve-worker-release.js 0.1.40     that one
 *
 * The version has to be in MARP first: the Workers page or scripts/add-worker-version.js puts it
 * there. Running this twice changes nothing.
 *
 * @fileoverview Offers a worker version from the command line.
 * @author Isaac Travers
 * @module scripts/approve-worker-release
 */

require('dotenv').config();

const db = require('../model');
const service = require('../service/worker_provisioning.service');

/**
 * @returns {Promise<void>}
 */
async function main() {
    const { version, releases } = await service.approvePublished({ version: process.argv[2] }, null);
    process.stdout.write(`Workers are offered version ${version}: ${releases.map((one) => one.compute_runtime).join(', ')}\n`);
}

main()
    .catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    })
    .finally(() => db.sequelize.close());
