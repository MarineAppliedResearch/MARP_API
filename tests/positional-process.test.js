/**
 * Positional processing of one dive (#405, R10, R11, A13).
 *
 * Where MARP copies PositionalProcessingScript 5.8, the expected values were produced by 5.8's own
 * functions (PFunctions.py) on the same made-up input, so these tests say "matches 5.8". Where its
 * author decided 5.8 was wrong, the test says what MARP does instead. No survey data (R18).
 */

'use strict';

const {
    secondOf, momentOf, exactOf, atEachSecond, oneASecond, crop, fill, distances, dropOutliers, dropOutliers58, smooth, processDive, applyCleaning, withLatLon,
} = require('../service/positional-process');

const T0 = 813861300; // a whole second since 2000, made up
const at = (s, ms = 0) => new Date(momentOf(s).getTime() + ms);
const pos = (s, x, y, line = s, ms = 0) => ({ reading_kind: 'position', stamped_at: at(s, ms), x, y, line_number: line });
const map = (pairs) => new Map(pairs.map(([s, r]) => [s, r]));
const round = (v, n = 6) => (v === null ? null : Math.round(v * 10 ** n) / 10 ** n);

describe('seconds, as 5.8 counted them', () => {
    test('a reading belongs to the whole second it was stamped in', () => {
        expect(secondOf(new Date('2000-01-01T00:00:01.999Z'))).toBe(1);
        expect(momentOf(T0).toISOString()).toBe(at(T0).toISOString());
    });
    test('one reading a second: the first stamped in it, as drop_duplicates(keep=first)', () => {
        const m = oneASecond([pos(T0, 2, 2, 2, 800), pos(T0, 1, 1, 1, 100), pos(T0 + 1, 3, 3, 3)]);
        expect([...m.keys()]).toEqual([T0, T0 + 1]);
        expect(m.get(T0).x).toBe(1);
    });
    test('cropping keeps both ends of the window', () => {
        const m = map([[T0 - 1, {}], [T0, {}], [T0 + 5, {}], [T0 + 6, {}]]);
        expect([...crop(m, T0, T0 + 5).keys()]).toEqual([T0, T0 + 5]);
    });
});

describe('filling missing seconds', () => {
    test('X and Y are filled with straight lines, every second from first to last, as 5.8', () => {
        // 5.8: Sec 100,103,104 with X 0,3,4 gives 0,1,2,3,4.
        const { rows, filled } = fill(map([[100, { x: 0, y: 0 }], [103, { x: 3, y: 0 }], [104, { x: 4, y: 0 }]]), ['x', 'y']);
        expect([...rows.values()].map((r) => r.x)).toEqual([0, 1, 2, 3, 4]);
        expect([...filled]).toEqual([101, 102]);
    });
    test('heading is filled the short way across north (5.8 went 350, 236.7, 123.3, 10)', () => {
        const { rows } = fill(map([[100, { heading: 350 }], [103, { heading: 10 }]]), ['heading'], new Set(['heading']));
        expect([...rows.values()].map((r) => round(r.heading, 1))).toEqual([350, 356.7, 3.3, 10]);
    });
    test("a dive's last second is kept (5.8's OSD fill lost it)", () => {
        const { rows } = fill(map([[100, { depth_m: 10 }], [103, { depth_m: 13 }], [104, { depth_m: 14 }]]), ['depth_m']);
        expect([...rows.keys()]).toEqual([100, 101, 102, 103, 104]);
        expect(rows.get(104).depth_m).toBe(14);
    });
});

describe('the outlier step (A13)', () => {
    // Track 0, 1, 2, a spike to 50, back to 3, 3 again, then 4. 5.8 kept 0, 1, 2 and 6.
    const track = map([0, 1, 2, 50, 3, 3, 4].map((x, i) => [i, { x, y: 0 }]));
    test('the spike goes, the good second after it stays, and a second that did not move goes', () => {
        expect([...dropOutliers(track, 3).keys()]).toEqual([0, 1, 2, 4, 6]);
    });
    test('the limit grows with the seconds since the last kept one, so a real jump is picked up again', () => {
        // Tracking comes back 40 m on: too far after 1 s (3 m), allowed after 14 s (42 m).
        const jump = map([[0, { x: 0, y: 0 }], [1, { x: 40, y: 0 }], [14, { x: 40.5, y: 0 }], [15, { x: 41, y: 0 }]]);
        expect([...dropOutliers(jump, 3).keys()]).toEqual([0, 14, 15]);
    });
    test("5.8's original rule, kept for the R17 check, gives what 5.8 gave: 0, 1, 2 and 6", () => {
        expect([...dropOutliers58(track, 3).keys()]).toEqual([0, 1, 2, 6]);
    });
    test('a bad first second does not drop the rest of the dive: five agreeing fixes re-anchor the track', () => {
        // The first fix is 500 m off; the real track starts after it and moves 1 m a second.
        const t = map([[0, { x: 500, y: 0 }], ...[1, 2, 3, 4, 5, 6, 7].map((s) => [s, { x: s, y: 0 }])]);
        expect([...dropOutliers(t, 3).keys()]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });
    test('fewer than five agreeing fixes are not enough, and a lone spike is still dropped', () => {
        const t = map([[0, { x: 0, y: 0 }], [1, { x: 1, y: 0 }], [2, { x: 90, y: 0 }], [3, { x: 3, y: 0 }],
            [4, { x: 200, y: 0 }], [5, { x: 201, y: 0 }], [6, { x: 202, y: 0 }], [7, { x: 203, y: 0 }], [8, { x: 8, y: 0 }]]);
        expect([...dropOutliers(t, 3).keys()]).toEqual([0, 1, 3, 8]);
    });
    test('repeats of a rejected fix do not count towards the five', () => {
        const t = map([[0, { x: 0, y: 0 }], [1, { x: 100, y: 0 }], [2, { x: 100, y: 0 }], [3, { x: 100, y: 0 }], [4, { x: 100, y: 0 }], [5, { x: 100, y: 0 }]]);
        expect([...dropOutliers(t, 3).keys()]).toEqual([0]);
    });
    test("a dive's first second is always kept", () => {
        expect([...dropOutliers(map([[5, { x: 0, y: 0 }], [6, { x: 0, y: 0 }]]), 3).keys()]).toEqual([5]);
    });
});

describe("5.8's smoothing, edges as designed", () => {
    test('a 50-second dive matches 5.8 to the ninth decimal', () => {
        expect(smooth(LONG, 21).map((v) => round(v, 9))).toEqual(LONG_OUT);
    });
    test('a dive shorter than the window matches 5.8 too', () => {
        expect(smooth(SHORT, 21).map((v) => round(v, 9))).toEqual(SHORT_OUT);
    });
});

describe('readings to each exact second (R10, decided 2026-12-22)', () => {
    const r = (s, ms, f) => ({ stamped_at: at(s, ms), line_number: s, ...f });
    test('a second between two readings takes the straight line between them, by their exact times', () => {
        const { rows, measured } = atEachSecond([r(T0, 700, { x: 10 }), r(T0 + 1, 700, { x: 20 })], ['x']);
        expect([...rows.keys()]).toEqual([T0 + 1]);
        expect(rows.get(T0 + 1).x).toBeCloseTo(13, 9);
        expect(measured.has(T0 + 1)).toBe(true);
    });
    test('the fraction is kept, not cut off: 5.8 would have given 10 here', () => {
        const m = oneASecond([r(T0, 700, { x: 10 }), r(T0 + 1, 700, { x: 20 })]);
        expect(m.get(T0 + 1).x).toBe(20);
        expect(exactOf(at(T0, 746))).toBeCloseTo(T0 + 0.746, 9);
    });
    test('heading goes the short way round across north', () => {
        const { rows } = atEachSecond([r(T0, 500, { heading: 358 }), r(T0 + 1, 500, { heading: 4 })], ['heading'], new Set(['heading']));
        expect(rows.get(T0 + 1).heading).toBeCloseTo(1, 9);
    });
    test('a gap is interpolated whatever its length; only seconds within half a second of a reading are measured', () => {
        const { rows, measured } = atEachSecond([r(T0, 200, { x: 0 }), r(T0 + 5, 200, { x: 50 })], ['x']);
        expect([...rows.keys()]).toEqual([T0 + 1, T0 + 2, T0 + 3, T0 + 4, T0 + 5]);
        expect(rows.get(T0 + 3).x).toBeCloseTo(28, 9);
        expect([...measured]).toEqual([T0 + 5]);
    });
    test('a reading on the second is taken as it is; a field missing from a reading comes from the ones either side', () => {
        const { rows } = atEachSecond([r(T0, 0, { x: 1, depth_m: 10 }), r(T0 + 1, 0, { x: 2, depth_m: null }), r(T0 + 2, 0, { x: 3, depth_m: 30 })], ['x', 'depth_m']);
        expect(rows.get(T0 + 1).x).toBe(2);
        expect(rows.get(T0 + 1).depth_m).toBeCloseTo(20, 9);
    });
    test('nothing is made up before the first reading or after the last', () => {
        const { rows } = atEachSecond([r(T0, 300, { x: 1 }), r(T0 + 2, 300, { x: 3 })], ['x']);
        expect([...rows.keys()]).toEqual([T0 + 1, T0 + 2]);
    });
});

describe('a dive, start to finish', () => {
    // Fixes every 2 s along X at 0.5 m/s, the SM log repeating each one, a spike at +20 s.
    const positions = [];
    for (let s = 0; s <= 60; s++) {
        const fix = Math.floor(s / 2) * 2;
        positions.push(pos(T0 + s, 1000 + fix * 0.5 + (s === 20 ? 30 : 0), 2000, s + 1, 700));
    }
    const sensors = [];
    for (let s = 0; s <= 60; s++) if (s !== 30) sensors.push({ reading_kind: 'sensors', stamped_at: at(T0 + s), heading: 90, depth_m: 50 + s / 10, line_number: s + 1 });
    const track = processDive({ positions, sensors, window: { start: T0, end: T0 + 60 }, settings: { timing: '5.8' } });
    const exact = processDive({ positions, sensors, window: { start: T0, end: T0 + 60 } });

    test('every second of the dive is there, with its readings joined by second', () => {
        expect(track.size).toBe(61);
        expect(track.get(T0 + 30).depth_m).toBeCloseTo(53, 9); // the missing OSD second, filled
    });
    test('interpolated (MARP, 2026-12-22): each second sits between the fixes either side of it, by their exact times', () => {
        // The first fix is at +0.7 s, so nothing stands for second 0: no value is made up before it.
        expect(exact.size).toBe(60);
        expect([...exact.keys()][0]).toBe(T0 + 1);
        // Fixes at +18.7 s (1009) and +21.7 s (1010); the repeat at +19.7 and the spike at +20.7 dropped.
        expect(exact.get(T0 + 19).x_raw).toBeCloseTo(1009 + 0.3 / 3, 9);
        expect(exact.get(T0 + 20).x_raw).toBeCloseTo(1009 + 1.3 / 3, 9);
        expect(exact.get(T0 + 22).x_raw).toBeCloseTo(1010.3, 9); // between +21.7 (1010) and +22.7 (1011)
        // Measured where a fresh fix lies within half a second: +18.7 for second 19, not second 20.
        expect(exact.get(T0 + 19).origin).toBe('measured');
        expect(exact.get(T0 + 20).origin).toBe('filled');
        expect(exact.get(T0 + 30).depth_m).toBeCloseTo(53, 9); // OSD on whole seconds: unchanged
    });
    test('the repeated fixes and the spike are filled seconds; fresh fixes are measured', () => {
        expect(track.get(T0 + 2).origin).toBe('measured');
        expect(track.get(T0 + 3).origin).toBe('filled');
        expect(track.get(T0 + 20).origin).toBe('filled');
        // Refilled between the last good fix (1009 at +18) and the next (1010 at +21).
        expect(track.get(T0 + 20).x_raw).toBeCloseTo(1009 + 2 / 3, 9);
    });
    test('the smoothed track runs straight through where the spike was', () => {
        expect(Math.abs(track.get(T0 + 20).x - 1010)).toBeLessThan(0.6);
    });

    test('cleaning refills the marked seconds with a straight line between the good ones either side', () => {
        const cleaned = applyCleaning(track, [{ start: T0 + 30, end: T0 + 34 }]);
        const a = track.get(T0 + 29).x;
        const b = track.get(T0 + 35).x;
        expect(cleaned.get(T0 + 32).x).toBeCloseTo(a + (b - a) * (3 / 6), 9);
        expect(cleaned.get(T0 + 32).origin).toBe('cleaned');
        expect(cleaned.get(T0 + 32).depth_m).toBe(track.get(T0 + 32).depth_m);
        expect(cleaned.get(T0 + 29)).toBe(track.get(T0 + 29));
    });
    test('a removal at the start of a dive has nothing to draw from and is left without a position', () => {
        const cleaned = applyCleaning(track, [{ start: T0, end: T0 + 1 }]);
        expect(cleaned.get(T0).x).toBeNull();
    });
    test('latitude and longitude come from the smoothed position in the cruise zone', () => {
        const one = withLatLon(new Map([[1, { x: 500000, y: 4000000 }]]), 10);
        expect(round(one.get(1).longitude, 6)).toBe(-123);
        expect(one.get(1).latitude).toBeGreaterThan(36);
    });
    test('distance moved is measured second to second, the first being 0', () => {
        expect([...distances(map([[1, { x: 0, y: 0 }], [2, { x: 3, y: 4 }]])).values()]).toEqual([0, 5]);
    });
});

const LONG = [0.0, 2.182942, 2.818595, 1.78224, 0.486395, 0.582151, 2.441169, 4.813973, 5.978716, 5.324237, 3.911958, 3.50002, 4.926854, 7.340334, 8.981215, 8.800576, 7.424193, 6.577205, 7.498026, 9.799754, 11.825891, 12.173311, 10.982297, 9.807559, 10.188843, 12.235296, 14.525117, 15.412752, 14.541812, 13.172732, 13.023937, 14.691925, 17.102853, 18.499824, 18.058165, 16.643635, 16.016442, 17.212924, 19.592737, 21.427591, 21.490226, 20.182755, 19.166957, 19.836451, 22.035404, 24.201807, 24.803577, 23.747146, 22.463491, 22.592495];
const LONG_OUT = [0.0, 1.667179, 2.261259, 1.695743333, 0.950262, 1.169905, 2.612431, 4.411286, 5.372308667, 5.071637, 4.245405, 4.112944, 5.255736, 7.082801, 8.374041667, 8.401994667, 7.600658, 7.166474667, 7.958328333, 9.707890333, 11.266318667, 10.35379281, 11.001546762, 11.647878667, 12.158251571, 12.523128714, 12.866741381, 13.332871429, 13.952658667, 14.615971286, 13.629531333, 14.939571667, 16.764867333, 17.886947333, 17.733874667, 16.906080667, 16.624333667, 17.607367667, 19.411084, 20.836851333, 21.033524, 20.279979333, 19.728721, 20.346270667, 22.024554, 23.680262667, 24.250843333, 23.671404667, 22.934377333, 22.592495];
const SHORT = [3.0, 2.620907, 0.751559, 0.030023, 2.039069, 5.850987, 8.880511, 9.261707, 7.5635, 6.266609, 7.482785, 11.013277];
const SHORT_OUT = [3.0, 2.124155333, 1.134163, 0.940217, 2.640026333, 5.590189, 7.997735, 8.568572667, 7.697272, 7.104298, 8.254223667, 11.013277];
