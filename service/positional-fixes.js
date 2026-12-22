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
 * Only clock shifts (`time_offset`) exist so far; the other kinds of R8 add a case to `KINDS`.
 *
 * Pure functions only; reading and storing the steps is positional.service.js.
 *
 * @fileoverview Applying positional fix steps.
 * @module service/positional-fixes
 */

'use strict';

/** What a step applies to, in words, for the dashboard and the warnings. */
function scopeWords(scope, names = {}) {
    if (scope?.fileId) return names.file?.(scope.fileId) ?? `file ${scope.fileId}`;
    if (scope?.diveIds?.length) return scope.diveIds.map((d) => names.dive?.(d) ?? `dive ${d}`).join(', ');
    return 'the whole cruise';
}

/** Whether a reading falls under a step when processing a given dive. */
function inScope(scope, reading, diveId) {
    if (scope?.fileId) return reading.raw_file_id === scope.fileId;
    if (scope?.diveIds?.length) return scope.diveIds.includes(diveId);
    return true;
}

/**
 * The kinds of step: each checks its definition and changes one reading (a copy), returning
 * whether it changed anything.
 */
const KINDS = {
    time_offset: {
        words: (d) => `clock shifted ${d.seconds > 0 ? '+' : ''}${d.seconds} s`,
        problem: (d) => (!Number.isFinite(d?.seconds) || d.seconds === 0 ? 'Give the clock shift in seconds, for example -3600 for an hour behind.' : null),
        apply: (r, d) => { r.stamped_at = new Date(r.stamped_at.getTime() + d.seconds * 1000); return true; },
        columns: ['stamped_at'],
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
        let caught = 0;
        let from = null;
        let to = null;
        rows = rows.map((r) => {
            if (!inScope(step.scope, r, diveId)) return r;
            const c = { ...r };
            if (!k.apply(c, step.definition)) return r;
            caught += 1;
            const t = c.stamped_at.getTime();
            if (from === null || t < from) from = t;
            if (to === null || t > to) to = t;
            return c;
        });
        report.push({ stepId: step.id, kind: step.kind, caught, from: from === null ? null : new Date(from).toISOString(), to: to === null ? null : new Date(to).toISOString() });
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
    for (let k = 0; k < before.length; k++) {
        for (const col of KINDS[steps[i].kind].columns) {
            const a = before[k][col];
            const b = after[k][col];
            const same = a instanceof Date ? a.getTime() === b.getTime() : a === b;
            if (!same) out.push({ fileId: before[k].raw_file_id ?? null, line: before[k].line_number ?? null, kind: before[k].reading_kind ?? null, column: col, before: a, after: b });
        }
    }
    return out;
}

module.exports = { KINDS, scopeWords, inScope, stepProblem, applySteps, countWarnings, changesOf };
