/**
 * Fix steps applied to a dive's readings (#405, R8).
 *
 * Steps run in order on copies of the readings, each says what it caught, a changed count is named,
 * and one step's changes can be worked out again exactly. Made-up readings only (R18).
 */

'use strict';

const { applySteps, countWarnings, changesOf, stepProblem, scopeWords, catches } = require('../service/positional-fixes');

const T = Date.UTC(2025, 9, 15, 16, 0, 0);
const reading = (id, fileId, sec, extra = {}) => ({ id, raw_file_id: fileId, line_number: id, stamped_at: new Date(T + sec * 1000), ...extra });
const readings = [reading(1, 10, 0), reading(2, 10, 1), reading(3, 20, 0), reading(4, 20, 1)];
const shift = (id, seconds, scope = {}) => ({ id, kind: 'time_offset', scope, definition: { seconds } });

describe('applying fix steps in order', () => {
    test('a clock shift for one file moves only that file\'s readings, and says how many it caught', () => {
        const { readings: out, report } = applySteps(readings, [shift(7, -3600, { fileId: 20 })], 1);
        expect(out.map((r) => (r.stamped_at.getTime() - T) / 1000)).toEqual([0, 1, -3600, -3599]);
        expect(report).toEqual([{ stepId: 7, kind: 'time_offset', caught: 2, from: new Date(T - 3600000).toISOString(), to: new Date(T - 3599000).toISOString() }]);
    });
    test('the stored readings are never changed: steps work on copies', () => {
        applySteps(readings, [shift(7, 5)], 1);
        expect(readings[0].stamped_at.getTime()).toBe(T);
    });
    test('a step for some dives applies only while processing one of them', () => {
        expect(applySteps(readings, [shift(7, 2, { diveIds: [3] })], 3).report[0].caught).toBe(4);
        expect(applySteps(readings, [shift(7, 2, { diveIds: [3] })], 4).report[0].caught).toBe(0);
    });
    test('the whole cruise: every reading; steps add up in order', () => {
        const { readings: out, report } = applySteps(readings, [shift(7, 2), shift(8, 3, { fileId: 10 })], 1);
        expect((out[0].stamped_at.getTime() - T) / 1000).toBe(5);
        expect((out[2].stamped_at.getTime() - T) / 1000).toBe(2);
        expect(report.map((r) => r.caught)).toEqual([4, 2]);
    });
    test('a step that catches nothing still reports, with no times', () => {
        expect(applySteps(readings, [shift(7, 2, { fileId: 99 })], 1).report[0]).toMatchObject({ caught: 0, from: null, to: null });
    });
});

describe('a step that catches a different number of readings than last time is named', () => {
    test('same counts, or a step new on this run: nothing to say', () => {
        expect(countWarnings([{ stepId: 7, caught: 4 }], [{ stepId: 7, caught: 4 }])).toEqual([]);
        expect(countWarnings([{ stepId: 8, caught: 4 }], [{ stepId: 7, caught: 4 }])).toEqual([]);
        expect(countWarnings([{ stepId: 7, caught: 4 }], [{ stepId: 7 }])).toEqual([]); // an older run kept no count
    });
    test('a changed count is said in words', () => {
        expect(countWarnings([{ stepId: 7, caught: 5 }], [{ stepId: 7, caught: 4 }], () => 'Fix step 1 (clock shifted -3600 s, file 20)'))
            .toEqual(['Fix step 1 (clock shifted -3600 s, file 20) caught 5 readings, not 4 as on the previous run.']);
    });
});

describe("one step's changes, worked out again when asked", () => {
    const steps = [shift(7, 10), shift(8, -3600, { fileId: 20 })];
    test('each reading the step changed, with its value before and after that step', () => {
        const ch = changesOf(readings, steps, 1, 8);
        expect(ch).toHaveLength(2);
        expect(ch[0]).toMatchObject({ fileId: 20, line: 3, column: 'stamped_at' });
        expect(ch[0].before.getTime()).toBe(T + 10000); // after step 7, before step 8
        expect(ch[0].after.getTime()).toBe(T + 10000 - 3600000);
    });
    test('the same readings and steps give the same answer every time', () => {
        expect(changesOf(readings, steps, 1, 8)).toEqual(changesOf(readings, steps, 1, 8));
    });
    test('a step not in force changes nothing', () => {
        expect(changesOf(readings, steps, 1, 99)).toEqual([]);
    });
});

describe('what a step says', () => {
    test('a clock shift needs a number of seconds that is not zero; an unknown kind is refused', () => {
        expect(stepProblem('time_offset', { seconds: -3600 })).toBeNull();
        expect(stepProblem('time_offset', { seconds: 0 })).toMatch(/clock shift/);
        expect(stepProblem('nonsense', {})).toMatch(/not a kind/);
    });
    test('what it applies to, in words', () => {
        expect(scopeWords({})).toBe('the whole cruise');
        expect(scopeWords({ fileId: 20 }, { file: () => 'Dive11.out' })).toBe('Dive11.out');
        expect(scopeWords({ diveIds: [3, 4] })).toBe('dive 3, dive 4');
    });
});

describe('marking readings bad by a rule, and filling them (R8)', () => {
    const osd = (sec, heading, extra = {}) => ({ raw_file_id: 30, line_number: sec + 1, reading_kind: 'sensors', stamped_at: new Date(T + sec * 1000), heading, depth_m: 50, ...extra });
    const sm = (sec, x, y) => ({ raw_file_id: 31, line_number: sec + 1, reading_kind: 'position', stamped_at: new Date(T + sec * 1000), x, y });
    const mark = (id, definition, scope = {}) => ({ id, kind: 'mark_bad', scope, definition });

    test('a heading outside 0-360 is cleared, so processing fills it; nothing else is touched', () => {
        const rs = [osd(0, 10), osd(1, 60000), osd(2, 12), sm(1, 5, 5)];
        const { readings: out, report } = applySteps(rs, [mark(9, { readings: 'sensors', when: [{ column: 'heading', op: 'outside', value: [0, 360] }] })], 1);
        expect(out.map((r) => r.heading)).toEqual([10, null, 12, undefined]);
        expect(out[1].depth_m).toBe(50);
        expect(report[0]).toMatchObject({ caught: 1, from: new Date(T + 1000).toISOString() });
    });
    test('or held at the last good value', () => {
        const rs = [osd(0, 10), osd(1, 60000), osd(2, 70000), osd(3, 12)];
        const { readings: out } = applySteps(rs, [mark(9, { readings: 'sensors', when: [{ column: 'heading', op: '>', value: 360 }], fill: 'hold' })], 1);
        expect(out.map((r) => r.heading)).toEqual([10, 10, 10, 12]);
    });
    test('a stuck compass: the repeats in a run of 4 s or more are caught, the first reading of the run is not', () => {
        const rows = [osd(0, 90), osd(1, 91), osd(2, 91), osd(3, 91), osd(4, 91), osd(5, 91), osd(6, 95), osd(7, 95)];
        expect(catches(rows, { column: 'heading', op: 'unchanged_for', value: 4 })).toEqual([false, false, true, true, true, true, false, false]);
    });
    test('a position that does not move for 3 s, though the ROV is always moving', () => {
        const rows = [sm(0, 0, 0), sm(1, 1, 0), sm(2, 1, 0), sm(3, 1, 0), sm(4, 1, 0), sm(5, 2, 0)];
        expect(catches(rows, { column: 'position', op: 'unchanged_for', value: 3 })).toEqual([false, false, true, true, true, false]);
    });
    test('a GPS spike: the jump is caught, the reading back on track is not', () => {
        const rows = [sm(0, 0, 0), sm(1, 1, 0), sm(2, 80, 0), sm(3, 3, 0), sm(4, 4, 0)];
        expect(catches(rows, { column: 'position', op: 'jump_over', value: 5 })).toEqual([false, false, true, false, false]);
    });
    test('a heading jump is measured the short way round across north', () => {
        const rows = [osd(0, 358), osd(1, 2), osd(2, 180), osd(3, 4)];
        expect(catches(rows, { column: 'heading', op: 'jump_over', value: 30 })).toEqual([false, false, true, false]);
    });
    test('a change that lasts is not a jump: five readings that agree start again from them', () => {
        const rows = [osd(0, 10), osd(1, 100), osd(2, 101), osd(3, 102), osd(4, 103), osd(5, 104), osd(6, 105)];
        expect(catches(rows, { column: 'heading', op: 'jump_over', value: 20 })).toEqual([false, false, false, false, false, false, false]);
    });
    test('every condition must hold; a time range narrows the scope', () => {
        const rs = [osd(0, 400, { depth_m: 5 }), osd(1, 400, { depth_m: 50 }), osd(2, 400, { depth_m: 50 })];
        const def = { readings: 'sensors', when: [{ column: 'heading', op: '>', value: 360 }, { column: 'depth_m', op: '>', value: 10 }] };
        expect(applySteps(rs, [mark(9, def)], 1).report[0].caught).toBe(2);
        const narrowed = { from: new Date(T + 2000).toISOString() };
        expect(applySteps(rs, [mark(9, def, narrowed)], 1).report[0].caught).toBe(1);
    });
    test('marking the position clears x and y, and changesOf lists both', () => {
        const rs = [sm(0, 0, 0), sm(1, 1, 0), sm(2, 80, 0), sm(3, 3, 0)];
        const steps = [mark(9, { readings: 'position', when: [{ column: 'position', op: 'jump_over', value: 5 }] })];
        const ch = changesOf(rs, steps, 1, 9);
        expect(ch.map((c) => [c.line, c.column, c.before, c.after])).toEqual([[3, 'x', 80, null], [3, 'y', 0, null]]);
    });
    test('a rule that cannot work is refused in words', () => {
        expect(stepProblem('mark_bad', { readings: 'sensors', when: [{ column: 'heading', op: 'outside', value: [0, 360] }] })).toBeNull();
        expect(stepProblem('mark_bad', { readings: 'osd', when: [] })).toMatch(/which readings/);
        expect(stepProblem('mark_bad', { readings: 'sensors', when: [{ column: 'colour', op: '>', value: 1 }] })).toMatch(/not a sensors reading/);
        expect(stepProblem('mark_bad', { readings: 'sensors', when: [{ column: 'heading', op: 'outside', value: [360, 0] }] })).toMatch(/low then high/);
        expect(stepProblem('mark_bad', { readings: 'position', when: [{ column: 'position', op: '>', value: 3 }] })).toMatch(/jumping, changing or staying unchanged/);
    });
});
