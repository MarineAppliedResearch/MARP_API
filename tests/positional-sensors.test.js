/**
 * Sensors that describe themselves (MarineAppliedResearch/MARP#39): their values each second, and
 * their checks. Made-up readings.
 */

'use strict';

const { flatten, inForce, perSecond, checkSensors } = require('../service/positional-sensors');
const { secondOf } = require('../service/positional-process');
const queries = require('../service/positional-queries');
const fixes = require('../service/positional-fixes');

const T = Date.UTC(2031, 0, 1, 12);
const S0 = secondOf(new Date(T));
const at = (s, other) => flatten({ stamped_at: new Date(T + s * 1000), reading_kind: 'sensors', other });
const sensor = (key, more = {}) => ({ key, described: true, value_kind: 'number', expected_min: null, expected_max: null, sensor_min: null, sensor_max: null, ...more });
const catalog = (...list) => new Map(list.map((s) => [s.key, s]));
const window = (n) => ({ start: S0, end: S0 + n });

describe('a value at each second', () => {
    test('a number is drawn between the readings either side', () => {
        const out = perSecond([at(0.5, { a: 10 }), at(1.5, { a: 20 })], window(1), catalog(sensor('a')));
        expect(out.get(S0 + 1).a).toBeCloseTo(15);
    });
    test('a compass goes the short way across north', () => {
        const out = perSecond([at(0.5, { c: 350 }), at(1.5, { c: 20 })], window(1), catalog(sensor('c', { value_kind: 'angle' })));
        expect(out.get(S0 + 1).c).toBeCloseTo(5);
    });
    test('a switch and words hold, and are never averaged', () => {
        const out = perSecond([at(0.5, { lights: 1, mode: 'hold' }), at(1.5, { lights: 0, mode: 'run' })], window(2), catalog(sensor('lights', { value_kind: 'switch' }), sensor('mode', { value_kind: 'text' })));
        expect([out.get(S0 + 1), out.get(S0 + 2)]).toEqual([{ lights: 1, mode: 'hold' }, { lights: 0, mode: 'run' }]);
    });
    test('nothing is made up across a gap longer than the sensor allows', () => {
        const readings = [at(0, { slow: 1, fast: 1 }), at(10, { slow: 2, fast: 2 })];
        const out = perSecond(readings, window(10), catalog(sensor('slow', { max_gap_s: 15 }), sensor('fast', { expected_rate_hz: 10, max_gap_s: 0.5 })));
        expect(out.get(S0 + 5)).toEqual({ slow: 1.5 });
        expect(out.get(S0 + 10)).toEqual({ slow: 2, fast: 2 });
    });
});

test('a sensor swapped mid-project is judged by the one that was fitted', () => {
    const list = [sensor('o2', { serial: 'new', effective_from: new Date(T + 86400000) }), sensor('o2', { serial: 'old', effective_from: null })];
    expect(inForce(list, new Date(T)).get('o2').serial).toBe('old');
    expect(inForce(list, new Date(T + 2 * 86400000)).get('o2').serial).toBe('new');
});

describe('checks', () => {
    const run = (s, v, c, more = {}) => checkSensors({ sensors: catalog(s), values: new Map(v ? [[s.key, v]] : []), counts: new Map(c ? [[s.key, c]] : []), seconds: 100, ...more });
    test('outside what is expected, and outside what the sensor can read', () => {
        const s = sensor('m', { name: 'Motor 1', unit: 'N', expected_min: -50, expected_max: 50, sensor_min: -200, sensor_max: 200 });
        expect(run(s, { n: 100, min: -10, max: 90 })[0]).toMatchObject({ status: 'warning', message: 'Motor 1: read -10 to 90 N; -50 to 50 is expected.' });
        expect(run(s, { n: 100, min: -10, max: 900 })[0].message).toMatch(/which the sensor cannot/);
        expect(run(s, { n: 100, min: -10, max: 40 })[0]).toMatchObject({ status: 'ok' });
    });
    test('a range changed in MARP wins over the one the sensor came with', () => {
        const s = sensor('m', { expected_min: 0, expected_max: 50 });
        expect(run(s, { n: 9, min: 0, max: 60 }, null, { limits: { 'sensor:m:Max': 70 } })[0].status).toBe('ok');
    });
    test('too few readings, or silent too long, from how many really arrived', () => {
        const s = sensor('d', { name: 'DVL', expected_rate_hz: 10, max_gap_s: 1 });
        const [f] = run(s, { n: 100, min: 0, max: 1 }, { received: 500, longest_gap_s: 12 });
        expect(f.status).toBe('warning');
        expect(f.message).toBe('DVL: 5 readings a second; 10 expected; silent for up to 12 s; 1 s at most is normal.');
    });
    test('a sonar that goes quiet out of range is a note, not a fault', () => {
        const s = sensor('fr', { expected_rate_hz: 10, blank_means: 'out_of_range' });
        expect(run(s, { n: 70, min: 1, max: 9 }, { received: 700, longest_gap_s: 30 })[0].status).toBe('info');
    });
    test('a described sensor with no readings, and one with no description, are both said', () => {
        expect(run(sensor('x', { name: 'CTD' }), null)[0]).toMatchObject({ status: 'warning', message: 'CTD: no readings on this dive.' });
        expect(run(sensor('mystery', { described: false }), { n: 5, min: 0, max: 1 })[0].message).toMatch(/1 sensor has no description, so it is kept but not checked: mystery/);
    });
});

describe("queries and fixes on a cruise's own sensors", () => {
    const tables = queries.tablesWith([['sensor:m', 'Motor 1 (N)']]);
    test('a query can look for them, by name', () => {
        const query = { table: 'sensors', fields: [{ column: 'sensor:m', show: true, criteria: '> 50' }] };
        const { groups, problem } = queries.groupsFrom(query, tables);
        expect(problem).toBeNull();
        const rows = [at(0, { m: 10 }), at(1, { m: 60 })];
        const out = queries.answer(queries.matchRows([rows], groups), query, { tables });
        expect(out.rows.map((r) => r['sensor:m'])).toEqual([60]);
        expect(out.columns.at(-1).name).toBe('Motor 1 (N)');
        expect(queries.groupsFrom(query).problem).toMatch(/not a field/);
    });
    test('a bad stretch can be marked, and is then filled as any reading is', () => {
        const d = { readings: 'sensors', whenAny: [[{ column: 'sensor:m', op: '>', value: 50 }]] };
        expect(fixes.stepProblem('mark_bad', d)).toBeNull();
        const step = { id: 1, kind: 'mark_bad', scope: {}, definition: d };
        const rows = [at(0, { m: 10 }), at(1, { m: 900 }), at(2, { m: 20 })].map((r, i) => ({ ...r, line_number: i + 1, raw_file_id: 1 }));
        const { readings } = fixes.applySteps(rows, [step], 1);
        expect(perSecond(readings, window(2), catalog(sensor('m', { max_gap_s: 3 }))).get(S0 + 1).m).toBeCloseTo(15);
    });
});
