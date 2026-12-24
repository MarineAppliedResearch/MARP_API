/**
 * Values worked out on request from a processed track (#405, R14).
 *
 * Backside expectations were produced by 5.8's own calculateBacksides (PFunctions.py) on the same
 * made-up forward ranges. No survey data (R18).
 */

'use strict';

const { derive } = require('../service/positional-derived');

const BEAGLE_2024 = { width_midscreen: 1.18, width_bottomscreen: 0.71 };
const round = (v, n = 9) => (v === null ? null : Math.round(v * 10 ** n) / 10 ** n);

describe('distance moved, widths and areas', () => {
    const rows = [
        { second: 1, x: 0, y: 0, forward_range_m: 2 },
        { second: 2, x: 3, y: 4, forward_range_m: 2 },
        { second: 3, x: 3, y: 4, forward_range_m: null },
        { second: 4, x: null, y: null, forward_range_m: 1.5 },
    ];
    const d = derive(rows, BEAGLE_2024);

    test("distance is measured from the second before, 0 at the dive's first second", () => {
        expect(d.map((r) => r.distance_m)).toEqual([0, 5, 0, null]);
    });
    test('widths are forward range times the vehicle version constants', () => {
        expect(round(d[1].width_midscreen_m)).toBe(2.36);
        expect(round(d[1].width_bottomscreen_m)).toBe(1.42);
    });
    test('areas are distance times width; no forward range or no position means no area', () => {
        expect(round(d[1].area_midscreen_m2)).toBe(11.8);
        expect(round(d[1].area_bottomscreen_m2)).toBe(7.1);
        expect(d[2].area_midscreen_m2).toBeNull();
        expect(d[3].area_midscreen_m2).toBeNull();
    });
    test("a line starting does not reset distance (the delivered table measures a line's first second)", () => {
        const two = derive([{ second: 1, x: 0, y: 0, line: null }, { second: 2, x: 0, y: 1, line: '940' }], BEAGLE_2024);
        expect(two[1].distance_m).toBe(1);
    });
});

describe('backsides, as 5.8 marked them', () => {
    // 6 seconds out of range (not a backside), 7 mixed high and low (a backside), 0.5 and 4.0 exactly
    // (in range), and 8 at the end of the dive (a backside).
    const FR = [2.0, 0.3, 0.2, 0.1, 0.0, 0.4, 0.3, 2.5, 4.5, 5.0, 6.0, 0.2, 0.1, 4.1, 9.9, 3.0, 0.5, 4.0, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
    const DIST = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7];
    // 5.8's output for the same series.
    const BS_58 = [null, null, null, null, null, null, null, null, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, null, null, null, null, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7];
    // Positions laid out so each second moved exactly DIST from the one before.
    let x = 0;
    const rows = FR.map((fr, i) => { if (i) x += DIST[i]; return { second: i, x, y: 0, forward_range_m: fr }; });

    test("more than 6 seconds out of range is a backside, carrying each second's distance moved", () => {
        const d = derive(rows, BEAGLE_2024);
        expect(d.map((r) => round(r.backside_m, 6))).toEqual(BS_58);
    });
    test('the thresholds are settings', () => {
        const d = derive(rows, BEAGLE_2024, { moreThanSeconds: 5 });
        expect(d[1].backside_m).not.toBeNull(); // the 6-second stretch now counts
    });
});
