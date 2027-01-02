'use strict';
/**
 * Saved queries for a cruise, built in a designer like Access's (#405, R8a, 2026-12-22).
 *
 * A query is a definition, never SQL: which table it looks in, and a grid of fields -- each with
 * Show, Sort, Total and criteria, and "or" rows -- as Access's query grid has them. MARP runs it
 * itself, inside one cruise, with a fixed list of tests, so it is safe to run again on every
 * processing. A look-up changes nothing; a check expects no rows; a fix is a query with an action,
 * stored as a fix step (positional-fixes.js), whose conditions are the query's criteria.
 *
 * Criteria are typed as in Access: `> 5`, `between 1 and 10`, `not between 0 and 360`, `is null`,
 * plus the tests that look at the readings either side: `unchanged for 10`, `jumps over 3`,
 * `changes by more than 30`.
 *
 * Pure functions only; loading the rows and storing the queries is positional.service.js.
 *
 * @fileoverview The query designer's engine.
 * @module service/positional-queries
 */

const fixes = require('./positional-fixes');

const SENSOR_FIELDS = [['depth_m', 'Depth'], ['heading', 'Heading'], ['pitch', 'Pitch'], ['roll', 'Roll'], ['camera_tilt', 'Camera tilt'],
    ['forward_range_m', 'Forward range'], ['altitude_m', 'Down range'], ['temperature', 'Temperature'], ['conductivity', 'Conductivity'],
    ['total_dissolved_solids', 'TDS'], ['salinity', 'Salinity'], ['specific_gravity', 'Specific gravity'], ['dissolved_oxygen', 'Dissolved oxygen'],
    ['o2_saturation', 'O2 saturation']];

/**
 * The tables a query can look in, and their fields. `time` tables are in time order, so the tests
 * that compare a row with the ones either side work on them; `readings` names the kind of reading a
 * fix on the table changes.
 */
const TABLES = {
    position: { name: 'Tracking fixes (SM, Hypack)', time: true, readings: 'position',
        fields: [['time', 'Time'], ['dive', 'Dive'], ['line', 'Line'], ['file', 'File'], ['x', 'X'], ['y', 'Y'], ['position', 'Position (X and Y)'],
            ['depth_m', 'Depth'], ['heading', 'Heading'], ['ship_x', 'Ship X'], ['ship_y', 'Ship Y'], ['ship_heading', 'Ship heading'],
            ['ship_satellites', 'Ship satellites'], ['ship_gps_mode', 'Ship GPS mode']] },
    sensors: { name: 'Sensor readings (OSD)', time: true, readings: 'sensors',
        fields: [['time', 'Time'], ['dive', 'Dive'], ['line', 'Line'], ['file', 'File'], ...SENSOR_FIELDS] },
    seconds: { name: 'Processed seconds', time: true,
        fields: [['time', 'Time'], ['dive', 'Dive'], ['line', 'Line'], ['origin', 'How made'], ['easting', 'X'], ['northing', 'Y'],
            ['easting_raw', 'X before smoothing'], ['northing_raw', 'Y before smoothing'], ['latitude', 'Latitude'], ['longitude', 'Longitude'],
            ['moved', 'Moved (m)'], ...SENSOR_FIELDS] },
    lines: { name: 'Lines', time: false,
        fields: [['dive', 'Dive'], ['line', 'Line'], ['start', 'Start'], ['end', 'End'], ['seconds', 'Seconds'], ['do_not_process', 'Do not process'], ['notes', 'Notes']] },
    stops: { name: 'Stops, pulls and offs', time: false,
        fields: [['dive', 'Dive'], ['line', 'Line'], ['type', 'Type'], ['start', 'Start'], ['end', 'End'], ['seconds', 'Seconds'], ['notes', 'Notes']] },
};
/** Fields that hold text: = and <> compare them as text, and they cannot be summed. */
const TEXT = new Set(['dive', 'line', 'file', 'origin', 'type', 'notes', 'time', 'start', 'end', 'do_not_process']);
const TOTALS = ['group', 'count', 'sum', 'avg', 'min', 'max'];
const TOTAL_WORDS = { group: 'Group by', count: 'Count', sum: 'Sum', avg: 'Avg', min: 'Min', max: 'Max' };

const num = String.raw`(-?\d+(?:\.\d+)?)`;
/**
 * One criteria cell, as Access takes it, to a test: {op, value}; an empty cell is null.
 *
 * @param {string} text
 * @returns {{op: string, value: *}|{problem: string}|null}
 */
function parseCriteria(text) {
    const t = String(text ?? '').trim().replace(/\s+/g, ' ');
    if (!t) return null;
    const low = t.toLowerCase();
    let m;
    if (/^is (null|empty)$/.test(low)) return { op: 'is_null', value: null };
    if (/^is not (null|empty)$/.test(low)) return { op: 'not_null', value: null };
    if ((m = new RegExp(`^(not )?between ${num} and ${num}$`).exec(low))) {
        const a = Number(m[2]); const b = Number(m[3]);
        return { op: m[1] ? 'outside' : 'between', value: [Math.min(a, b), Math.max(a, b)] };
    }
    if ((m = new RegExp(`^unchanged for (?:at least |>= ?)?${num}(?: ?s(?:econds?)?)?$`).exec(low))) return { op: 'unchanged_for', value: Number(m[1]) };
    if ((m = new RegExp(`^jumps (?:over|more than|by more than) ${num}(?: ?m)?(?: (?:a|per) second)?$`).exec(low))) return { op: 'jump_over', value: Number(m[1]) };
    if ((m = new RegExp(`^changes by (?:more than|over) ${num}$`).exec(low))) return { op: 'changes_by', value: Number(m[1]) };
    if ((m = /^(>=|<=|<>|!=|>|<|=)\s*(.+)$/.exec(t))) {
        const op = m[1] === '<>' ? '!=' : m[1];
        const raw = m[2].trim().replace(/^"(.*)"$/, '$1');
        const n = Number(raw);
        if (Number.isFinite(n) && raw !== '') return { op, value: n };
        if (op === '=' || op === '!=') return { op, value: raw };
        return { problem: `"${t}": ${m[1]} needs a number.` };
    }
    const n = Number(t);
    if (Number.isFinite(n)) return { op: '=', value: n };
    if (/^"?[\w .-]+"?$/.test(t)) return { op: '=', value: t.replace(/^"(.*)"$/, '$1') };
    return { problem: `"${t}" is not a test MARP knows. Try > 5, between 1 and 10, is null, unchanged for 10, jumps over 3.` };
}

/** The tables with a cruise's own sensors among their fields: [[column, name], ...]. */
const tablesWith = (sensors = []) => Object.fromEntries(Object.entries(TABLES).map(([k, t]) => [k, ['sensors', 'seconds'].includes(k) ? { ...t, fields: [...t.fields, ...sensors] } : t]));

const fieldName = (table, f, tables = TABLES) => tables[table]?.fields.find(([k]) => k === f)?.[1] ?? f;

/**
 * A query's criteria as groups of conditions -- the criteria row, then each "or" row -- and any
 * problem with them or with its fields.
 *
 * @param {{table: string, fields: Array<{column, show, sort, total, criteria, or: string[]}>}} query
 * @returns {{groups: Array<Array<{column, op, value}>>, problem: (string|null)}}
 */
function groupsFrom(query, tables = TABLES) {
    const t = tables[query?.table];
    if (!t) return { groups: [], problem: 'Choose the table to look in.' };
    const fields = Array.isArray(query.fields) ? query.fields : [];
    const known = new Set(t.fields.map(([k]) => k));
    const rowsOfCriteria = Math.max(1, ...fields.map((f) => 1 + (Array.isArray(f.or) ? f.or.length : 0)));
    const groups = [];
    for (let row = 0; row < rowsOfCriteria; row++) {
        const g = [];
        for (const f of fields) {
            if (!known.has(f.column)) return { groups: [], problem: `"${f.column}" is not a field of ${t.name}.` };
            const cell = row === 0 ? f.criteria : f.or?.[row - 1];
            const c = parseCriteria(cell);
            if (!c) continue;
            if (c.problem) return { groups: [], problem: `${fieldName(query.table, f.column, tables)}: ${c.problem}` };
            if (fixes.NEIGHBOUR_OPS.includes(c.op) && !t.time) return { groups: [], problem: `${fieldName(query.table, f.column, tables)}: "${cell}" compares a row with the ones either side, which ${t.name} does not have.` };
            if (f.column === 'time') return { groups: [], problem: 'Choose the times in "Look in" (from and to), not as criteria.' };
            if (typeof c.value === 'string' && !TEXT.has(f.column)) return { groups: [], problem: `${fieldName(query.table, f.column, tables)}: "${cell}" needs a number, like > 5 or between 1 and 10.` };
            g.push({ column: f.column, op: c.op, value: c.value });
        }
        if (g.length) groups.push(g);
    }
    for (const g of groups) {
        const bad = fixes.conditionsProblem(query.table, g, [...known]);
        if (bad) return { groups: [], problem: bad };
    }
    for (const f of fields) {
        if (f.total && !TOTALS.includes(f.total)) return { groups: [], problem: `"${f.total}" is not a total MARP knows.` };
        if (['sum', 'avg'].includes(f.total) && TEXT.has(f.column)) return { groups: [], problem: `${fieldName(query.table, f.column, tables)} is text: it can be counted or grouped, not added up.` };
        if (f.sort && !['asc', 'desc'].includes(f.sort)) return { groups: [], problem: 'Sort first to last, or last to first.' };
    }
    return { groups, problem: null };
}

/**
 * The rows a query's criteria catch. `sequences` are arrays of rows each in time order (one per
 * file or dive), so the tests that look at the readings either side see the right neighbours.
 */
function matchRows(sequences, groups) {
    const out = [];
    for (const rows of sequences) {
        const caught = fixes.caughtBy(rows, { whenAny: groups });
        rows.forEach((r, i) => { if (caught[i]) out.push(r); });
    }
    return out;
}

const display = (v) => (v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : v);

/**
 * The answer: the shown fields, sorted, or -- when any field has a total -- one row per group, as
 * Access's totals query gives it. Rows from a time table carry where they came from.
 *
 * @returns {{columns: Array<{key, name}>, rows: object[], total: number}} `total`: rows before the cap.
 */
function answer(matched, query, { cap = 2000, tables = TABLES } = {}) {
    const fields = (query.fields || []).filter((f) => f.column);
    const totals = fields.some((f) => f.total && f.total !== 'group');
    const shown = fields.filter((f) => f.show !== false);
    const value = (r, c) => (c === 'position' ? (r.x === null || r.x === undefined ? null : `${r.x}, ${r.y}`) : r[c] ?? null);
    let rows;
    let columns;
    if (totals) {
        const by = shown.filter((f) => !f.total || f.total === 'group');
        const agg = shown.filter((f) => f.total && f.total !== 'group');
        const groups = new Map();
        for (const r of matched) {
            const key = JSON.stringify(by.map((f) => display(value(r, f.column))));
            if (!groups.has(key)) groups.set(key, { key: by.map((f) => display(value(r, f.column))), rows: [] });
            groups.get(key).rows.push(r);
        }
        columns = [...by.map((f) => ({ key: f.column, name: fieldName(query.table, f.column, tables) })),
            ...agg.map((f) => ({ key: `${f.total}_${f.column}`, name: `${TOTAL_WORDS[f.total]} of ${fieldName(query.table, f.column, tables)}` }))];
        rows = [...groups.values()].map((g) => {
            const row = {};
            by.forEach((f, i) => { row[f.column] = g.key[i]; });
            for (const f of agg) {
                const vals = g.rows.map((r) => value(r, f.column)).filter((v) => v !== null && v !== undefined);
                const nums = vals.map(Number).filter(Number.isFinite);
                const k = `${f.total}_${f.column}`;
                row[k] = f.total === 'count' ? vals.length
                    : f.total === 'sum' ? round(nums.reduce((a, b) => a + b, 0))
                        : f.total === 'avg' ? (nums.length ? round(nums.reduce((a, b) => a + b, 0) / nums.length) : null)
                            : f.total === 'min' ? (nums.length ? Math.min(...nums) : null) : (nums.length ? Math.max(...nums) : null);
            }
            return row;
        });
    } else {
        const time = TABLES[query.table]?.time;
        const ref = time && query.table !== 'seconds' ? [{ key: 'file', name: 'File' }, { key: 'line_number', name: 'File line' }] : [];
        const withTime = time && !shown.some((f) => f.column === 'time') ? [{ key: 'time', name: 'Time' }] : [];
        columns = [...ref, ...withTime, ...shown.filter((f) => !(ref.some((x) => x.key === f.column))).map((f) => ({ key: f.column, name: fieldName(query.table, f.column, tables) }))];
        rows = matched.map((r) => Object.fromEntries(columns.map((c) => [c.key, display(c.key === 'position' ? value(r, 'position') : r[c.key] ?? null)])));
    }
    // Sort by the fields that say so, in their order on the grid.
    const sorts = fields.filter((f) => f.sort).map((f) => ({ key: totals && f.total && f.total !== 'group' ? `${f.total}_${f.column}` : f.column, dir: f.sort === 'desc' ? -1 : 1 }));
    if (sorts.length) {
        rows.sort((a, b) => {
            for (const s of sorts) {
                const x = a[s.key]; const y = b[s.key];
                if (x === y) continue;
                if (x === null || x === undefined) return 1;
                if (y === null || y === undefined) return -1;
                const nx = Number(x); const ny = Number(y);
                const c = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : String(x).localeCompare(String(y), undefined, { numeric: true });
                if (c) return c * s.dir;
            }
            return 0;
        });
    }
    return { columns, rows: rows.slice(0, cap), total: rows.length };
}

const round = (v) => Math.round(v * 1000) / 1000;

/** Matched rows from a time table as stretches per dive, for the strip that shows where they fall. */
function whereInTime(matched) {
    const byDive = new Map();
    for (const r of matched) {
        if (!r.stamped_at) continue;
        const s = Math.floor(r.stamped_at.getTime() / 1000);
        if (!byDive.has(r.dive)) byDive.set(r.dive, []);
        byDive.get(r.dive).push(s);
    }
    const out = [];
    for (const [dive, secs] of byDive) {
        secs.sort((a, b) => a - b);
        const st = [];
        for (const s of secs) { const last = st[st.length - 1]; if (last && s - last[1] <= 2) last[1] = s; else st.push([s, s]); }
        out.push({ dive, rows: secs.length, stretches: st.slice(0, 300) });
    }
    return out;
}

module.exports = { TABLES, tablesWith, TOTALS, TOTAL_WORDS, parseCriteria, groupsFrom, matchRows, answer, whereInTime };
