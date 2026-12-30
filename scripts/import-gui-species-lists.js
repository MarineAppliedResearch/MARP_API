/**
 * Adds to MARP's `species` table any entry the annotation GUI's species lists have and
 * MARP's matching list lacks (#418).
 *
 * The GUI ships its lists as CSVs in `data/default/` (Fish.csv, GULF_Inverts.csv, ...).
 * Each file name is a list name; each row is one species on it, with the gui_* columns
 * that place its button. A row is "missing" when MARP has no species with the same list
 * and taxserial -- that pair is a species' identity, since a taxserial below 10000 is a
 * code local to its list.
 *
 * **It only adds.** An existing row is never changed or deleted, even when its name or
 * layout differs from the CSV: MARP is where the lists are edited now, so a difference
 * may be an edit made on purpose. Those are counted and listed, not touched. A retired
 * row (`is_active = false`) counts as present, so a retirement is not undone either.
 *
 * Dry run by default; `--apply` writes, in one transaction. Idempotent: a second run
 * finds nothing to add. Parsing is `seed-data/species/species-source.js`, the same reader
 * the original import migration used, so both agree on what the files mean.
 *
 * Usage, from the marp-api root (so `.env` is found):
 *   node scripts/import-gui-species-lists.js <GUI data/default folder>
 *   node scripts/import-gui-species-lists.js <GUI data/default folder> --apply
 *
 * **On production:** the same commands, run from the production marp-api checkout with
 * its own `.env`, so the five DB_* variables point at the production database. Take a
 * backup first, read the dry run, then `--apply`. The folder can be any copy of the
 * GUI's `data/default` -- the VIDEO_PROCESSING_GUI repository's, or an installed GUI's.
 * The session-type mapping (`db/species-lists.js`) needs no step: it ships with the code.
 *
 * Species pictures are not imported; see `migrations/20260901120400-import-species-pictures.js`.
 *
 * @fileoverview Adds the GUI's missing species-list entries to the species table.
 * @module scripts/import-gui-species-lists
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { readSpeciesLists } = require('../seed-data/species/species-source');

/**
 * Columns written for an added row. The same set the original import wrote, so an added
 * row looks like one that came in then. `id` comes from the sequence.
 *
 * @constant
 * @type {Array<string>}
 */
const IMPORT_COLUMNS = [
    'species_list', 'taxserial', 'itis_tsn', 'comname', 'species',
    'taxonomic_level', 'report_group', 'observation_type',
    'depth_min', 'depth_max', 'habitat_preference',
    'region', 'likelihood', 'max_size', 'record_max', 'notes',
    'gui_home_order', 'gui_maintab', 'gui_subtab',
    'gui_main_tab_order', 'gui_sub_tab_order', 'gui_item_order',
    'gui_display_name',
];

/**
 * Decide what to add, from the parsed CSV records and the rows MARP already has.
 *
 * Pure, so it can be tested without a database.
 *
 * @param {Array<Object>} records - From `readSpeciesLists().records`.
 * @param {Array<{species_list: string, taxserial: number, comname: string}>} existing -
 *   MARP's rows on the same lists.
 * @returns {{toAdd: Array<Object>, present: number, differentName: Array<Object>,
 *   noTaxserial: Array<Object>}} Rows to insert; how many were already there; those
 *   present under another name (left alone); CSV rows with no taxserial (cannot be keyed).
 */
function planImport(records, existing) {
    // Number() because pg can hand back an integer column as a string.
    const byKey = new Map(existing.map((row) => [`${row.species_list} ${Number(row.taxserial)}`, row]));
    const toAdd = [];
    const differentName = [];
    const noTaxserial = [];
    let present = 0;

    for (const record of records) {
        if (!Number.isInteger(record.taxserial)) {
            noTaxserial.push(record);
            continue;
        }

        const found = byKey.get(`${record.species_list} ${record.taxserial}`);
        if (!found) {
            toAdd.push(record);
            continue;
        }

        present += 1;
        // Case and spacing are not a different name; the capitalisation migration changed those.
        const norm = (value) => String(value || '').trim().toLowerCase();
        if (norm(found.comname) !== norm(record.comname)) {
            differentName.push({ species_list: record.species_list, taxserial: record.taxserial,
                marp: found.comname, gui: record.comname });
        }
    }

    return { toAdd, present, differentName, noTaxserial };
}

/**
 * One line describing a record, for the report.
 *
 * @param {Object} record - A species record.
 * @returns {string} e.g. `Inverts 61 'Red sea urchin' (tab Echinoderm / Urchin)`.
 */
function describe(record) {
    const tab = [record.gui_maintab, record.gui_subtab].filter(Boolean).join(' / ');
    return `${record.species_list} ${record.taxserial} '${record.comname}'${tab ? ` (tab ${tab})` : ''}`;
}

/**
 * Read the folder, compare with the database, and add what is missing when asked.
 *
 * @async
 * @returns {Promise<void>}
 */
async function main() {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const dir = args.find((arg) => !arg.startsWith('--'));

    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error('Name the GUI\'s data/default folder: '
            + 'node scripts/import-gui-species-lists.js <folder> [--apply]');
    }

    const { records, skippedEmpty, merged } = readSpeciesLists({ dir: path.resolve(dir) });
    const lists = [...new Set(records.map((record) => record.species_list))].sort();
    console.log(`Read ${records.length} entries on ${lists.length} lists from ${path.resolve(dir)}`
        + ` (${skippedEmpty.length} empty rows skipped, ${merged.length} duplicate rows merged).`);

    // Required here rather than at the top so the pure parts load without a database.
    require('dotenv').config();
    const db = require('../model');
    const { QueryTypes } = db.Sequelize;

    try {
        const existing = await db.sequelize.query(
            'SELECT species_list, taxserial, comname FROM species WHERE species_list IN (:lists)',
            { replacements: { lists }, type: QueryTypes.SELECT }
        );

        const plan = planImport(records, existing);

        for (const list of lists) {
            const adding = plan.toAdd.filter((record) => record.species_list === list).length;
            const inCsv = records.filter((record) => record.species_list === list).length;
            console.log(`  ${list.padEnd(20)} ${String(inCsv).padStart(4)} in the GUI, ${adding} missing from MARP`);
        }

        console.log(`\n${plan.present} already in MARP; ${plan.toAdd.length} to add.`);
        for (const record of plan.toAdd) {
            console.log(`  + ${describe(record)}`);
        }
        if (plan.differentName.length) {
            console.log(`\n${plan.differentName.length} present under a different name in MARP (left alone):`);
            for (const row of plan.differentName) {
                console.log(`  = ${row.species_list} ${row.taxserial}: MARP '${row.marp}', GUI '${row.gui}'`);
            }
        }
        if (plan.noTaxserial.length) {
            console.log(`\n${plan.noTaxserial.length} GUI rows have no taxserial and cannot be added:`);
            for (const record of plan.noTaxserial) {
                console.log(`  ? ${record.species_list} '${record.comname || record.gui_display_name}'`);
            }
        }

        if (!apply) {
            console.log('\nDry run. Nothing was written. Pass --apply to add the rows above.');
            return;
        }
        if (!plan.toAdd.length) {
            console.log('\nNothing to add.');
            return;
        }

        await db.sequelize.transaction(async (transaction) => {
            // A sequence behind the table makes the first insert collide on id; it has
            // happened (20260901120150-species-sequence-catches-up). Move it past, never back.
            await db.sequelize.query(
                `SELECT setval('species_id_seq', GREATEST(
                     (SELECT MAX(id) FROM species), (SELECT last_value FROM species_id_seq)))`,
                { transaction }
            );

            const columns = IMPORT_COLUMNS.map((column) => `"${column}"`).join(', ');
            const values = IMPORT_COLUMNS.map((column) => `:${column}`).join(', ');
            let added = 0;

            for (const record of plan.toAdd) {
                const replacements = {};
                for (const column of IMPORT_COLUMNS) {
                    replacements[column] = record[column] === undefined ? null : record[column];
                }
                // DO NOTHING: should a row appear between the read and here, it is kept, not changed.
                const inserted = await db.sequelize.query(
                    `INSERT INTO species (${columns}, created_at, updated_at)
                     VALUES (${values}, NOW(), NOW())
                     ON CONFLICT (species_list, taxserial) DO NOTHING
                     RETURNING id`,
                    { replacements, transaction, type: QueryTypes.SELECT }
                );
                added += inserted.length;
            }

            console.log(`\nAdded ${added} species rows.`);
        });
    } finally {
        await db.sequelize.close();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`\nFAILED: ${error.message}`);
        process.exit(1);
    });
}

module.exports = { IMPORT_COLUMNS, planImport, describe };
