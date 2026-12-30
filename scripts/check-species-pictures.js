#!/usr/bin/env node
'use strict';

/**
 * Check that every species picture's stored file is the picture its record names, and put back
 * the ones that are not, from the pictures MARP ships in `seed-data/species/images`.
 *
 *   node scripts/check-species-pictures.js            # says what is wrong; changes nothing
 *   node scripts/check-species-pictures.js --apply    # re-stores the ones it can
 *
 * Why it exists (#418, 2026-12-30): a picture's file is named after its species' number
 * (`276-1.png`). A copy of MARP whose pictures folder came from another database, where the
 * numbers differ, showed a bat ray for Bat Star and a lionfish for Red Star, while every record
 * was right. The species picker then shows the wrong animal on most buttons.
 *
 * A file is taken to be right when its size is the size its record says. One that is not -- or is
 * missing -- is replaced with `seed-data/species/images/<list>/<original name>` when that file is
 * exactly the recorded size. Anything else is reported and left alone, so a picture uploaded on
 * this server is never overwritten. Run it on production after the release, and again whenever
 * pictures were copied in from somewhere else.
 *
 * Files go wherever this MARP keeps species pictures: its own storage, or its file server.
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
process.chdir(ROOT);
require('dotenv').config();

const db = require('../model');
const stored = require('../service/stored-files');

const KIND = 'species-pictures';
const apply = process.argv.includes('--apply');

/** The stored file's size, or null when there is none. */
const storedSize = (name) => stored.withFile(KIND, name, async (file) => (await fs.promises.stat(file)).size);

async function main() {
    const rows = await db.sequelize.query(
        `SELECT sp.id, sp.filename, sp.original_name, sp.byte_size, sp.content_type, s.species_list, s.comname
           FROM species_pictures sp JOIN species s ON s.id = sp.species_id ORDER BY sp.id`,
        { type: db.Sequelize.QueryTypes.SELECT });

    let right = 0;
    const repaired = [];
    const cannot = [];
    for (const r of rows) {
        const size = await storedSize(r.filename).catch(() => null);
        if (size !== null && size === Number(r.byte_size)) { right += 1; continue; }
        const original = path.join(ROOT, 'seed-data', 'species', 'images', r.species_list || '', r.original_name || '');
        const bytes = r.original_name && fs.existsSync(original) ? fs.readFileSync(original) : null;
        const what = `picture ${r.id} (${r.comname}, ${r.filename}): stored ${size === null ? 'missing' : `${size} bytes`}, record says ${r.byte_size}`;
        if (!bytes || bytes.length !== Number(r.byte_size)) { cannot.push(`${what} -- no matching original in seed-data`); continue; }
        if (apply) await stored.put(KIND, r.filename, bytes, r.content_type || 'image/png');
        repaired.push(what);
    }

    console.log(`${rows.length} species pictures: ${right} right, ${repaired.length} ${apply ? 'put back' : 'to put back'}, ${cannot.length} that cannot be.`);
    for (const line of repaired) console.log(`  ${apply ? 'put back' : 'would put back'}: ${line}`);
    for (const line of cannot) console.log(`  left alone: ${line}`);
    if (repaired.length && !apply) console.log('\nRun again with --apply to put them back.');
    if (repaired.length && apply) console.log('\nBrowsers that kept the wrong pictures fetch them again: the picker asks for them under a new address.');
    return cannot.length ? 1 : 0;
}

main()
    .then(async (code) => { await db.sequelize.close(); process.exit(code); })
    .catch(async (error) => { console.error(error.message || error); await db.sequelize.close().catch(() => {}); process.exit(2); });
