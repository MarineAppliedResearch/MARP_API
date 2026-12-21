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
