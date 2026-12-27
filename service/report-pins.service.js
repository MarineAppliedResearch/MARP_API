'use strict';
/**
 * Pinned reports (#408): the shared dashboard's components. A pin is a test report's query and
 * the table or figure drawn from it; the dashboard runs the query again each visit, so nothing
 * about a result is stored. One dashboard, shared by everyone who runs reports.
 *
 * @module service/report-pins
 */

const db = require('../model');
const { checked, ReportError } = require('./reports.service');

const { QueryTypes } = db.Sequelize;

// Columns as the page reads them, with who pinned it.
const SELECT = `SELECT p.id, p.title, p.report_key AS report, p.query, p.view, p.preset, p.wide, p.position,
                       u.name AS pinned_by, p.created_at, p.updated_at
                  FROM report_pins p LEFT JOIN users u ON u.user_id = p.created_by_user_id`;

const q = (sql, replacements, type = QueryTypes.SELECT) => db.sequelize.query(sql, { replacements, type });

/** A title: trimmed, not empty, at most 200 characters. */
function title(v) {
    const t = String(v ?? '').trim();
    if (!t) throw new ReportError('Give the pin a title.');
    return t.slice(0, 200);
}

/** A view is the builder's own object; anything else is refused rather than stored. */
function view(v) {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'object' || Array.isArray(v)) throw new ReportError('The view must be an object.');
    return JSON.stringify(v);
}

async function list() {
    return { pins: await q(`${SELECT} ORDER BY p.position, p.id`) };
}

async function one(id) {
    const [pin] = await q(`${SELECT} WHERE p.id = :id`, { id });
    if (!pin) throw Object.assign(new ReportError('There is no such pin.'), { status: 404 });
    return pin;
}

/** Pins a report at the end of the dashboard. The query is checked as running it would check it. */
async function create(body, userId) {
    const report = String(body?.report ?? '');
    checked(report, body?.query);
    const [{ id }] = await q(`INSERT INTO report_pins (title, report_key, query, view, preset, wide, position, created_by_user_id)
                              VALUES (:title, :report, :query, :view, :preset, :wide,
                                      (SELECT coalesce(max(position), 0) + 1 FROM report_pins), :userId)
                              RETURNING id`, {
        title: title(body.title), report, query: JSON.stringify(body.query), view: view(body.view),
        preset: body.preset ? String(body.preset).slice(0, 200) : null, wide: body.wide === true, userId: userId ?? null,
    }, QueryTypes.SELECT);
    return one(id);
}

/** Renames, redraws or widens a pin; fields left out are kept. */
async function update(id, body) {
    await one(id);
    const sets = []; const r = { id };
    if (body?.title !== undefined) { sets.push('title = :title'); r.title = title(body.title); }
    if (body?.view !== undefined) { sets.push('view = :view'); r.view = view(body.view); }
    if (body?.wide !== undefined) { sets.push('wide = :wide'); r.wide = body.wide === true; }
    if (sets.length) await q(`UPDATE report_pins SET ${sets.join(', ')}, updated_at = NOW() WHERE id = :id`, r, QueryTypes.UPDATE);
    return one(id);
}

/** Puts the pins in the order given; pins not named keep their places after them. */
async function reorder(ids) {
    if (!Array.isArray(ids) || !ids.every((x) => Number.isInteger(Number(x)))) throw new ReportError('Give the pins as a list of ids.');
    await db.sequelize.transaction(async (transaction) => {
        for (const [i, id] of ids.entries()) {
            await db.sequelize.query('UPDATE report_pins SET position = :i WHERE id = :id', { replacements: { i: i + 1, id: Number(id) }, transaction });
        }
        // The rest after them, in the order they had.
        await db.sequelize.query(`UPDATE report_pins p SET position = o.n FROM (
                                    SELECT id, :base + row_number() OVER (ORDER BY position, id) AS n FROM report_pins WHERE NOT (id = ANY(ARRAY[:ids]::int[]))
                                  ) o WHERE o.id = p.id`, { replacements: { base: ids.length, ids: ids.length ? ids.map(Number) : [0] }, transaction });
    });
    return list();
}

async function remove(id) {
    await one(id);
    await q('DELETE FROM report_pins WHERE id = :id', { id }, QueryTypes.DELETE);
    return { removed: id };
}

module.exports = { list, create, update, reorder, remove };
