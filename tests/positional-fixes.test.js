/**
 * Fix steps applied to a dive's readings (#405, R8).
 *
 * Steps run in order on copies of the readings, each says what it caught, a changed count is named,
 * and one step's changes can be worked out again exactly. Made-up readings only (R18).
 */

'use strict';

const { applySteps, countWarnings, changesOf, stepProblem, scopeWords } = require('../service/positional-fixes');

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
        expect(stepProblem('formula', {})).toMatch(/not a kind/);
    });
    test('what it applies to, in words', () => {
        expect(scopeWords({})).toBe('the whole cruise');
        expect(scopeWords({ fileId: 20 }, { file: () => 'Dive11.out' })).toBe('Dive11.out');
        expect(scopeWords({ diveIds: [3, 4] })).toBe('dive 3, dive 4');
    });
});
