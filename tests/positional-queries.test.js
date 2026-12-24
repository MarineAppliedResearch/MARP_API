'use strict';
/**
 * The query designer's engine (#405, R8a, 2026-12-22): criteria typed as in Access, "or" rows,
 * totals and sorting, and the fix kinds the designer adds. Made-up rows; no database.
 */
const { parseCriteria, groupsFrom, matchRows, answer } = require('../service/positional-queries');
const fixes = require('../service/positional-fixes');

const T0 = Date.UTC(2025, 9, 7, 17, 0, 0);
const reading = (i, heading, extra = {}) => ({ raw_file_id: 1, line_number: i + 1, reading_kind: 'sensors', stamped_at: new Date(T0 + i * 1000), heading, depth_m: 50 + i, dive: '1', line: i < 5 ? '940' : '950', file: 'a.txt', ...extra });

describe('criteria, as Access takes them', () => {
    test.each([
        ['> 5', { op: '>', value: 5 }], ['<= 2.5', { op: '<=', value: 2.5 }], ['<> 0', { op: '!=', value: 0 }], ['940', { op: '=', value: 940 }],
        ['between 10 and 1', { op: 'between', value: [1, 10] }], ['not between 0 and 360', { op: 'outside', value: [0, 360] }],
        ['is null', { op: 'is_null', value: null }], ['Is Not Null', { op: 'not_null', value: null }],
        ['unchanged for 10', { op: 'unchanged_for', value: 10 }], ['jumps over 3', { op: 'jump_over', value: 3 }], ['changes by more than 30', { op: 'changes_by', value: 30 }],
        ['= 790B', { op: '=', value: '790B' }], ['', null],
    ])('%j', (text, want) => { expect(parseCriteria(text)).toEqual(want); });

    test('something it does not know says how to write it; a bare word is text, as in Access', () => {
        expect(parseCriteria('~ 5').problem).toMatch(/not a test MARP knows/);
        expect(parseCriteria('> abc').problem).toMatch(/needs a number/);
        expect(parseCriteria('Stop')).toEqual({ op: '=', value: 'Stop' });
    });

    test('a word against a number field is refused, not quietly matched to nothing', () => {
        expect(groupsFrom({ table: 'sensors', fields: [{ column: 'heading', criteria: 'banana' }] }).problem).toMatch(/needs a number/);
    });

    test('a test on the rows either side is refused on a table with no order in time', () => {
        expect(groupsFrom({ table: 'lines', fields: [{ column: 'seconds', criteria: 'unchanged for 10' }] }).problem).toMatch(/either side/);
    });
});

describe('which rows', () => {
    const rows = [reading(0, 100), reading(1, 100), reading(2, 100), reading(3, 100), reading(4, 120), reading(5, 400), reading(6, 130)];

    test('every criteria in a row must hold; an "or" row is another way to match', () => {
        const query = { table: 'sensors', fields: [{ column: 'heading', criteria: 'unchanged for 3', or: ['not between 0 and 360'] }, { column: 'depth_m', criteria: '>= 52' }] };
        const { groups, problem } = groupsFrom(query);
        expect(problem).toBeNull();
        // unchanged for 3 s from 17:00:00 catches 01-03; with depth >= 52 only 02-03; or the heading out of range (row 5).
        expect(matchRows([rows], groups).map((r) => r.line_number)).toEqual([3, 4, 6]);
    });

    test('no criteria: every row', () => {
        expect(matchRows([rows], groupsFrom({ table: 'sensors', fields: [{ column: 'heading' }] }).groups)).toHaveLength(7);
    });
});

describe('the answer', () => {
    const rows = [reading(0, 100), reading(1, 110), reading(2, 120), reading(5, 300), reading(6, 310)];

    test('a totals query: one row per group, Count and Avg as Access names them, sorted', () => {
        const query = { table: 'sensors', fields: [{ column: 'line', total: 'group', sort: 'desc' }, { column: 'heading', total: 'count' }, { column: 'depth_m', total: 'avg' }] };
        const r = answer(rows, query);
        expect(r.columns.map((c) => c.name)).toEqual(['Line', 'Count of Heading', 'Avg of Depth']);
        expect(r.rows).toEqual([{ line: '950', count_heading: 2, avg_depth_m: 55.5 }, { line: '940', count_heading: 3, avg_depth_m: 51 }]);
    });

    test('plain rows carry where they came from: the file and its line', () => {
        const r = answer(rows, { table: 'sensors', fields: [{ column: 'heading', show: true, sort: 'desc' }, { column: 'depth_m', show: false }] });
        expect(r.columns.map((c) => c.key)).toEqual(['file', 'line_number', 'time', 'heading']);
        expect(r.rows[0]).toMatchObject({ file: 'a.txt', line_number: 7, heading: 310 });
    });

    test('text cannot be added up', () => {
        expect(groupsFrom({ table: 'lines', fields: [{ column: 'line', total: 'sum' }] }).problem).toMatch(/text/);
    });
});

describe('fixes the designer adds', () => {
    const rows = () => [reading(0, 100), reading(1, 100), reading(2, 100), reading(3, 410), reading(4, 120)];

    test('mark bad with an "or" group: either way of matching marks the reading', () => {
        const step = { id: 1, kind: 'mark_bad', scope: {}, definition: { readings: 'sensors', whenAny: [[{ column: 'heading', op: 'unchanged_for', value: 2 }], [{ column: 'heading', op: 'outside', value: [0, 360] }]], fill: 'interpolate' } };
        expect(fixes.stepProblem(step.kind, step.definition)).toBeNull();
        const { readings, report } = fixes.applySteps(rows(), [step], 1);
        expect(readings.map((r) => r.heading)).toEqual([100, null, null, null, 120]);
        expect(report[0].caught).toBe(3);
    });

    test('delete takes the rows out, and says which in what it changed', () => {
        const step = { id: 2, kind: 'delete', scope: { to: new Date(T0 + 1500).toISOString() }, definition: { readings: 'sensors', whenAny: [] } };
        expect(fixes.stepProblem('delete', step.definition)).toBeNull();
        expect(fixes.applySteps(rows(), [step], 1).readings.map((r) => r.line_number)).toEqual([3, 4, 5]);
        expect(fixes.changesOf(rows(), [step], 1, 2).map((c) => [c.line, c.after])).toEqual([[1, 'deleted'], [2, 'deleted']]);
    });

    test('changes by more than: a reading that differs from the one before (heading the short way round)', () => {
        const turn = [reading(0, 350), reading(1, 10), reading(2, 15), reading(3, 120), reading(4, 125)];
        expect(fixes.catches(turn, { column: 'heading', op: 'changes_by', value: 50 })).toEqual([false, false, false, true, false]);
    });
});
