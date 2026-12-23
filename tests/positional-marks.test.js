'use strict';
/**
 * Places to look (#405, R19, 2026-12-22): the track barely moving or off the compass, the altimeter
 * losing the bottom, and the video disagreeing with the track. Made-up dives; no database.
 */
const { marksOf, runsOf, MARK_LIMITS } = require('../service/positional-marks');

const T0 = 800000000;
/** A dive heading north at 0.4 m/s with the compass at 0°, with changes from `at`. */
function dive(n, change = () => ({})) {
    const rows = [];
    let x = 0; let y = 0;
    for (let i = 0; i < n; i++) {
        const c = change(i);
        const v = c.speed ?? 0.4; const dir = c.dir ?? 0;
        x += v * Math.sin((dir * Math.PI) / 180); y += v * Math.cos((dir * Math.PI) / 180);
        rows.push({ second: T0 + i, x, y, heading: c.heading ?? 0, altitude: c.altitude ?? 1 });
    }
    return rows;
}
const line = [{ label: '940', start: T0, end: T0 + 2000 }];

describe('runs of flagged seconds', () => {
    test('short gaps are merged, short runs dropped', () => {
        expect(runsOf([1, 1, 0, 1, 1, 0, 0, 0, 0, 1].map(Boolean), 3, 1)).toEqual([[0, 4]]);
    });
});

describe('the track against the compass', () => {
    test('a straight, steady line has no places to look', () => {
        expect(marksOf({ rows: dive(1200), lines: line })).toEqual([]);
    });

    test('the track swinging off to the side while the compass holds is marked', () => {
        // From 600 s for 40 s the track heads 90° east, the compass still north.
        const rows = dive(1200, (i) => (i >= 600 && i < 640 ? { dir: 90 } : {}));
        const m = marksOf({ rows, lines: line });
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ kind: 'track', line: '940', words: 'track off the compass' });
        expect(m[0].start).toBeGreaterThanOrEqual(T0 + 590);
        expect(m[0].end).toBeLessThanOrEqual(T0 + 650);
    });

    test('the track barely moving for long enough is marked; briefly is not', () => {
        const long = marksOf({ rows: dive(1200, (i) => (i >= 600 && i < 640 ? { speed: 0.02 } : {})), lines: line });
        expect(long.map((x) => x.words)).toEqual(['track barely moving']);
        const brief = marksOf({ rows: dive(1200, (i) => (i >= 600 && i < 604 ? { speed: 0.02 } : {})), lines: line });
        expect(brief).toEqual([]);
    });

    test('not during a stop, a pull or an off, nor between lines', () => {
        const rows = dive(1200, (i) => (i >= 600 && i < 640 ? { speed: 0.02 } : {}));
        expect(marksOf({ rows, lines: line, segments: [{ type: 'stop', start: T0 + 590, end: T0 + 650 }] })).toEqual([]);
        expect(marksOf({ rows, lines: [{ label: '940', start: T0, end: T0 + 500 }] })).toEqual([]);
    });

    test('a steady crab is not marked: the compass is compared with its local reference', () => {
        // The whole line runs 25° east of the compass (current, or the camera's offset).
        expect(marksOf({ rows: dive(1200, () => ({ dir: 25 })), lines: line })).toEqual([]);
    });
});

describe('the altimeter losing the bottom', () => {
    test('from the raw readings, for information', () => {
        const m = marksOf({ rows: dive(1200), lines: line, lostBottom: new Set([T0 + 100, T0 + 101, T0 + 103]) });
        expect(m).toEqual([expect.objectContaining({ kind: 'bottom', start: T0 + 100, end: T0 + 103, words: 'altimeter lost the bottom' })]);
    });
});

describe('the video against the track', () => {
    const good = { points: 300, fitPx: 0.4 };
    test('agreeing video adds nothing; a track swinging away from where the video went is marked', () => {
        // The track swings back the way it came (150°) while the video sees straight ahead: 7.7 m apart over 10 s.
        const rows = dive(1200, (i) => (i >= 600 && i < 640 ? { dir: 150 } : {}));
        // The video sees the ROV going straight ahead at 0.4 m/s the whole time (fwd/h at 1 m altitude).
        const video = new Map(rows.map((r) => [r.second, { yaw: 0, fwd: 0.4, side: 0, ...good }]));
        const m = marksOf({ rows, lines: line, video });
        expect(m.some((x) => x.kind === 'video')).toBe(true);
        expect(marksOf({ rows: dive(1200), lines: line, video }).filter((x) => x.kind === 'video')).toEqual([]);
    });

    test('video is not trusted off the bottom or with a poor fit', () => {
        const rows = dive(1200, (i) => (i >= 600 && i < 640 ? { dir: 90 } : {}));
        const high = rows.map((r) => ({ ...r, altitude: MARK_LIMITS.videoMaxAltM + 1 }));
        const video = new Map(rows.map((r) => [r.second, { yaw: 0, fwd: 0.4, side: 0, ...good }]));
        expect(marksOf({ rows: high, lines: line, video }).filter((x) => x.kind === 'video')).toEqual([]);
        const poor = new Map(rows.map((r) => [r.second, { yaw: 0, fwd: 0.4, side: 0, points: 300, fitPx: 2 }]));
        expect(marksOf({ rows, lines: line, video: poor }).filter((x) => x.kind === 'video')).toEqual([]);
    });
});
