/**
 * Cleaning's rules (#405, R11, R12): a pick becomes stretches, line ends are kept, a replacement
 * is measured, and a decision is flagged when an earlier step changed. Made-up tracks only.
 */

'use strict';

const { stretchesOf, protectLineEnds, lineOf, summarise, whatChanged, videosAt } = require('../service/positional-clean');
const { applyCleaning } = require('../service/positional-process');

const LINES = [{ label: '1_100', start: 100, end: 120 }, { label: '1_200', start: 200, end: 230 }];

describe('a pick becomes stretches', () => {
    test('consecutive seconds join; a box over two passes gives two stretches', () => {
        expect(stretchesOf([105, 103, 104, 210, 211, 104])).toEqual([{ start: 103, end: 105 }, { start: 210, end: 211 }]);
    });
    test('a single point is a stretch of one second', () => {
        expect(stretchesOf([7])).toEqual([{ start: 7, end: 7 }]);
    });
    test('nothing picked is no stretches', () => {
        expect(stretchesOf([])).toEqual([]);
    });
});

describe("a line's first and last point are never removed", () => {
    test('they are taken out of the pick and reported', () => {
        const r = protectLineEnds([99, 100, 101, 120, 121], LINES);
        expect(r.seconds).toEqual([99, 101, 121]);
        expect(r.protected).toEqual([
            { line: '1_100', which: 'first', second: 100 },
            { line: '1_100', which: 'last', second: 120 },
        ]);
    });
    test('seconds between lines are not protected', () => {
        expect(protectLineEnds([150, 151], LINES)).toEqual({ seconds: [150, 151], protected: [] });
    });
    test('the line a second is in', () => {
        expect(lineOf(110, LINES)).toBe('1_100');
        expect(lineOf(150, LINES)).toBeNull();
    });
});

describe('what a replacement does', () => {
    // A straight track along x, one metre a second, with a 10 m spike at seconds 5-6.
    const track = new Map();
    for (let s = 0; s <= 10; s += 1) track.set(s, { x: s, y: s === 5 || s === 6 ? 10 : 0 });

    test('the line runs between the good points either side; the furthest shift is the spike', () => {
        const after = applyCleaning(track, [{ start: 5, end: 6 }]);
        const [st] = summarise(track, after, [{ start: 5, end: 6 }], []);
        expect(st).toMatchObject({ start: 5, end: 6, seconds: 2, drawn: true, lengthM: 3, maxShiftM: 10, line: null });
        expect(after.get(5)).toMatchObject({ x: 5, y: 0, origin: 'cleaned' });
    });
    test('a stretch at the very start has nothing to draw from', () => {
        const after = applyCleaning(track, [{ start: 0, end: 1 }]);
        const [st] = summarise(track, after, [{ start: 0, end: 1 }], []);
        expect(st).toMatchObject({ drawn: false, lengthM: null, maxShiftM: null });
    });
});

describe('a decision needs another look when an earlier step changed', () => {
    const run = { id: 1, source: 'sm_osd', corrections_applied: [1, 2], settings: { outlierLimitM: 3 }, vehicle_version_id: 2, code_version: '5.0.0' };

    test('the same inputs, or the same run: nothing to look at', () => {
        expect(whatChanged(run, run)).toEqual([]);
        expect(whatChanged(run, { ...run, id: 9, corrections_applied: [2, 1] })).toEqual([]);
    });
    test('fix steps are compared by version: the same steps in another order are no change, an edit is', () => {
        const a = { ...run, corrections_applied: [], fixes_applied: [{ stepId: 4, caught: 10 }, { stepId: 5, caught: 3 }] };
        expect(whatChanged(a, { ...a, id: 9, fixes_applied: [{ stepId: 5, caught: 3 }, { stepId: 4, caught: 11 }] })).toEqual([]);
        expect(whatChanged(a, { ...a, id: 9, fixes_applied: [{ stepId: 4, caught: 10 }, { stepId: 6, caught: 3 }] })).toEqual(['the fix steps changed']);
    });
    test('each change is said in words', () => {
        const now = { id: 9, source: 'hypack', corrections_applied: [1], settings: { outlierLimitM: 4 }, vehicle_version_id: 3, code_version: '5.1.0' };
        expect(whatChanged(run, now)).toEqual([
            'the positions now come from Hypack raw, not SM and OSD',
            'the fix steps changed',
            'the processing settings changed',
            "the ROV's version changed",
            "MARP's processing was updated (5.0.0 to 5.1.0)",
        ]);
    });
});

describe('the video at a moment (R11)', () => {
    const at = new Date('2025-10-15T15:43:21Z');
    const video = (name, start, lengthS, inServer = true) => ({ videoSource: name, jellyfinItemId: inServer ? `id-${name}` : null, recordedStart: new Date(start), clockFrom: 'file-name', lengthS, inServer });

    test('finds the recording that covers it, and how far in', () => {
        const { videos, message } = videosAt(at, [video('b.mp4', '2025-10-15T15:27:28Z', 1759), video('a.mp4', '2025-10-15T14:54:39Z', 1800)]);
        expect(message).toBeNull();
        expect(videos.map((v) => [v.videoSource, v.momentS])).toEqual([['b.mp4', 953]]);
    });
    test('a recording that ended before it is not offered, and says why', () => {
        expect(videosAt(at, [video('a.mp4', '2025-10-15T14:54:39Z', 1800)])).toEqual({ videos: [], message: 'No video MARP knows was recording at 15:43:21 UTC.' });
    });
    test('names a video the video server does not have rather than offering it', () => {
        expect(videosAt(at, [video('c.mp4', '2025-10-15T15:30:00Z', null, false)]).message)
            .toBe('No video in the video server was recording at 15:43:21 UTC. MARP knows c.mp4, but the video server does not have it.');
    });
    test('two cameras recording at once are both offered', () => {
        const { videos } = videosAt(at, [video('fwd.mp4', '2025-10-15T15:30:00Z', 1800), video('down.mp4', '2025-10-15T15:31:00Z', 1800)]);
        expect(videos.map((v) => v.videoSource)).toEqual(['fwd.mp4', 'down.mp4']);
    });
});
