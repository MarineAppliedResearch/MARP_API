'use strict';

/**
 * The Session Viewer's table (#418): every session, grouped into lines, a page at a time.
 *
 * The page used to read every project's sessions before it showed anything -- 18,000 sessions,
 * about two seconds of "Reading every project's sessions" (Isaac, 2026-12-30). The grouping,
 * the column filters and the paging are done here instead, so the first page is one small
 * answer, and the page reads the next ones ahead as the Mosaic does.
 *
 * A line is a project, dive and line. Filters are by column: null or absent for every value, a
 * list for some (an empty list for none). Type, processor and day last worked narrow the
 * sessions themselves, so a line shows only the matching ones; project, dive, line and site
 * narrow the lines.
 *
 * @module service/session-lines
 */

const db = require('../model');

const SESSION_COLUMNS = ['types', 'people', 'dates'];
const LINE_COLUMNS = ['projects', 'dives', 'lines', 'sites'];
const COLUMNS = [...LINE_COLUMNS, ...SESSION_COLUMNS];
const MAX_PAGE_SIZE = 200;
const MAX_PAGES = 8;

/* The value each column is filtered on, as SQL over the sessions (`b`) or the lines (`l`). */
const SESSION_EXPR = { types: "COALESCE(b.type, '')", people: 'b.person', dates: 'b.day' };
const LINE_EXPR = { projects: 'l.project_id::text', dives: 'l.dive', lines: 'l.line', sites: 'l.site' };

/*
 * Every session with what its filters and its row need. The processor is named as the page
 * names one (name, else username, else "User <id>", else "No processor"); the day last worked is
 * the UTC date of its last change; the site comes through the line it is linked to.
 */
const BASE = `
    SELECT s.session_id, s.project_id, TRIM(COALESCE(s.dive, '')) AS dive, TRIM(COALESCE(s.line, '')) AS line,
           s.type, s.user_id, s.timecode_rate, s."createdAt", s."updatedAt",
           COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(u.username), ''),
                    CASE WHEN s.user_id IS NOT NULL THEN 'User ' || s.user_id END, 'No processor') AS person,
           u.name AS user_name, u.username AS user_username,
           TO_CHAR(COALESCE(s."updatedAt", s."createdAt") AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
           COALESCE(st.name, '') AS site
      FROM sessions s
      LEFT JOIN users u ON u.user_id = s.user_id
      LEFT JOIN transects t ON t.id = s.transect_id
      LEFT JOIN sites st ON st.id = t.site_id`;

/* Dives and lines sort as numbers where they are numbers, then as text -- as the page sorts them. */
const numericFirst = (col) => `(${col} ~ '^[0-9]+(\\.[0-9]+)?$') DESC, CASE WHEN ${col} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${col}::numeric END, ${col}`;

/**
 * Only the columns this knows, each null or a list of strings.
 *
 * @param {Object} [filters]
 * @returns {Object<string, ?Array<string>>}
 */
function cleanFilters(filters) {
    const out = {};
    for (const key of COLUMNS) {
        const v = filters && filters[key];
        out[key] = Array.isArray(v) ? v.map((x) => String(x ?? '')) : null;
    }
    return out;
}

/*
 * The lines left by every filter but `skip`, as SQL with its replacements: `b` the sessions
 * after the session filters, `l` the lines they make after the line filters.
 */
function filteredLines(filters, skip = null, line = null) {
    const replacements = {};
    const where = (exprs, keys) => keys.filter((k) => k !== skip && filters[k] != null).map((k) => {
        if (!filters[k].length) return 'FALSE';
        replacements[k] = filters[k];
        return `${exprs[k]} IN (:${k})`;
    });
    const sessionWhere = where(SESSION_EXPR, SESSION_COLUMNS);
    const lineWhere = where(LINE_EXPR, LINE_COLUMNS);
    if (line) {
        Object.assign(replacements, { oneProject: Number(line.projectId), oneDive: String(line.dive), oneLine: String(line.line) });
        lineWhere.push('l.project_id = :oneProject AND l.dive = :oneDive AND l.line = :oneLine');
    }
    const sql = `
        WITH b AS (SELECT * FROM (${BASE}) x ${sessionWhere.length ? `WHERE ${sessionWhere.map((w) => w.replace(/\bb\./g, 'x.')).join(' AND ')}` : ''}),
             l AS (SELECT b.project_id, b.dive, b.line, MAX(b.site) AS site, COUNT(*)::int AS sessions,
                          MAX(COALESCE(b."updatedAt", b."createdAt")) AS last
                     FROM b GROUP BY b.project_id, b.dive, b.line),
             f AS (SELECT l.*, TRIM(p.name) AS project FROM l JOIN projects p ON p.project_id = l.project_id
                    ${lineWhere.length ? `WHERE ${lineWhere.join(' AND ')}` : ''})`;
    return { sql, replacements };
}

/**
 * Pages of lines under the filters, each with its sessions in full.
 *
 * @param {Object} query
 * @param {Object} [query.filters] - Per column, null for all or a list of values.
 * @param {Array<number>} [query.pages] - 1-based page numbers, at most eight.
 * @param {number} [query.pageSize] - Lines a page, at most 200.
 * @param {boolean} [query.includeTotal] - Count the lines and sessions as well. The visible page
 *   asks; a page read ahead does not, as the Mosaic's prefetch does not.
 * @param {Object} [query.line] - `{ projectId, dive, line }`: that one line only.
 * @returns {Promise<{pageSize: number, pages: Object<number, Array<Object>>, total?: Object}>}
 */
async function linePages({ filters, pages = [1], pageSize = 50, includeTotal = false, line = null } = {}) {
    const f = cleanFilters(filters);
    const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(pageSize)) || 50));
    const wanted = [...new Set((Array.isArray(pages) ? pages : [pages]).map((p) => Math.trunc(Number(p))).filter((p) => p >= 1))].slice(0, MAX_PAGES);
    const { sql, replacements } = filteredLines(f, null, line);
    const SELECT = db.Sequelize.QueryTypes.SELECT;

    const out = { pageSize: size, pages: {} };
    const rowsByPage = await Promise.all(wanted.map((page) => db.sequelize.query(
        `${sql} SELECT * FROM f ORDER BY f.project, ${numericFirst('f.dive')}, ${numericFirst('f.line')} LIMIT :size OFFSET :offset`,
        { replacements: { ...replacements, size, offset: (page - 1) * size }, type: SELECT })));

    // The sessions of every line on these pages, with the detail the table shows.
    const lines = rowsByPage.flat();
    const sessions = lines.length ? await db.sequelize.query(
        `${sql} SELECT b.* FROM b JOIN f ON f.project_id = b.project_id AND f.dive = b.dive AND f.line = b.line
          WHERE (b.project_id, b.dive, b.line) IN (${lines.map((_, i) => `(:p${i}, :d${i}, :l${i})`).join(', ')})
          ORDER BY b.session_id`,
        { replacements: { ...replacements, ...Object.fromEntries(lines.flatMap((r, i) => [[`p${i}`, r.project_id], [`d${i}`, r.dive], [`l${i}`, r.line]])) }, type: SELECT }) : [];
    const ids = sessions.map((s) => s.session_id);
    const [counts, sources] = ids.length ? await Promise.all([
        db.sequelize.query('SELECT session_id, COUNT(*)::int AS n FROM observations WHERE session_id IN (:ids) GROUP BY session_id', { replacements: { ids }, type: SELECT }),
        db.sequelize.query(`SELECT DISTINCT session_id, video_source FROM observations
                             WHERE session_id IN (:ids) AND COALESCE(video_source, '') <> '' ORDER BY video_source`, { replacements: { ids }, type: SELECT }),
    ]) : [[], []];
    const countOf = new Map(counts.map((c) => [c.session_id, c.n]));
    const sourcesOf = new Map();
    for (const s of sources) { if (!sourcesOf.has(s.session_id)) sourcesOf.set(s.session_id, []); sourcesOf.get(s.session_id).push(s.video_source); }
    const byLine = new Map();
    for (const s of sessions) {
        const key = `${s.project_id}\u0000${s.dive}\u0000${s.line}`;
        if (!byLine.has(key)) byLine.set(key, []);
        byLine.get(key).push({
            session_id: s.session_id, project_id: s.project_id, dive: s.dive, line: s.line, type: s.type, user_id: s.user_id,
            timecode_rate: s.timecode_rate, createdAt: s.createdAt, updatedAt: s.updatedAt,
            user: s.user_id == null ? null : { user_id: s.user_id, name: s.user_name, username: s.user_username },
            person: s.person, observationCount: countOf.get(s.session_id) || 0, video_sources: sourcesOf.get(s.session_id) || [],
        });
    }
    wanted.forEach((page, i) => {
        out.pages[page] = rowsByPage[i].map((r) => {
            const on = byLine.get(`${r.project_id}\u0000${r.dive}\u0000${r.line}`) || [];
            return {
                projectId: r.project_id, project: r.project, dive: r.dive, line: r.line, site: r.site,
                sessions: on, people: [...new Set(on.map((s) => s.person))], last: r.last ? new Date(r.last).toISOString() : '',
            };
        });
    });

    if (includeTotal) {
        const [total] = await db.sequelize.query(
            `${sql} SELECT COUNT(*)::int AS lines, COALESCE(SUM(f.sessions), 0)::int AS sessions, (SELECT COUNT(*)::int FROM sessions) AS everything FROM f`,
            { replacements, type: SELECT });
        out.total = total;
    }
    return out;
}

/**
 * One column's values under every other column's filter, each with how many sessions have it.
 * A project's value is its id, with its name as the label.
 *
 * @param {Object} query
 * @param {string} query.column - projects, dives, lines, sites, types, people or dates.
 * @param {Object} [query.filters]
 * @param {Object} [query.line] - `{ projectId, dive, line }`: values among that line's sessions.
 * @returns {Promise<Array<{value: string, label: string, count: number}>>}
 */
async function columnValues({ column, filters, line = null } = {}) {
    if (!COLUMNS.includes(column)) {
        const error = new Error(`column must be one of ${COLUMNS.join(', ')}`);
        error.status = 400;
        throw error;
    }
    const { sql, replacements } = filteredLines(cleanFilters(filters), column, line);
    const SELECT = db.Sequelize.QueryTypes.SELECT;
    const grouped = SESSION_COLUMNS.includes(column)
        ? `SELECT ${SESSION_EXPR[column]} AS value, ${SESSION_EXPR[column]} AS label, COUNT(*)::int AS count
             FROM b JOIN f ON f.project_id = b.project_id AND f.dive = b.dive AND f.line = b.line GROUP BY 1`
        : column === 'projects'
            ? 'SELECT f.project_id::text AS value, MAX(f.project) AS label, SUM(f.sessions)::int AS count FROM f GROUP BY 1'
            : `SELECT ${LINE_EXPR[column].replace('l.', 'f.')} AS value, ${LINE_EXPR[column].replace('l.', 'f.')} AS label, SUM(f.sessions)::int AS count FROM f GROUP BY 1`;
    const order = column === 'dates' ? 'value DESC'
        : column === 'dives' || column === 'lines' ? numericFirst('value')
            : 'LOWER(label), label';
    return db.sequelize.query(`${sql} SELECT * FROM (${grouped}) g ORDER BY ${order}`, { replacements, type: SELECT });
}

module.exports = { linePages, columnValues, COLUMNS };
