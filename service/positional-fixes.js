/**
 * Fix steps applied to a dive's readings (#405, R8).
 *
 * A cruise's fixes are an ordered list of steps, each saying what it applies to and what it does.
 * When a dive is processed, the steps in force are applied in order to copies of its stored
 * readings -- the readings themselves never change -- and each step reports how many readings it
 * caught and when, which the run records. A step that catches a different number of readings
 * than it did on the dive's previous run is named in a warning (decided 2026-12-22).
 *
 * The full before and after of one step is not stored: `changesOf` works it out again from the
 * same readings and steps, which gives the same answer every time.
 *
 * Three kinds so far, each a case of `KINDS`: a clock shift (`time_offset`), marking readings bad
 * by a rule and filling them (`mark_bad`), and changing a column with a formula (`formula`). The
 * other kinds of R8 add a case each.
 *
 * Pure functions only; reading and storing the steps is positional.service.js.
 *
 * @fileoverview Applying positional fix steps.
 * @module service/positional-fixes
 */

'use strict';

const formula = require('./positional-formula');
const { isSensorColumn } = require('./positional-sensors');

/** What a step applies to, in words, for the dashboard and the warnings. */
function scopeWords(scope, names = {}) {
    let out = 'the whole cruise';
    if (scope?.fileId) out = names.file?.(scope.fileId) ?? `file ${scope.fileId}`;
    else if (scope?.diveIds?.length) out = scope.diveIds.map((d) => names.dive?.(d) ?? `dive ${d}`).join(', ');
    if (scope?.from || scope?.to) out += `, ${scope.from ?? 'the start'} to ${scope.to ?? 'the end'}`;
    return out;
}

/** Whether a reading falls under a step when processing a given dive. */
function inScope(scope, reading, diveId) {
    if (scope?.fileId && reading.raw_file_id !== scope.fileId) return false;
    if (scope?.diveIds?.length && !scope.diveIds.includes(diveId)) return false;
    const t = reading.stamped_at.getTime();
    if (scope?.from && t < Date.parse(scope.from)) return false;
    if (scope?.to && t > Date.parse(scope.to)) return false;
    return true;
}

/** Heading b - a the short way round, in (-180, 180]. */
const turn = (a, b) => { const d = ((b - a) % 360 + 540) % 360 - 180; return d === -180 ? 180 : d; };

/** The value a rule looks at: one column, or the position (x and y together). */
const valueOf = (r, column) => (column === 'position' ? (r.x === null || r.x === undefined || r.y === null || r.y === undefined ? null : [r.x, r.y]) : (r[column] ?? null));
/** How far apart two values are: metres for the position, the short way round for heading. */
const apart = (column, a, b) => (column === 'position' ? Math.hypot(b[0] - a[0], b[1] - a[1]) : column === 'heading' ? Math.abs(turn(a, b)) : Math.abs(b - a));
const same = (column, a, b) => (column === 'position' ? a[0] === b[0] && a[1] === b[1] : a === b);

/** Columns a reading kind carries that a rule may name. */
const COLUMNS = {
    position: ['position', 'x', 'y', 'depth_m', 'heading', 'ship_x', 'ship_y', 'ship_heading', 'ship_satellites', 'ship_gps_mode'],
    sensors: ['depth_m', 'heading', 'pitch', 'roll', 'camera_tilt', 'forward_range_m', 'altitude_m', 'temperature',
        'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation'],
};
const OPS = ['>', '>=', '<', '<=', '=', '!=', 'outside', 'between', 'is_null', 'not_null', 'jump_over', 'unchanged_for', 'changes_by'];
/** Tests that compare a reading with the ones either side, so need the readings in time order. */
const NEIGHBOUR_OPS = ['jump_over', 'unchanged_for', 'changes_by'];
/** Readings in a row that agree with each other restart a `jump_over` rule, as the outlier step does. */
const REANCHOR = 5;

/**
 * Which of the readings (in time order) one condition catches.
 *
 * - comparisons and `outside` [low, high] look at the reading alone;
 * - `jump_over` v: it moved more than v per second (metres for the position, degrees the short way
 *   round for heading) from the last reading the rule did not catch, so the reading back after a
 *   spike is not caught as well. A lasting change is not a jump: caught readings that agree with
 *   each other are let off when they lead smoothly back within the limit, or once REANCHOR of
 *   them in a row agree, which starts the rule again from them;
 * - `unchanged_for` n: it repeats the reading before it, in a run lasting n seconds or more; the
 *   first reading of the run is not caught;
 * - `changes_by` v: it differs from the reading just before it by more than v (heading the short way);
 * - `between` [low, high] and `outside` [low, high]; `is_null` and `not_null` (no value / a value).
 * Text columns (a line, a dive) compare as text for = and !=.
 */
function catches(rows, { column, op, value }) {
    const hit = new Array(rows.length).fill(false);
    const v = rows.map((r) => valueOf(r, column));
    const at = rows.map((r) => r.stamped_at.getTime() / 1000);
    if (op === 'jump_over') {
        let good = -1;
        let run = [];
        for (let i = 0; i < rows.length; i++) {
            if (v[i] === null) continue;
            if (good < 0) { good = i; continue; }
            if (apart(column, v[good], v[i]) <= value * Math.max(1, at[i] - at[good])) {
                // Back within the limit. Readings that led here smoothly were a real change, not a spike.
                const last = run[run.length - 1];
                if (last !== undefined && apart(column, v[last], v[i]) <= value * Math.max(1, at[i] - at[last])) for (const k of run) hit[k] = false;
                good = i; run = []; continue;
            }
            hit[i] = true;
            const last = run[run.length - 1];
            if (last !== undefined && apart(column, v[last], v[i]) <= value * Math.max(1, at[i] - at[last])) run.push(i); else run = [i];
            if (run.length >= REANCHOR) { for (const k of run) hit[k] = false; good = i; run = []; }
        }
    } else if (op === 'unchanged_for') {
        let start = 0;
        const close = (end) => { if (end > start && at[end] - at[start] >= value) for (let k = start + 1; k <= end; k++) hit[k] = true; };
        for (let i = 1; i <= rows.length; i++) {
            if (i < rows.length && v[i] !== null && v[i - 1] !== null && same(column, v[i - 1], v[i])) continue;
            close(i - 1);
            start = i;
        }
    } else if (op === 'changes_by') {
        for (let i = 1; i < rows.length; i++) if (v[i] !== null && v[i - 1] !== null && apart(column, v[i - 1], v[i]) > value) hit[i] = true;
    } else {
        for (let i = 0; i < rows.length; i++) {
            const x = v[i];
            if (op === 'is_null') { hit[i] = x === null; continue; }
            if (op === 'not_null') { hit[i] = x !== null; continue; }
            if (x === null || column === 'position') continue;
            const text = typeof x === 'string' || typeof value === 'string';
            hit[i] = op === '=' ? (text ? String(x) === String(value) : x === value) : op === '!=' ? (text ? String(x) !== String(value) : x !== value)
                : op === '>' ? x > value : op === '>=' ? x >= value : op === '<' ? x < value : op === '<=' ? x <= value
                    : op === 'outside' ? x < value[0] || x > value[1] : op === 'between' ? x >= value[0] && x <= value[1] : false;
        }
    }
    return hit;
}

const OP_WORDS = { '>': 'over', '>=': 'at least', '<': 'under', '<=': 'at most', '=': 'equal to', '!=': 'not' };
const conditionWords = ({ column, op, value }) => {
    const c = column.replace(/^sensor:/, '').replace(/_m$/, '').replace(/_/g, ' ');
    if (op === 'outside') return `${c} outside ${value[0]} to ${value[1]}`;
    if (op === 'between') return `${c} between ${value[0]} and ${value[1]}`;
    if (op === 'is_null') return `${c} empty`;
    if (op === 'not_null') return `${c} not empty`;
    if (op === 'changes_by') return `${c} changing by more than ${value}`;
    if (op === 'jump_over') return `${c} jumping more than ${value}${column === 'position' ? ' m' : ''} a second`;
    if (op === 'unchanged_for') return `${c} unchanged for ${value} s or more`;
    return `${c} ${OP_WORDS[op]} ${value}`;
};
/** One of a Bridge cruise's own sensors, which MARP has no column for: `sensor:<key>` on a sensor reading. */
const isOther = (readings, column) => readings === 'sensors' && isSensorColumn(column);

/**
 * What is wrong with a list of conditions, or null. `columns` defaults to the kind's readings;
 * the query designer passes its own table's fields.
 */
function conditionsProblem(readings, when, columns = COLUMNS[readings]) {
    for (const c of when) {
        if (!columns.includes(c?.column) && !isOther(readings, c?.column)) return `"${c?.column}" is not a ${readings} reading MARP keeps.`;
        if (!OPS.includes(c.op)) return `"${c.op}" is not a test MARP knows.`;
        const range = c.op === 'outside' || c.op === 'between';
        const valueless = c.op === 'is_null' || c.op === 'not_null';
        const textOk = (c.op === '=' || c.op === '!=') && typeof c.value === 'string' && c.value !== '';
        if (!valueless && (range ? !(Array.isArray(c.value) && c.value.length === 2 && c.value.every(Number.isFinite) && c.value[0] < c.value[1]) : !(Number.isFinite(c.value) || textOk))) {
            return range ? 'Give the range as two numbers, low then high.' : `Give a number for "${conditionWords({ ...c, value: '…' })}".`;
        }
        if (NEIGHBOUR_OPS.includes(c.op) && c.value <= 0) return 'The limit has to be more than 0.';
        if (c.column === 'position' && !NEIGHBOUR_OPS.includes(c.op)) return 'The position can be tested for jumping, changing or staying unchanged; test x or y for anything else.';
    }
    return null;
}

/**
 * A step's conditions as groups: every condition in a group must hold, and a reading is caught
 * when any group holds -- the criteria row and the "or" rows of a query, as Access reads them.
 * A step from before groups has one, `when`.
 */
const groupsOf = (d) => (Array.isArray(d?.whenAny) ? d.whenAny.filter((g) => Array.isArray(g) && g.length) : d?.when?.length ? [d.when] : []);
function groupsProblem(readings, d, { required = true } = {}) {
    const groups = groupsOf(d);
    if (required && !groups.length) return 'Give the rule: which column, and what makes a reading bad.';
    for (const g of groups) { const bad = conditionsProblem(readings, g); if (bad) return bad; }
    return null;
}
/** Which readings (in time order) the step's groups catch; with no groups, every one. */
function caughtBy(rows, d) {
    const groups = groupsOf(d);
    if (!groups.length) return rows.map(() => true);
    const results = groups.map((g) => g.map((c) => catches(rows, c)));
    return rows.map((_, i) => results.some((g) => g.every((h) => h[i])));
}
const groupWords = (d) => groupsOf(d).map((g) => g.map(conditionWords).join(' and ')).join(', or ');
/** Single columns a formula can read or change (the position is x and y). */
const formulaColumns = (readings) => COLUMNS[readings].filter((c) => c !== 'position');
const otherKind = (readings) => (readings === 'position' ? 'sensors' : 'position');

/** The reading of `others` (in time order) nearest a moment, within a second, or null. */
function nearest(others, t) {
    let lo = 0;
    let hi = others.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (others[mid].stamped_at.getTime() < t) lo = mid + 1; else hi = mid; }
    let best = null;
    for (const i of [lo - 1, lo]) {
        const r = others[i];
        if (!r) continue;
        const d = Math.abs(r.stamped_at.getTime() - t);
        if (d <= 1000 && (best === null || d < Math.abs(best.stamped_at.getTime() - t))) best = r;
    }
    return best;
}

/** The columns a mark_bad step clears: the ones it names, or the ones its rule looks at. */
const markedColumns = (d) => [...new Set((d.mark?.length ? d.mark : groupsOf(d).flat().map((c) => c.column)).flatMap((c) => (c === 'position' ? ['x', 'y'] : [c])))];

/**
 * The kinds of step. Each checks its definition, and `run` changes copies of the readings in scope,
 * in time order, returning the indices of the readings it caught.
 */
const KINDS = {
    time_offset: {
        words: (d) => `clock shifted ${d.seconds > 0 ? '+' : ''}${d.seconds} s`,
        problem: (d) => (!Number.isFinite(d?.seconds) || d.seconds === 0 ? 'Give the clock shift in seconds, for example -3600 for an hour behind.' : null),
        run: (rows, d) => rows.map((r, i) => { r.stamped_at = new Date(r.stamped_at.getTime() + d.seconds * 1000); return i; }),
        columns: () => ['stamped_at'],
        readings: () => null,
    },
    mark_bad: {
        words: (d) => `${d.readings === 'position' ? 'tracking fixes' : 'sensor readings'} where ${groupWords(d)}: `
            + `${markedColumns(d).join(', ')} marked bad and ${d.fill === 'hold' ? 'held at the last good value' : 'filled by interpolation'}`,
        problem: (d) => {
            if (!['position', 'sensors'].includes(d?.readings)) return 'Say which readings: position (SM or Hypack fixes) or sensors (OSD).';
            const bad = groupsProblem(d.readings, d);
            if (bad) return bad;
            for (const m of d.mark || []) if (!COLUMNS[d.readings].includes(m) && !isOther(d.readings, m)) return `"${m}" is not a ${d.readings} reading MARP keeps.`;
            if (d.fill && !['interpolate', 'hold'].includes(d.fill)) return 'Fill by interpolation or by holding the last good value.';
            return null;
        },
        run: (rows, d) => {
            const caught = caughtBy(rows, d);
            const cols = markedColumns(d);
            const lastGood = {};
            const out = [];
            rows.forEach((r, i) => {
                if (!caught[i]) { for (const c of cols) if (r[c] !== null && r[c] !== undefined) lastGood[c] = r[c]; return; }
                for (const c of cols) r[c] = d.fill === 'hold' ? (lastGood[c] ?? null) : null;
                out.push(i);
            });
            return out;
        },
        columns: (d) => markedColumns(d),
        readings: (d) => d.readings,
    },
    formula: {
        words: (d) => `${d.readings === 'position' ? 'tracking fixes' : 'sensor readings'}: ${d.column} = ${d.formula}`
            + (groupsOf(d).length ? ` where ${groupWords(d)}` : '')
            + (d.column === 'heading' && !/wrap360/.test(d.formula) ? ' (wrapped to 0-360)' : ''),
        problem: (d) => {
            if (!['position', 'sensors'].includes(d?.readings)) return 'Say which readings: position (SM or Hypack fixes) or sensors (OSD).';
            if (!formulaColumns(d.readings).includes(d.column)) return `"${d.column}" is not a ${d.readings} reading a formula can change.`;
            const bad = formula.formulaProblem(d.formula, formulaColumns(d.readings), formulaColumns(otherKind(d.readings)), otherKind(d.readings));
            if (bad) return bad;
            return groupsProblem(d.readings, d, { required: false });
        },
        run: (rows, d, ctx) => {
            const tree = formula.parse(d.formula);
            const caught = caughtBy(rows, d);
            const others = ctx.others(otherKind(d.readings));
            const prefix = otherKind(d.readings);
            // Worked out from the readings as they were before this step, so one change cannot feed the next.
            const values = rows.map((r, i) => {
                if (!caught[i]) return undefined;
                const look = (name) => {
                    const [a, b] = name.split('.');
                    if (b === undefined) return r[a];
                    if (a === 'prev') return rows[i - 1]?.[b] ?? null;
                    if (a === 'next') return rows[i + 1]?.[b] ?? null;
                    if (a === prefix) return nearest(others, r.stamped_at.getTime())?.[b] ?? null;
                    return null;
                };
                let v = formula.evaluate(tree, look);
                if (v !== null && d.column === 'heading') v = ((v % 360) + 360) % 360;
                return v;
            });
            const out = [];
            values.forEach((v, i) => { if (v !== undefined) { rows[i][d.column] = v; out.push(i); } });
            return out;
        },
        columns: (d) => [d.column],
        readings: (d) => d.readings,
    },
    // Rows taken out altogether: the start or end of a dive cropped, or readings nobody should use.
    // Processing then fills over them as over any missing reading.
    delete: {
        words: (d) => `${d.readings === 'position' ? 'tracking fixes' : 'sensor readings'} deleted${groupsOf(d).length ? ` where ${groupWords(d)}` : ''}`,
        problem: (d) => {
            if (!['position', 'sensors'].includes(d?.readings)) return 'Say which readings: position (SM or Hypack fixes) or sensors (OSD).';
            return groupsProblem(d.readings, d, { required: false });
        },
        run: (rows, d) => {
            const caught = caughtBy(rows, d);
            const out = [];
            rows.forEach((r, i) => { if (caught[i]) { r._gone = true; out.push(i); } });
            return out;
        },
        columns: () => ['(row)'],
        readings: (d) => d.readings,
    },
};

/** What is wrong with a step's kind and definition, or null. */
function stepProblem(kind, definition) {
    const k = KINDS[kind];
    if (!k) return `"${kind}" is not a kind of fix MARP knows.`;
    return k.problem(definition);
}

/**
 * The steps applied in order to copies of the readings.
 *
 * @param {object[]} readings - Stored readings: stamped_at (Date), raw_file_id, and the values.
 * @param {object[]} steps - In force, in order: {id, kind, scope, definition}.
 * @param {number} diveId - The dive being processed.
 * @param {object} [options]
 * @param {number} [options.through] - Stop after the step with this id (used by `changesOf`).
 * @returns {{readings: object[], report: Array<{stepId, kind, caught, from, to}>}} `from`/`to`: the
 *   first and last caught reading's time after the step, ISO strings, or null when none was caught.
 */
function applySteps(readings, steps, diveId, { through = null } = {}) {
    let rows = readings.map((r) => ({ ...r }));
    const report = [];
    for (const step of steps) {
        const k = KINDS[step.kind];
        const kind = k.readings(step.definition);
        // The readings this step looks at, in time order, as copies it may change.
        const idx = rows.map((r, i) => i)
            .filter((i) => (!kind || rows[i].reading_kind === kind) && inScope(step.scope, rows[i], diveId))
            .sort((a, b) => (rows[a].stamped_at - rows[b].stamped_at) || ((rows[a].line_number ?? 0) - (rows[b].line_number ?? 0)));
        const mine = idx.map((i) => ({ ...rows[i] }));
        // The other kind of reading, in time order, as the steps before this one left it.
        const snapshot = rows;
        const others = (kindWanted) => snapshot.filter((r) => r.reading_kind === kindWanted)
            .sort((a, b) => a.stamped_at - b.stamped_at);
        const caughtAt = k.run(mine, step.definition, { others });
        rows = rows.slice();
        idx.forEach((i, n) => { rows[i] = mine[n]; });
        let from = null;
        let to = null;
        for (const n of caughtAt) {
            const t = mine[n].stamped_at.getTime();
            if (from === null || t < from) from = t;
            if (to === null || t > to) to = t;
        }
        report.push({ stepId: step.id, kind: step.kind, caught: caughtAt.length, from: from === null ? null : new Date(from).toISOString(), to: to === null ? null : new Date(to).toISOString() });
        if (step.kind === 'delete') rows = rows.filter((r) => !r._gone);
        if (through !== null && step.id === through) break;
    }
    return { readings: rows, report };
}

/**
 * Steps that caught a different number of readings than on the previous run, in words.
 *
 * @param {Array<{stepId, caught}>} now - This run's report.
 * @param {Array<{stepId, caught}>} before - The previous run's (an older run may have no counts).
 * @param {(id: number) => string} [nameOf] - A step's name for the sentence.
 * @returns {string[]}
 */
function countWarnings(now, before, nameOf = (id) => `fix step ${id}`) {
    const was = new Map((before || []).filter((b) => Number.isFinite(b.caught)).map((b) => [b.stepId, b.caught]));
    return now.filter((n) => was.has(n.stepId) && was.get(n.stepId) !== n.caught)
        .map((n) => `${nameOf(n.stepId)} caught ${n.caught} readings, not ${was.get(n.stepId)} as on the previous run.`);
}

/**
 * The readings one step changed, worked out again: the readings after the steps before it, against
 * the readings after it.
 *
 * @param {object[]} readings - The dive's stored readings, as `applySteps` takes them.
 * @param {object[]} steps - In force, in order.
 * @param {number} diveId
 * @param {number} stepId
 * @returns {Array<{fileId, line, kind, column, before, after}>} A stored reading is its file and line.
 */
function changesOf(readings, steps, diveId, stepId) {
    const i = steps.findIndex((s) => s.id === stepId);
    if (i < 0) return [];
    const before = applySteps(readings, steps.slice(0, i), diveId).readings;
    const after = applySteps(before, [steps[i]], diveId).readings;
    const out = [];
    if (steps[i].kind === 'delete') {
        const kept = new Set(after.map((r) => `${r.raw_file_id}:${r.line_number}`));
        for (const r of before) if (!kept.has(`${r.raw_file_id}:${r.line_number}`)) out.push({ fileId: r.raw_file_id ?? null, line: r.line_number ?? null, kind: r.reading_kind ?? null, column: '(row)', before: 'kept', after: 'deleted' });
        return out;
    }
    for (let k = 0; k < before.length; k++) {
        for (const col of KINDS[steps[i].kind].columns(steps[i].definition)) {
            const a = before[k][col];
            const b = after[k][col];
            const unchanged = a instanceof Date ? a.getTime() === b.getTime() : a === b;
            if (!unchanged) out.push({ fileId: before[k].raw_file_id ?? null, line: before[k].line_number ?? null, kind: before[k].reading_kind ?? null, column: col, before: a, after: b });
        }
    }
    return out;
}

module.exports = { KINDS, COLUMNS, OPS, NEIGHBOUR_OPS, scopeWords, inScope, catches, caughtBy, groupsOf, conditionsProblem, conditionWords, stepProblem, applySteps, countWarnings, changesOf };
