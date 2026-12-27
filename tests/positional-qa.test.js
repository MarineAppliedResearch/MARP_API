/**
 * The manual's QA/QC checklist, run on a processed dive (#405, R15). Made-up data (R18).
 */

'use strict';

const { checkDive } = require('../service/positional-qa');
const { derive } = require('../service/positional-derived');

const BEAGLE_2024 = { width_midscreen: 1.18, width_bottomscreen: 0.71 };

/** A dive of 20 seconds moving 0.5 m a second along X, with optional changes. */
function dive(change = () => {}) {
    const rows = [];
    for (let s = 0; s < 20; s++) rows.push({ second: s, x: s * 0.5, y: 0, depth_m: 50, forward_range_m: 2 });
    change(rows);
    return { rows, derived: derive(rows, BEAGLE_2024) };
}
const find = (findings, scope, check) => findings.find((f) => f.scope === scope && f.check === check);

describe('a clean dive', () => {
    const { rows, derived } = dive();
    const findings = checkDive({ rows, derived, lines: [{ label: '940', start: 5, end: 14 }], version: BEAGLE_2024 });

    test('passes every check', () => {
        expect(findings.filter((f) => f.status === 'warning')).toEqual([]);
    });
    test('shows the line length and forward range for a person to judge', () => {
        expect(find(findings, 'line 940', 'line length')).toMatchObject({ status: 'info', message: 'The line is 5 m long.' });
        expect(find(findings, 'line 940', 'forward range').message)
            .toBe('0% of seconds have a forward range outside 1-10 m; 0% are exactly 0.');
    });
});

describe('what each check catches', () => {
    const lines = [{ label: '940', start: 5, end: 14 }];
    const run = (change, settings) => {
        const { rows, derived } = dive(change);
        return checkDive({ rows, derived, lines, version: BEAGLE_2024, settings });
    };

    test('a jump of more than 2 m in a second', () => {
        const f = run((r) => { for (let s = 10; s < 20; s++) r[s].x += 5; });
        expect(find(f, 'line 940', 'distance moved')).toMatchObject({ status: 'warning', message: '1 second moved more than 2 m.' });
    });
    test('seconds that did not move, after the first', () => {
        const f = run((r) => { r[9].x = r[8].x; r[9].y = r[8].y; });
        expect(find(f, 'line 940', 'no movement').message).toBe('1 second did not move at all.');
        expect(find(f, 'dive', 'repeated positions').status).toBe('warning');
    });
    test('a line with seconds missing at its start and a gap in its positions', () => {
        const f = run((r) => { r.splice(5, 2); r[6].x = null; r[6].y = null; });
        expect(find(f, 'line 940', 'line times').message)
            .toBe("The line starts 2 s after the line table's start; 7 of 10 seconds have a position.");
    });
    test('depth over 700 m, and the limit is a setting', () => {
        expect(find(run((r) => { r[3].depth_m = 701; }), 'dive', 'depth').status).toBe('warning');
        expect(find(run((r) => { r[3].depth_m = 701; }, { maxDepthM: 800 }), 'dive', 'depth').status).toBe('ok');
    });
    test('a depth above the surface, on any project (2026-12-24)', () => {
        const f = run((r) => { r[3].depth_m = -2; });
        expect(find(f, 'dive', 'above the surface')).toMatchObject({ status: 'warning',
            message: '1 second read a depth above the surface (first at 00:00:03 UTC: -2 m; shallowest -2 m).' });
        expect(find(run(), 'dive', 'above the surface').status).toBe('ok');
    });
    test('a single bad depth reading is a jump either side of it, and the limit is a setting', () => {
        const f = run((r) => { r[8].depth_m = 30; });
        expect(find(f, 'dive', 'depth jumps')).toMatchObject({ status: 'warning',
            message: '2 seconds where the depth changed by more than 5 m from the second before (first at 00:00:08 UTC: 30 m).' });
        expect(find(run((r) => { r[8].depth_m = 30; }, { maxDepthJumpM: 25 }), 'dive', 'depth jumps').status).toBe('ok');
    });
    test('a gap in the record is not a depth jump', () => {
        expect(find(run((r) => { r.splice(8, 3); r[8].depth_m = 70; for (let i = 9; i < r.length; i++) r[i].depth_m = 70; }), 'dive', 'depth jumps').status).toBe('ok');
    });
    test('a second on a line at 0 m, or with no depth', () => {
        const f = run((r) => { r[7].depth_m = 0; r[9].depth_m = null; });
        expect(find(f, 'line 940', 'depth on the line')).toMatchObject({ status: 'warning',
            message: '1 second read a depth of 0 m or above the surface (first at 00:00:07 UTC); 1 second have no depth.' });
        expect(find(run(), 'line 940', 'depth on the line').status).toBe('ok');
    });
    test('a line with no site; a line the caller gave no site for is not judged', () => {
        const { rows, derived } = dive();
        const at = (site) => find(checkDive({ rows, derived, lines: [{ label: '940', start: 5, end: 14, site }], version: BEAGLE_2024 }), 'line 940', 'site');
        expect(at(null)).toMatchObject({ status: 'warning', message: 'The line has no site.' });
        expect(at('TM1')).toMatchObject({ status: 'ok', message: 'The line is at site TM1.' });
        expect(at(undefined)).toBeUndefined();
    });
    test('a transit filed as a survey line, however the label spells it', () => {
        const { rows, derived } = dive();
        const at = (label) => find(checkDive({ rows, derived, lines: [{ label, start: 5, end: 14 }], version: BEAGLE_2024 }), `line ${label}`, 'transit as a survey line');
        for (const label of ['Transit 2', 'PP07t', 't']) expect(at(label)).toMatchObject({ status: 'warning', message: 'The line is labelled as a transit but is filed as a survey line.' });
        for (const label of ['940', 'TM1_320', 'Test']) expect(at(label)).toBeUndefined();
    });
    test('a line with no forward range at all', () => {
        const f = run((r) => { for (const x of r) x.forward_range_m = null; });
        expect(find(f, 'line 940', 'forward range')).toMatchObject({ status: 'warning', message: 'No second on this line has a forward range.' });
    });
    test('vehicle constants with the bottom of the screen wider than the middle', () => {
        const { rows, derived } = dive();
        const f = checkDive({ rows, derived, lines, version: { width_midscreen: 0.7, width_bottomscreen: 1.2 } });
        expect(find(f, 'dive', 'screen widths').status).toBe('warning');
    });
});

describe("each sensor inside its range (2026-12-23: MARP's starting ranges, changed per cruise or dive)", () => {
    const at = (s) => new Date((s + 946684800) * 1000).toISOString().slice(11, 19);
    const withSensors = (values) => dive((rows) => rows.forEach((r, i) => { Object.assign(r, { temperature: 11, conductivity: 42000 }, values(i)); }));
    const run = (d, settings) => checkDive({ rows: d.rows, derived: d.derived, lines: [], version: BEAGLE_2024, settings });

    test('readings inside every range pass; a sensor with no readings is not judged', () => {
        const f = run(withSensors(() => ({})));
        expect(find(f, 'dive', 'temperature range')).toMatchObject({ status: 'ok', message: 'Every temperature reading is within 1 to 30.' });
        expect(find(f, 'dive', 'salinity range')).toBeUndefined();
    });

    test("a sensor's error value is flagged, with how many seconds and the first", () => {
        const f = run(withSensors((i) => (i === 7 || i === 8 ? { temperature: -127 } : {})));
        expect(find(f, 'dive', 'temperature range')).toMatchObject({ status: 'warning', data: { outside: 2, of: 20 },
            message: `2 seconds with temperature outside 1 to 30 (first at ${at(7)} UTC: -127).` });
        expect(find(f, 'dive', 'conductivity range').status).toBe('ok');
    });

    test('a sensor that reads one value all dive is out of range first, then said as that', () => {
        const f = run(withSensors(() => ({ temperature: 0 })));
        expect(find(f, 'dive', 'temperature range')).toMatchObject({ status: 'warning', data: { outside: 20, of: 20, all: 0 },
            message: '20 seconds with temperature outside 1 to 30: every reading on this dive is 0.' });
    });

    test("a range changed for the cruise or the dive is the one judged, and its low end may be below 0", () => {
        const d = withSensors((i) => (i === 3 ? { temperature: -1.5 } : {}));
        expect(find(run(d), 'dive', 'temperature range').status).toBe('warning');
        expect(find(run(d, { temperatureMin: -2 }), 'dive', 'temperature range')).toMatchObject({ status: 'ok', message: 'Every temperature reading is within -2 to 30.' });
    });
});
