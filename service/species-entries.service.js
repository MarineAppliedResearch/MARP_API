'use strict';

/**
 * A species added to a list from the species picker's Edit layout (#418, Isaac 2026-12-30).
 *
 * Each list holds its own entries: an animal on two lists is two `species` rows, one per list,
 * as the annotation GUI's lists always were. So adding one MARP already has on another list
 * copies that entry onto this list, with its pictures; adding one MARP does not have makes a new
 * entry here. Either way it starts on the tab it was added from.
 *
 * A new entry with no ITIS number is given the next free negative number on its list as its
 * taxserial (the column cannot be empty and is unique on a list), and no itis_tsn -- so it can
 * never be mistaken for an ITIS serial number.
 *
 * @module service/species-entries
 */

const path = require('path');
const db = require('../model');
const stored = require('./stored-files');

const SELECT = () => db.Sequelize.QueryTypes.SELECT;
const fail = (status, message) => Object.assign(new Error(message), { status });

/* The columns an entry carries from one list to another; the list's own ones are set fresh. */
const CARRIED = ['taxserial', 'itis_tsn', 'comname', 'species', 'observation_type', 'taxonomic_level', 'report_group',
    'depth_min', 'depth_max', 'habitat_preference', 'notes', 'region', 'likelihood', 'max_size', 'record_max'];

/* The next place on the tab. The GUI's order columns are text, holding numbers. */
async function nextItemOrder(t, list, tab) {
    const [row] = await db.sequelize.query(
        `SELECT (COALESCE(MAX(CASE WHEN gui_item_order ~ '^[0-9]+$' THEN gui_item_order::int END), 0) + 1)::text AS n
           FROM species WHERE species_list = :list AND gui_maintab = :tab`,
        { replacements: { list, tab }, type: SELECT(), transaction: t });
    return row.n;
}

/**
 * Add a species to a list.
 *
 * @param {string} list - The list, e.g. Inverts.
 * @param {Object} body
 * @param {number} [body.from] - Copy this species entry (from any list) onto the list.
 * @param {string} [body.comname] - Or make a new one: its common name,
 * @param {string} [body.species] - its scientific name,
 * @param {?number} [body.itisTsn] - and its ITIS number, when it has one.
 * @param {string} [body.tab] - The tab it starts on; on Home, `sub` is its sub-tab.
 * @param {string} [body.sub]
 * @param {?number} userId - Who added it, for the pictures copied.
 * @returns {Promise<Object>} The new entry.
 */
async function addToList(list, body = {}, userId = null) {
    const name = String(list || '').trim();
    if (!name) throw fail(400, 'A list is needed');
    const tab = String(body.tab || '').trim() || null;
    const sub = tab ? (String(body.sub || '').trim() || tab) : null;

    return db.sequelize.transaction(async (t) => {
        let created;
        if (body.from != null) {
            const [source] = await db.sequelize.query('SELECT * FROM species WHERE id = :id', { replacements: { id: Number(body.from) }, type: SELECT(), transaction: t });
            if (!source) throw fail(404, `Species ${body.from} was not found`);
            const [already] = await db.sequelize.query('SELECT id, comname FROM species WHERE species_list = :list AND taxserial = :tsn',
                { replacements: { list: name, tsn: source.taxserial }, type: SELECT(), transaction: t });
            if (already) throw fail(409, `${already.comname} is on ${name} already`);
            const cols = CARRIED.map((c) => `"${c}"`).join(', ');
            [created] = await db.sequelize.query(
                `INSERT INTO species (${cols}, species_list, gui_maintab, gui_subtab, gui_display_name, gui_item_order, is_active, created_at, updated_at)
                 SELECT ${cols}, :list, :tab, :sub, gui_display_name, :order, TRUE, NOW(), NOW() FROM species WHERE id = :id RETURNING *`,
                { replacements: { list: name, tab, sub, order: tab ? await nextItemOrder(t, name, tab) : null, id: source.id }, type: SELECT(), transaction: t });
            await copyPictures(source.id, created.id, userId, t);
        } else {
            const comname = String(body.comname || '').trim();
            if (!comname) throw fail(400, 'A new species needs a common name');
            const tsn = body.itisTsn == null || body.itisTsn === '' ? null : Math.trunc(Number(body.itisTsn));
            if (tsn != null && !(tsn > 0)) throw fail(400, 'An ITIS number is a whole number above 0');
            if (tsn != null) {
                const [already] = await db.sequelize.query('SELECT comname FROM species WHERE species_list = :list AND taxserial = :tsn',
                    { replacements: { list: name, tsn }, type: SELECT(), transaction: t });
                if (already) throw fail(409, `ITIS ${tsn} is ${already.comname} on ${name} already`);
            }
            const [free] = await db.sequelize.query('SELECT LEAST(-1, COALESCE(MIN(taxserial), 0) - 1) AS n FROM species WHERE species_list = :list AND taxserial < 0',
                { replacements: { list: name }, type: SELECT(), transaction: t });
            [created] = await db.sequelize.query(
                `INSERT INTO species (taxserial, itis_tsn, comname, species, species_list, gui_maintab, gui_subtab, gui_item_order, is_active, created_at, updated_at)
                 VALUES (:taxserial, :tsn, :comname, :species, :list, :tab, :sub, :order, TRUE, NOW(), NOW()) RETURNING *`,
                { replacements: { taxserial: tsn ?? free.n, tsn, comname, species: String(body.species || '').trim() || null, list: name, tab, sub,
                    order: tab ? await nextItemOrder(t, name, tab) : null }, type: SELECT(), transaction: t });
        }
        return created;
    });
}

/* The source entry's pictures, stored again under the new entry's own names. */
async function copyPictures(fromId, toId, userId, t) {
    const pictures = await db.sequelize.query('SELECT * FROM species_pictures WHERE species_id = :id ORDER BY id', { replacements: { id: fromId }, type: SELECT(), transaction: t });
    let n = 0;
    for (const p of pictures) {
        const bytes = await stored.withFile('species-pictures', p.filename, (file) => require('fs').promises.readFile(file));
        if (!bytes) continue;
        n += 1;
        const filename = `${toId}-${n}${path.extname(p.filename) || '.png'}`;
        await stored.put('species-pictures', filename, bytes, p.content_type || 'image/png');
        await db.sequelize.query(
            `INSERT INTO species_pictures (species_id, filename, original_name, content_type, byte_size, is_default, uploaded_by, width, height, created_at, updated_at)
             VALUES (:species, :filename, :original, :type, :size, :def, :user, :w, :h, NOW(), NOW())`,
            { replacements: { species: toId, filename, original: p.original_name, type: p.content_type, size: bytes.length, def: p.is_default, user: userId, w: p.width, h: p.height }, transaction: t });
    }
}

module.exports = { addToList };
