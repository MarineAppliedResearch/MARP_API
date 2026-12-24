'use strict';

/**
 * Test reports (#408): the tables MARE and CDFW's MPA reports print, regenerated from MARP's
 * records. Each report is one query over a cruise's survey lines, grouped as the caller asks.
 *
 * Everything counts people's records only (observations a model did not make), as the reports
 * did. Lines are transects of kind 'survey'; distance is the planar distance between a line's
 * position seconds; depth is the ROV's at that second.
 *
 * @module service/reports.service
 */

const db = require('../model');

class ReportError extends Error {
    constructor(message) { super(message); this.status = 400; }
}

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });

/** What a report can be grouped by: each a column of the `lines` CTE below. */
const GROUPS = {
    cruise: { label: 'Cruise', sql: 'l.cruise' },
    year: { label: 'Year', sql: 'l.year' },
    status: { label: 'MPA or reference', sql: 'l.status' },
    protection: { label: 'Protection', sql: 'l.protection' },
    site: { label: 'Site', sql: 'l.site' },
    dive: { label: 'Dive', sql: "l.cruise || ' · dive ' || l.dive" },
    line: { label: 'Line', sql: "l.cruise || ' · dive ' || l.dive || ' · line ' || l.line" },
};

// The reports' habitat classes (statewide 2014-16 methods): hard is rock and/or boulder, soft
// is cobble, gravel, sand and/or mud, mixed is both at once. Old asphalt counted as hard there.
const HARD = ['rock', 'boulder', 'old asphalt'];
const SOFT = ['cobble', 'gravel', 'sand', 'mud'];
const SUBSTRATES = ['rock', 'boulder', 'cobble', 'gravel', 'sand', 'mud'];
// Stretches the reviewer marked as not on the line; those seconds are left out of the habitat.
const NOT_ON_LINE = ['off transect', 'off bottom', 'backside', 'stop', 'pull'];

/** Published presets: the query that regenerates a table in one of the reports. */
const STATEWIDE = ['CIAP 2014A', 'CIAP 2014B', 'CIAP 2014C', 'CIAP 2015D', 'CIAP 2016E'];
const NORTH_COAST = ['NCMPA 2014', 'NCMPA 2015'];
const CHANNEL_ISLANDS = ['CIMPA 2005', 'CIMPA 2006', 'CIMPA 2007', 'CIMPA 2008'];

const REPORTS = {
    effort: {
        title: 'Survey effort',
        icon: 'bi-signpost-split',
        about: 'Sites, lines, kilometres, hours and depth of the survey lines.',
        presets: [
            { name: 'Statewide 2014–16 · Table 1', projects: STATEWIDE, groupBy: ['cruise'] },
            { name: 'North Coast 2017 · Table 1', projects: NORTH_COAST, groupBy: ['status', 'site'] },
            { name: 'Channel Islands 2008 · Table 1', projects: CHANNEL_ISLANDS, groupBy: ['site', 'year'] },
            { name: 'Channel Islands 2008 · Appendix 6', projects: ['CIMPA 2008'], groupBy: ['line'] },
        ],
    },
    habitat: {
        title: 'Habitat',
        icon: 'bi-layers',
        about: 'Hard, mixed and soft habitat, and how much of the line each substrate covered, by distance.',
        presets: [
            { name: 'Statewide 2014–16 · Figure 1', projects: STATEWIDE, groupBy: ['cruise'] },
            { name: 'North Coast 2017 · habitat by MPA', projects: NORTH_COAST, groupBy: ['status', 'site'] },
            { name: 'Channel Islands 2008 · Table 6', projects: ['CIMPA 2008'], groupBy: ['site'] },
        ],
    },
    counts: {
        title: 'Counts',
        icon: 'bi-123',
        about: 'Fish and invertebrates counted, the taxa, and the count per kilometre of line.',
        presets: [
            { name: 'Statewide 2014–16 · Tables 3–4', projects: STATEWIDE, groupBy: ['cruise'] },
        ],
    },
    species: {
        title: 'Species',
        icon: 'bi-list-ul',
        about: 'Each taxon: how many, on how many lines, its size and its depth.',
        presets: [
            { name: 'North Coast 2017 · Table 2 (fish)', projects: NORTH_COAST, groupBy: [], type: 'Fish' },
            { name: 'North Coast 2017 · Table 3 (invertebrates)', projects: NORTH_COAST, groupBy: [], type: 'Invert' },
            { name: 'Statewide 2014–16 · fish by cruise', projects: STATEWIDE, groupBy: ['cruise'], type: 'Fish' },
        ],
    },
};

/** The reports, their presets and the choices a query can make. */
async function catalogue() {
    const projects = await q(`SELECT p.project_id AS id, p.name, min(t.start_utc)::date AS first, count(*)::int AS lines
                                FROM projects p JOIN dives d ON d.project_id = p.project_id
                                JOIN transects t ON t.dive_id = d.id AND t.kind = 'survey'
                               GROUP BY 1, 2 ORDER BY min(t.start_utc)`);
    return {
        reports: Object.entries(REPORTS).map(([key, r]) => ({ key, ...r })),
        groups: Object.entries(GROUPS).map(([key, g]) => ({ key, label: g.label })),
        projects,
    };
}

/** The query's choices, checked. */
function checked(key, body) {
    if (!REPORTS[key]) throw new ReportError(`There is no report called "${key}".`);
    const projects = [...new Set((body?.projects ?? []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!projects.length) throw new ReportError('Pick at least one cruise.');
    const groupBy = [...new Set(body?.groupBy ?? [])];
    const unknown = groupBy.filter((g) => !GROUPS[g]);
    if (unknown.length) throw new ReportError(`Cannot group by ${unknown.join(', ')}.`);
    if (groupBy.length > 3) throw new ReportError('Group by three things at most.');
    const status = body?.status ?? 'all';
    if (!['all', 'MPA', 'Reference'].includes(status)) throw new ReportError('Status is all, MPA or Reference.');
    const type = body?.type ?? 'Fish';
    if (!['Fish', 'Invert'].includes(type)) throw new ReportError('Type is Fish or Invert.');
    return { projects, groupBy, status, type };
}

/** The selected cruises' survey lines, with their site, and the grouping columns g0..gN. */
function linesSql({ groupBy, status }) {
    const keys = groupBy.map((g, i) => `coalesce((${GROUPS[g].sql})::text, '(not set)') AS g${i}`);
    return `lines AS (
        SELECT l.*${keys.length ? `, ${keys.join(', ')}` : ''} FROM (
          SELECT t.id, t.dive_id, t.start_utc, t.end_utc, p.name AS cruise, d.dive_number AS dive, t.label AS line,
                 extract(year FROM t.start_utc)::int AS year, s.code AS site, s.designation AS status,
                 s.protection_type AS protection
            FROM transects t JOIN dives d ON d.id = t.dive_id JOIN projects p ON p.project_id = d.project_id
            LEFT JOIN sites s ON s.id = t.site_id
           WHERE d.project_id IN (:projects) AND t.kind = 'survey'
             ${status === 'all' ? '' : 'AND s.designation = :status'}) l)`;
}

/** Each line's position seconds, with the distance moved since the one before. */
const SECS = `secs AS (
    SELECT l.id AS line_id, ps.recorded_at, ps.depth_m,
           coalesce(sqrt((ps.easting - lag(ps.easting) OVER w) ^ 2 + (ps.northing - lag(ps.northing) OVER w) ^ 2), 0) AS dm
      FROM lines l JOIN position_samples ps ON ps.dive_id = l.dive_id AND ps.recorded_at BETWEEN l.start_utc AND l.end_utc
    WINDOW w AS (PARTITION BY l.id ORDER BY ps.recorded_at))`;

/** Per line: metres, seconds with a position, and its depths. */
const PER_LINE = `per AS (
    SELECT line_id, sum(dm) AS m, min(depth_m) AS dmin, max(depth_m) AS dmax, sum(depth_m) AS dsum, count(depth_m) AS dn
      FROM secs GROUP BY 1)`;

const gcols = (groupBy, alias = 'l') => groupBy.map((_, i) => `${alias}.g${i}`);
const groupColumns = (groupBy) => groupBy.map((g, i) => ({ key: `g${i}`, label: GROUPS[g].label }));
const orderBy = (groupBy, alias = 'l') => (groupBy.length ? `ORDER BY ${gcols(groupBy, alias).join(', ')}` : '');
const groupClause = (groupBy, alias = 'l') => (groupBy.length ? `GROUP BY ${gcols(groupBy, alias).join(', ')}` : '');
const selectGroups = (groupBy, alias = 'l') => gcols(groupBy, alias).map((c, i) => `${c} AS g${i}`);

async function effort(p) {
    const isLine = p.groupBy.includes('line');
    const rows = await q(`WITH ${linesSql(p)}, ${SECS}, ${PER_LINE}
        SELECT ${[...selectGroups(p.groupBy),
        `to_char(min(l.start_utc), 'YYYY-MM-DD') AS first`, `to_char(max(l.end_utc), 'YYYY-MM-DD') AS last`,
        'count(DISTINCT l.site)::int AS sites', 'count(*)::int AS lines',
        'round((sum(per.m) / 1000)::numeric, 2)::float AS km',
        'round((sum(extract(epoch FROM l.end_utc - l.start_utc)) / 3600)::numeric, 2)::float AS hours',
        'round((sum(per.m) / nullif(sum(extract(epoch FROM l.end_utc - l.start_utc)), 0))::numeric, 2)::float AS speed',
        'round(min(per.dmin)::numeric, 1)::float AS depth_min',
        'round((sum(per.dsum) / nullif(sum(per.dn), 0))::numeric, 1)::float AS depth_mean',
        'round(max(per.dmax)::numeric, 1)::float AS depth_max',
        // Times are formatted below: a colon in the SQL would read as a named replacement.
        ...(isLine ? ['min(l.start_utc) AS start', 'max(l.end_utc) AS end'] : []),
    ].join(', ')}
          FROM lines l LEFT JOIN per ON per.line_id = l.id ${groupClause(p.groupBy)} ${orderBy(p.groupBy)}`, p);
    const hms = (v) => (v ? new Date(v).toISOString().slice(11, 19) : null);
    if (isLine) for (const r of rows) { r.start = hms(r.start); r.end = hms(r.end); }
    return {
        columns: [...groupColumns(p.groupBy),
            { key: 'first', label: 'From' }, { key: 'last', label: 'To' },
            ...(isLine ? [{ key: 'start', label: 'Start (UTC)' }, { key: 'end', label: 'End (UTC)' }] : []),
            { key: 'sites', label: 'Sites', num: true }, { key: 'lines', label: 'Lines', num: true },
            { key: 'km', label: 'Km', num: true }, { key: 'hours', label: 'Hours', num: true },
            { key: 'speed', label: 'Speed (m/s)', num: true },
            { key: 'depth_min', label: 'Depth min (m)', num: true }, { key: 'depth_mean', label: 'Depth mean (m)', num: true },
            { key: 'depth_max', label: 'Depth max (m)', num: true }],
        rows,
        chart: { type: 'bar', series: [{ key: 'km', label: 'Km' }] },
    };
}

async function habitat(p) {
    const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
    const rows = await q(`WITH ${linesSql(p)}, ${SECS},
        h AS (
          -- A habitat stretch runs from its time code to its end time code, rolling over midnight.
          SELECT se.transect_id AS line_id, lower(o.comname) AS kind, o.observed_at AS s0,
                 o.observed_at + make_interval(secs => mod((extract(epoch FROM o.etc::interval - o.tc::interval) + 86400)::numeric, 86400)::float) AS s1
            FROM observations o JOIN sessions se ON se.session_id = o.session_id
           WHERE se.transect_id IN (SELECT id FROM lines) AND se.type = 'Habitat' AND o.ml_model_id IS NULL
             AND o.etc ~ '^\\d{1,2}:\\d{2}:\\d{2}$' AND o.tc ~ '^\\d{1,2}:\\d{2}:\\d{2}$'),
        c AS (
          SELECT s.line_id, s.dm,
                 bool_or(h.kind IN (${list(HARD)})) AS hard, bool_or(h.kind IN (${list(SOFT)})) AS soft,
                 bool_or(h.kind IN (${list(NOT_ON_LINE)})) AS off,
                 ${SUBSTRATES.map((k) => `bool_or(h.kind = '${k}') AS "${k}"`).join(', ')}
            FROM secs s LEFT JOIN h ON h.line_id = s.line_id AND s.recorded_at >= h.s0 AND s.recorded_at < h.s1
           GROUP BY s.line_id, s.recorded_at, s.dm),
        k AS (
          SELECT c.*, CASE WHEN off THEN 'off' WHEN hard AND soft THEN 'mixed' WHEN hard THEN 'hard'
                           WHEN soft THEN 'soft' ELSE 'none' END AS cls FROM c)
        SELECT ${[...selectGroups(p.groupBy),
        'count(DISTINCT l.id)::int AS lines',
        'round((sum(k.dm) / 1000)::numeric, 2)::float AS km',
        ...['hard', 'mixed', 'soft'].map((c) => `round((100 * sum(k.dm) FILTER (WHERE k.cls = '${c}')
              / nullif(sum(k.dm) FILTER (WHERE k.cls IN ('hard', 'mixed', 'soft')), 0))::numeric, 1)::float AS ${c}`),
        ...SUBSTRATES.map((s) => `round((100 * sum(k.dm) FILTER (WHERE k."${s}" AND k.cls <> 'off')
              / nullif(sum(k.dm) FILTER (WHERE k.cls IN ('hard', 'mixed', 'soft')), 0))::numeric, 1)::float AS "s_${s}"`),
        `round((100 * sum(k.dm) FILTER (WHERE k.cls = 'off') / nullif(sum(k.dm), 0))::numeric, 1)::float AS off`,
        `round((100 * sum(k.dm) FILTER (WHERE k.cls = 'none') / nullif(sum(k.dm), 0))::numeric, 1)::float AS unlogged`,
    ].join(', ')}
          FROM lines l JOIN k ON k.line_id = l.id ${groupClause(p.groupBy)} ${orderBy(p.groupBy)}`, p);
    return {
        columns: [...groupColumns(p.groupBy),
            { key: 'lines', label: 'Lines', num: true }, { key: 'km', label: 'Km', num: true },
            { key: 'hard', label: '% hard', num: true, tip: 'Rock and/or boulder (or old asphalt) only' },
            { key: 'mixed', label: '% mixed', num: true, tip: 'Rock or boulder together with cobble, gravel, sand or mud' },
            { key: 'soft', label: '% soft', num: true, tip: 'Cobble, gravel, sand and/or mud only' },
            ...SUBSTRATES.map((s) => ({ key: `s_${s}`, label: `% ${s}`, num: true,
                tip: `Share of the line's length where ${s} was logged; substrates overlap, so these add to more than 100` })),
            { key: 'off', label: '% off line', num: true, tip: 'Marked off transect, off bottom, backside, stop or pull; left out of the other columns' },
            { key: 'unlogged', label: '% no habitat', num: true, tip: 'Length with no habitat logged; left out of the other columns' }],
        rows,
        chart: { type: 'stacked', series: [{ key: 'hard', label: 'Hard' }, { key: 'mixed', label: 'Mixed' }, { key: 'soft', label: 'Soft' }] },
    };
}

async function counts(p) {
    const rows = await q(`WITH ${linesSql(p)}, ${SECS}, ${PER_LINE},
        g AS (SELECT ${[...selectGroups(p.groupBy), 'count(*)::int AS lines', 'sum(per.m) AS m'].join(', ')}
                FROM lines l LEFT JOIN per ON per.line_id = l.id ${groupClause(p.groupBy)}),
        o AS (SELECT ${[...selectGroups(p.groupBy), 'se.type',
        'sum(coalesce(o.count, 1))::int AS counted', 'count(*)::int AS records', 'count(DISTINCT o.comname)::int AS taxa'].join(', ')}
                FROM observations o JOIN sessions se ON se.session_id = o.session_id JOIN lines l ON l.id = se.transect_id
               WHERE se.type IN ('Fish', 'Invert') AND o.ml_model_id IS NULL
               GROUP BY ${[...gcols(p.groupBy), 'se.type'].join(', ')})
        SELECT ${[...selectGroups(p.groupBy, 'g'), 'g.lines', 'round((g.m / 1000)::numeric, 2)::float AS km',
        `coalesce(max(o.counted) FILTER (WHERE o.type = 'Fish'), 0) AS fish`,
        `coalesce(max(o.taxa) FILTER (WHERE o.type = 'Fish'), 0) AS fish_taxa`,
        `coalesce(max(o.counted) FILTER (WHERE o.type = 'Invert'), 0) AS inverts`,
        `coalesce(max(o.taxa) FILTER (WHERE o.type = 'Invert'), 0) AS invert_taxa`].join(', ')}
          FROM g LEFT JOIN o ON ${p.groupBy.length ? gcols(p.groupBy, 'g').map((c, i) => `${c} = o.g${i}`).join(' AND ') : 'true'}
         GROUP BY ${[...gcols(p.groupBy, 'g'), 'g.lines', 'g.m'].join(', ')} ${orderBy(p.groupBy, 'g')}`, p);
    // Per km and share of the total are worked out here, from the rows the query returned.
    const total = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    const fishAll = total('fish');
    const invAll = total('inverts');
    for (const r of rows) {
        r.fish_km = r.km ? Math.round(r.fish / r.km) : null;
        r.fish_pct = fishAll ? Math.round((1000 * r.fish) / fishAll) / 10 : null;
        r.inverts_km = r.km ? Math.round(r.inverts / r.km) : null;
        r.inverts_pct = invAll ? Math.round((1000 * r.inverts) / invAll) / 10 : null;
    }
    return {
        columns: [...groupColumns(p.groupBy),
            { key: 'lines', label: 'Lines', num: true }, { key: 'km', label: 'Km', num: true },
            { key: 'fish', label: 'Fish counted', num: true }, { key: 'fish_taxa', label: 'Fish taxa', num: true },
            { key: 'fish_km', label: 'Fish per km', num: true }, { key: 'fish_pct', label: '% of fish', num: true },
            { key: 'inverts', label: 'Inverts counted', num: true }, { key: 'invert_taxa', label: 'Invert taxa', num: true },
            { key: 'inverts_km', label: 'Inverts per km', num: true }, { key: 'inverts_pct', label: '% of inverts', num: true }],
        rows,
        chart: { type: 'bar', series: [{ key: 'fish', label: 'Fish' }, { key: 'inverts', label: 'Invertebrates' }] },
    };
}

async function species(p) {
    const rows = await q(`WITH ${linesSql(p)},
        o AS (SELECT l.*, o.comname, coalesce(o.count, 1) AS n, o.coarsesize AS size, ps.depth_m
                FROM observations o JOIN sessions se ON se.session_id = o.session_id JOIN lines l ON l.id = se.transect_id
                LEFT JOIN position_samples ps ON ps.dive_id = l.dive_id AND ps.recorded_at = date_trunc('second', o.observed_at)
               WHERE se.type = :type AND o.ml_model_id IS NULL),
        t AS (SELECT ${p.groupBy.length ? gcols(p.groupBy).map((c, i) => `${c} AS g${i}`).join(', ') + ',' : ''} count(*)::int AS all_lines
                FROM lines l ${groupClause(p.groupBy)})
        SELECT ${[...selectGroups(p.groupBy), 'l.comname AS taxon',
        'sum(l.n)::int AS counted', 'count(*)::int AS records', 'count(DISTINCT l.id)::int AS lines',
        'max(t.all_lines) AS all_lines',
        'count(l.size)::int AS sized',
        'round(avg(l.size)::numeric, 1)::float AS size_mean', 'min(l.size)::float AS size_min', 'max(l.size)::float AS size_max',
        'round(avg(l.depth_m)::numeric, 1)::float AS depth_mean', 'round(min(l.depth_m)::numeric, 1)::float AS depth_min',
        'round(max(l.depth_m)::numeric, 1)::float AS depth_max'].join(', ')}
          FROM o l JOIN t ON ${p.groupBy.length ? gcols(p.groupBy).map((c, i) => `${c} = t.g${i}`).join(' AND ') : 'true'}
         GROUP BY ${[...gcols(p.groupBy), 'l.comname'].join(', ')}
         ORDER BY ${[...gcols(p.groupBy), 'sum(l.n) DESC'].join(', ')}`, p);
    for (const r of rows) r.lines_pct = r.all_lines ? Math.round((1000 * r.lines) / r.all_lines) / 10 : null;
    return {
        columns: [...groupColumns(p.groupBy), { key: 'taxon', label: 'Taxon' },
            { key: 'counted', label: 'Counted', num: true }, { key: 'records', label: 'Records', num: true },
            { key: 'lines', label: 'Lines seen on', num: true }, { key: 'lines_pct', label: '% of lines', num: true },
            { key: 'sized', label: 'Sized', num: true, tip: 'Records with a size' },
            { key: 'size_mean', label: 'Size mean (cm)', num: true }, { key: 'size_min', label: 'Size min (cm)', num: true },
            { key: 'size_max', label: 'Size max (cm)', num: true },
            { key: 'depth_mean', label: 'Depth mean (m)', num: true }, { key: 'depth_min', label: 'Depth min (m)', num: true },
            { key: 'depth_max', label: 'Depth max (m)', num: true }],
        rows,
        chart: { type: 'hbar', label: 'taxon', top: 25, series: [{ key: 'counted', label: 'Counted' }] },
    };
}

const RUN = { effort, habitat, counts, species };

/**
 * Runs one report.
 *
 * @param {string} key - effort, habitat, counts or species.
 * @param {{projects: number[], groupBy?: string[], status?: string, type?: string}} body
 * @returns {Promise<{columns: object[], rows: object[], chart: object, query: object}>}
 */
async function run(key, body) {
    const p = checked(key, body);
    const started = Date.now();
    const out = await RUN[key](p);
    return { ...out, query: { report: key, ...p }, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

module.exports = { catalogue, run, checked, ReportError, REPORTS, GROUPS };
