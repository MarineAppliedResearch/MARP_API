'use strict';
/**
 * The Process page's stage checks (#405, 2026-12-22): each stage's report judged into a status, a
 * short value and short findings. Made-up reports; no database.
 */
const { judge, STAGES, LIMITS } = require('../service/positional-stages');

const window = { start: 1000, end: 4599 };

describe('stage checks', () => {
    test('labelling comes straight after the fixes, and each stage names the 5.8 script it replaces', () => {
        expect(STAGES.map((x) => x.key)).toEqual(['fixes', 'labels', 'crop', 'repeats', 'jumps', 'fill', 'smooth', 'sensors', 'distance']);
        expect(STAGES.every((x) => x.script)).toBe(true);
    });

    test('a fix for another file catches nothing here and is not a problem; a changed count is', () => {
        const quiet = judge({ fixes: { applied: [{ stepId: 1, caught: 0, name: 'Fix 1' }], warnings: [] } }, window).fixes;
        expect(quiet).toMatchObject({ status: 'none', value: 'none' });
        const hit = judge({ fixes: { applied: [{ stepId: 1, caught: 1200, name: 'Fix 1' }], warnings: ['Fix 1 caught 1,200 readings; last time 900.'] } }, window).fixes;
        expect(hit.status).toBe('look');
        expect(hit.value).toBe('1,200 changed');
    });

    test('a track starting more than a minute after the dive asks for a look, with where', () => {
        const c = judge({ crop: { readings: 100, inside: 90, outside: 10, windowSeconds: 3600, firstReading: 1000 + LIMITS.lateStartS + 30, lastReading: 4599 } }, window).crop;
        expect(c.status).toBe('look');
        expect(c.value).toBe('1 h 0 m');
        expect(c.findings[0]).toMatchObject({ status: 'look', text: 'Track starts 1 m 30 s late', at: 1090 });
    });

    test('jumps: a long removed stretch asks for a look; a few short ones do not', () => {
        const few = judge({ jumps: { removed: 4, removedPct: 0.1, stretches: 2, longest: { start: 1200, seconds: 3, n: 3 }, where: [] } }, window).jumps;
        expect(few).toMatchObject({ status: 'ok', value: '4 removed' });
        const long = judge({ jumps: { removed: 40, removedPct: 1, stretches: 1, longest: { start: 2000, seconds: LIMITS.jumpStretchS + 1, n: 40 }, where: [] } }, window).jumps;
        expect(long.status).toBe('look');
    });

    test('fill: a gap longer than two minutes is the value shown, so it is seen in the table', () => {
        const f = judge({ fill: { seconds: 3600, filled: 400, filledPct: 11.1, longestGap: { start: 3000, seconds: 250, n: 250 } } }, window).fill;
        expect(f).toMatchObject({ status: 'look', value: 'gap 4 m 10 s' });
    });

    test('smoothing, sensors and distance each judge their one number', () => {
        const j = judge({ smooth: { maxShiftM: 26.2, at: 1500, over: 40 }, fill: { seconds: 3600 }, sensors: { missing: 10, longestGap: null },
            distance: { fast: 0, fastAt: null, maxStepM: 1.4, maxAt: 1700, noLatLon: 0 } }, window);
        expect(j.smooth.status).toBe('look');
        expect(j.sensors).toMatchObject({ status: 'ok', value: '99.7%' });
        expect(j.distance).toMatchObject({ status: 'ok', value: 'max 1.4 m/s' });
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
