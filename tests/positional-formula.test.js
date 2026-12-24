/**
 * Formula fixes (#405, R8): "set a column to a formula", run unattended on every processing.
 *
 * The formula is text a biologist typed, worked out again on every run with nobody watching, so
 * it must never run code: only numbers, the readings' own columns, and a fixed list of functions.
 * Made-up readings only (R18).
 */

'use strict';

const formula = require('../service/positional-formula');
const { applySteps, stepProblem } = require('../service/positional-fixes');

const SENSORS = ['depth_m', 'heading', 'temperature'];
const POSITION = ['x', 'y', 'heading'];
const problem = (text) => formula.formulaProblem(text, SENSORS, POSITION, 'position');
const value = (text, names = {}) => formula.evaluate(formula.parse(text), (n) => (n in names ? names[n] : null));

describe('the formula language', () => {
    test('arithmetic keeps the usual order, and functions work', () => {
        expect(value('2 + 3 * 4')).toBe(14);
        expect(value('(2 + 3) * 4')).toBe(20);
        expect(value('-heading + 10', { heading: 4 })).toBe(6);
        expect(value('wrap360(heading + 30)', { heading: 350 })).toBe(20);
        expect(value('round(depth_m * 0.3048, 1)', { depth_m: 100 })).toBe(30.5);
        expect(value('if(temperature < -100, prev.temperature, temperature)', { temperature: -127, 'prev.temperature': 11.5 })).toBe(11.5);
    });

    test('a missing value or a division by 0 gives no value, never a wrong number', () => {
        expect(value('heading + 30')).toBeNull();
        expect(value('depth_m / 0', { depth_m: 5 })).toBeNull();
        expect(value('sqrt(depth_m)', { depth_m: -1 })).toBeNull();
    });

    test('anything that is not a number, a column or a known function is refused, in a sentence', () => {
        expect(problem('heading + 30')).toBeNull();
        expect(problem('prev.heading')).toBeNull();
        expect(problem('position.x')).toBeNull();
        expect(problem('process.exit(1)')).toMatch(/not a function MARP knows/);
        expect(problem('constructor')).toMatch(/not a reading/);
        expect(problem('__proto__.x')).toMatch(/not something a formula can look at/);
        expect(problem('require(1)')).toMatch(/not a function MARP knows/);
        expect(problem('heading; 1')).toMatch(/cannot read the formula/);
        expect(problem('heading +* 3')).toBe('"*" cannot go there in the formula.');
        expect(problem('salinity')).toBe('"salinity" is not a reading of this kind.');
        expect(problem('sensors.heading')).toMatch(/this same kind of reading/);
        expect(problem('round(1, 2, 3)')).toBe('round takes 1 to 2 values.');
        expect(problem('')).toMatch(/Write the formula/);
    });
});

describe('a formula fix applied to readings', () => {
    const T = Date.UTC(2030, 0, 2, 16, 0, 0);
    const at = (sec) => new Date(T + sec * 1000);
    const sensor = (n, sec, values) => ({ raw_file_id: 1, line_number: n, reading_kind: 'sensors', stamped_at: at(sec), ...values });
    const fix = (definition) => ({ id: 9, kind: 'formula', scope: {}, definition: { readings: 'sensors', ...definition } });

    test('only the readings its criteria catch change, worked out from the readings as they were', () => {
        const rows = [sensor(1, 0, { temperature: 11 }), sensor(2, 1, { temperature: -127 }), sensor(3, 2, { temperature: -127 }), sensor(4, 3, { temperature: 12 })];
        const { readings: out, report } = applySteps(rows, [fix({ column: 'temperature', formula: 'prev.temperature', whenAny: [[{ column: 'temperature', op: '<', value: -100 }]] })], 1);

        // The second bad reading takes its neighbour's value as stored, not as just changed.
        expect(out.map((r) => r.temperature)).toEqual([11, 11, -127, 12]);
        expect(report[0].caught).toBe(2);
        expect(rows[1].temperature).toBe(-127); // the stored readings are copies, never changed
    });

    test('a heading is kept within 0-360, and a reading with no value is cleared for processing to fill', () => {
        const rows = [sensor(1, 0, { heading: 350 }), sensor(2, 1, { heading: null })];
        const { readings: out } = applySteps(rows, [fix({ column: 'heading', formula: 'heading + 30' })], 1);
        expect(out.map((r) => r.heading)).toEqual([20, null]);
    });

    test('the other kind of reading is the one nearest in time', () => {
        const rows = [sensor(1, 0, { heading: 1 }), { raw_file_id: 2, line_number: 1, reading_kind: 'position', stamped_at: at(0.4), x: 400000, heading: 77 }];
        const { readings: out } = applySteps(rows, [fix({ column: 'heading', formula: 'position.heading' })], 1);
        expect(out[0].heading).toBe(77);
    });

    test('a fix with a bad formula is refused when it is recorded', () => {
        expect(stepProblem('formula', { readings: 'sensors', column: 'heading', formula: 'heading +' })).toBe('The formula ends too soon.');
        expect(stepProblem('formula', { readings: 'sensors', column: 'x', formula: '1' })).toBe('"x" is not a sensors reading a formula can change.');
    });
});

describe('the screen checking a formula as it is typed', () => {
    const { formulaCheck } = require('../service/positional.service');
    const { KINDS } = require('../service/positional-fixes');

    test('it says what saving would say, and nothing for a formula that reads', () => {
        expect(formulaCheck({ table: 'sensors', column: 'temperature', formula: 'if(temperature < -100, prev.temperature, temperature)' })).toEqual({ problem: null });
        expect(formulaCheck({ table: 'sensors', column: 'temperature', formula: 'if(temperature)' })).toEqual({ problem: 'if takes 3 values.' });
        expect(formulaCheck({ table: 'position', column: 'x', formula: 'sensors.heading' })).toEqual({ problem: null });
        expect(formulaCheck({ table: 'dives', column: 'x', formula: '1' }).problem).toMatch(/changes readings/);
    });

    test('a heading formula that wraps itself is not described as wrapped twice', () => {
        expect(KINDS.formula.words({ readings: 'sensors', column: 'heading', formula: 'wrap360(heading + 30)' })).toBe('sensor readings: heading = wrap360(heading + 30)');
        expect(KINDS.formula.words({ readings: 'sensors', column: 'heading', formula: 'heading + 30' })).toBe('sensor readings: heading = heading + 30 (wrapped to 0-360)');
    });
});
