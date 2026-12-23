'use strict';
/**
 * The Process page's stage checks (#405, 2026-12-22): each stage's report judged into a status, a
 * short value and short findings. Made-up reports; no database.
 */
const { judge, STAGES, CHECK_DEFAULTS } = require('../service/positional-stages');

const window = { start: 1000, end: 4599 };

describe('stage checks', () => {
    test('labelling comes straight after the fixes, and each stage names the 5.8 script it replaces', () => {
        expect(STAGES.map((x) => x.key)).toEqual(['fixes', 'labels', 'crop', 'repeats', 'jumps', 'fill', 'smooth', 'sensors', 'distance', 'marks']);
        expect(STAGES.every((x) => x.script)).toBe(true);
    });

    test('a fix for another file catches nothing here and is not a problem; a changed count is', () => {
        const quiet = judge({ fixes: { applied: [{ stepId: 1, caught: 0, name: 'Fix 1' }], warnings: [] } }, window).fixes;
        expect(quiet).toMatchObject({ status: 'none', value: 'none' });
        const hit = judge({ fixes: { applied: [{ stepId: 1, caught: 1200, name: 'Fix 1' }], warnings: ['Fix 1 caught 1,200 readings; last time 900.'] } }, window).fixes;
        expect(hit.status).toBe('look');
        expect(hit.value).toBe('1,200 changed');
    });

    test('a late start is shown, not graded: no number for it in 5.8 or the manual', () => {
        const c = judge({ crop: { readings: 100, inside: 90, outside: 10, windowSeconds: 3600, firstReading: 1090, lastReading: 4599 } }, window).crop;
        expect(c.status).toBe('info');
        expect(c.value).toBe('1 h 0 m');
        expect(c.findings[0]).toMatchObject({ status: 'info', text: 'Track starts 1 m 30 s after the dive', at: 1090 });
    });

    test('jumps, fill and smoothing are figures, however large', () => {
        const j = judge({ jumps: { removed: 400, removedPct: 30, stretches: 9, longest: { start: 2000, seconds: 300, n: 300 }, where: [] },
            fill: { seconds: 3600, filled: 3000, filledPct: 83.3, longestGap: { start: 3000, seconds: 900, n: 900 } }, smooth: { maxShiftM: 400, at: 1500, over: 40 } }, window);
        expect([j.jumps.status, j.fill.status, j.smooth.status]).toEqual(['info', 'info', 'info']);
        expect(j.fill.value).toBe('83.3% filled');
    });

    test('the manual\'s numbers grade: a second over 2 m, deeper than 700 m; a cruise can set its own', () => {
        const report = { fill: { seconds: 3600 }, sensors: { missing: 0, longestGap: null, maxDepth: 720.4, maxDepthAt: 1800 },
            distance: { steps: [[1200, 1.5], [1300, 2.4], [1400, 3.1]], maxStepM: 3.1, maxAt: 1400, noLatLon: 0 } };
        expect(CHECK_DEFAULTS).toEqual({ maxDistanceM: 2, maxDepthM: 700 });
        const manual = judge(report, window);
        expect(manual.distance).toMatchObject({ status: 'look', value: '2 over 2 m' });
        expect(manual.sensors.status).toBe('look');
        const own = judge(report, window, { maxDistanceM: 3.5, maxDepthM: 800 });
        expect(own.distance).toMatchObject({ status: 'ok', value: 'max 3.1 m' });
        expect(own.sensors.status).toBe('ok');
    });

    test('labels: a line with no seconds, or ending past the track, asks for a look', () => {
        const l = judge({ labels: { lines: 3, stops: 2, empty: ['940'], clipped: [{ line: '950', which: 'end', at: 4500 }] } }, window).labels;
        expect(l.status).toBe('look');
        expect(l.findings.map((x) => x.text)).toEqual(['Line 940: no seconds', 'Line 950: end outside the track', '3 lines · 2 stops, pulls, offs']);
    });
});

describe('dives over midnight (2026-12-22)', () => {
    // 2000-01-01 23:30 to 2000-01-02 01:30, in seconds since 2000.
    const night = { start: 84600, end: 91800 };
    const crop = (first, last) => judge({ crop: { readings: 10, inside: 10, outside: 0, windowSeconds: 7201, firstReading: first, lastReading: last } }, night).crop;

    test('a dive crossing midnight says so, and passes when its readings run through it', () => {
        const c = crop(84600, 91800);
        expect(c.status).toBe('ok');
        expect(c.findings.map((f) => f.text)).toContain('Crosses midnight UTC (01-01 to 01-02)');
    });

    test('readings that stop at the midnight inside the dive ask for a look', () => {
        const c = crop(84600, 86398);
        expect(c.status).toBe('look');
        expect(c.findings.some((f) => f.text === 'Readings stop at midnight' && f.at === 86398)).toBe(true);
    });
});
