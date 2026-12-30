/**
 * The species picker's default layouts (#418).
 *
 * A layout is where each species sits on the picker: its tabs and sub-tabs, its order, its shown
 * name and its picture. The default lives where the old program kept it -- the species' gui_*
 * columns and default picture -- so promoting a person's layout writes those, and bumps the list's
 * version in species_layouts, which is what tells everybody else's picker the default changed.
 *
 * The encoding of places into gui_* columns is the picker's own (annotate-picker-model.js), so the
 * picker and the database can never disagree about what a column means.
 */
const { QueryTypes } = require('sequelize');
const db = require('../model');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const picker = require('../frontend/apps/dashboard/annotate-picker-model');

const invalid = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);

function listOf(name) {
    const list = String(name ?? '').trim();
    if (!list || list.length > 100) throw invalid('The species list must be named.');
    return list;
}

/** A list's default layout version: 0 until somebody promotes one. */
async function layoutOf(name) {
    const list = listOf(name);
    const [row] = await db.sequelize.query(
        `SELECT l.version, l.updated_at, COALESCE(NULLIF(u.name, ''), u.username) AS updated_by
           FROM species_layouts l LEFT JOIN users u ON u.user_id = l.updated_by
          WHERE l.species_list = :list`,
        { replacements: { list }, type: QueryTypes.SELECT }
    );
    return { species_list: list, version: row ? row.version : 0, updated_at: row ? row.updated_at : null, updated_by: row ? row.updated_by : null };
}

/**
 * Promote a layout to the list's default: `tiles` as the picker keeps them, per species id its
 * `places`, `name` and `picture`. Only species on the list are touched, and only their layout
 * columns and default picture; nothing is added or removed.
 *
 * @returns {Promise<Object>} The list's new layout version.
 */
async function promote(name, body = {}, userId = null) {
    const list = listOf(name);
    const tiles = body && typeof body.tiles === 'object' && body.tiles ? body.tiles : null;
    if (!tiles) throw invalid('tiles must be the layout to promote.');
    await db.sequelize.transaction(async (transaction) => {
        const entries = await db.sequelize.query(
            `SELECT id, gui_maintab, gui_subtab, gui_main_tab_order, gui_sub_tab_order, gui_item_order, gui_home_order
               FROM species WHERE species_list = :list`,
            { replacements: { list }, type: QueryTypes.SELECT, transaction }
        );
        const byId = new Map(entries.map((e) => [Number(e.id), e]));
        const orders = picker.ordersOf(entries);
        for (const [key, t] of Object.entries(tiles)) {
            const id = Number(key);
            if (!byId.has(id)) throw invalid(`Species ${key} is not on the ${list} list.`);
            const set = {};
            if (Array.isArray(t.places)) {
                for (const p of t.places) {
                    if (!p || typeof p.tab !== 'string' || !p.tab.trim() || p.tab.includes('_') || String(p.sub || '').includes('_')) {
                        throw invalid('Each place needs a tab, and no tab or sub-tab name may hold an underscore.');
                    }
                }
                Object.assign(set, picker.encodePlaces(t.places, orders));
            }
            if (typeof t.name === 'string' && t.name.trim()) set.gui_display_name = t.name.trim().slice(0, 255);
            const names = Object.keys(set);
            if (names.length) {
                await db.sequelize.query(
                    `UPDATE species SET ${names.map((n) => `"${n}" = :${n}`).join(', ')}, updated_at = NOW() WHERE id = :id`,
                    { replacements: { ...set, id }, transaction }
                );
            }
            if (t.picture != null) {
                const picture = Number(t.picture);
                const [own] = await db.sequelize.query('SELECT id FROM species_pictures WHERE id = :picture AND species_id = :id',
                    { replacements: { picture, id }, type: QueryTypes.SELECT, transaction });
                if (!own) throw invalid(`Picture ${t.picture} is not one of species ${id}'s.`);
                await db.sequelize.query('UPDATE species_pictures SET is_default = (id = :picture) WHERE species_id = :id',
                    { replacements: { picture, id }, transaction });
            }
        }
        await db.sequelize.query(
            `INSERT INTO species_layouts (species_list, version, updated_at, updated_by) VALUES (:list, 1, NOW(), :userId)
             ON CONFLICT (species_list) DO UPDATE SET version = species_layouts.version + 1, updated_at = NOW(), updated_by = :userId`,
            { replacements: { list, userId }, transaction }
        );
    });
    return layoutOf(list);
}

module.exports = { layoutOf, promote };
