/**
 * The biologists' walkthrough of 2026-12-30 (#418): video quality, patch cover, the record keys,
 * where the windows open, and the time codes' days. The pure parts, in the fast tier.
 */
const Q = require('../frontend/apps/dashboard/annotate-checks');
const D = require('../frontend/apps/dashboard/annotate-data-model');
const W = require('../frontend/apps/dashboard/annotate-windows');
const { SESSION_TYPES } = require('../frontend/apps/dashboard/annotate-start');

const vq = (id, comname, tc, etc) => ({ observation_id: id, comname, tc, etc });

describe('Video quality (#418 walkthrough)', () => {
    it('may not overlap at all, whatever the type, where habitat may', () => {
        const rows = [vq(1, 'TYPE 1', '10:00:05', '10:01:00'), vq(2, 'TYPE 2', '10:00:50', '10:02:00'), vq(3, 'TYPE 2', '10:03:00', '10:04:00')];
        expect([...Q.overlappingIds(rows, 'VideoQuality')].sort()).toEqual([1, 2]);
        expect([...Q.overlappingIds(rows, 'Habitat')]).toEqual([]);
        expect(Q.problems(rows[0], 'VideoQuality', { overlaps: true })).toContain('This video quality overlaps another video quality record');
    });

    it('touching ends are not an overlap', () => {
        expect([...Q.overlappingIds([vq(1, 'TYPE 1', '10:00:00', '10:01:00'), vq(2, 'TYPE 3', '10:01:00', '10:02:00')], 'VideoQuality')]).toEqual([]);
    });

    it('names every stretch of the line no record covers, the ends included', () => {
        const rows = [vq(1, 'TYPE 1', '10:00:05', '10:01:00'), vq(2, 'TYPE 2', '10:00:50', '10:02:00'), vq(3, 'TYPE 2', '10:03:00', '10:04:00')];
        expect(Q.qualityGaps(rows, 36000, 36300)).toEqual([[36000, 36005], [36120, 36180], [36240, 36300]]);
        expect(Q.qualityGaps([vq(1, 'TYPE 1', '10:00:00', '10:05:00')], 36000, 36300)).toEqual([]);
    });

    it('counts a line running past midnight on from its start', () => {
        expect(Q.qualityGaps([vq(1, 'TYPE 1', '23:59:00', '00:00:30')], 86340, 60)).toEqual([[30, 60]]);
    });

    it('names the four types as the biologists do', () => {
        expect(['TYPE 1', 'TYPE 2', 'TYPE 3', 'TYPE 4'].map(D.qualityOf)).toEqual(['Better than average', 'Average', 'Worse than average', 'Largely unusable']);
        expect(D.qualityOf('Rock')).toBeNull();
    });
});

describe('Patch cover categories (#418 walkthrough)', () => {
    it('are 1 to 4, each a range of cover, and the column says so', () => {
        expect(D.COVER_CATEGORIES.map((c) => c.value)).toEqual([1, 2, 3, 4]);
        expect(D.coverOf(2).range).toBe('25–50 %');
        expect(D.coverOf(5)).toBeNull();
        expect(D.columnsFor('PatchCover').find((c) => c.key === 'coarsesize').title).toBe('Cover category');
    });
});

describe('The time codes\' days (#418 walkthrough)', () => {
    it('shows the record\'s day on hover, the next day for an ETC past midnight', () => {
        const row = { tc: '23:57:32', etc: '00:00:05', observed_at: '2021-06-22T23:57:32Z' };
        expect(D.dayAndTime(row, 'tc')).toBe('2021-06-22 23:57:32 UTC');
        expect(D.dayAndTime(row, 'etc')).toBe('2021-06-23 00:00:05 UTC');
        expect(D.dayAndTime({ tc: '10:00:00' }, 'tc')).toBe('10:00:00');
    });
});

describe('The record keys (#418 walkthrough)', () => {
    const key = (k, extra = {}) => ({ key: k, ...extra });
    it('are digits, M, F, X and ?, from any window; Enter, C, Backspace and Esc only while a number is typed', () => {
        expect(['5', 'M', 'f', 'x', '?'].map((k) => W.recordKey(key(k)))).toEqual(['5', 'm', 'f', 'x', '?']);
        expect(W.recordKey(key('Enter'), '')).toBeNull();
        expect(W.recordKey(key('c'), '')).toBeNull();
        expect(W.recordKey(key('Enter'), '12')).toBe('Enter');
        expect(W.recordKey(key('C'), '12')).toBe('c');
        expect(W.recordKey(key('Escape'), '1')).toBe('Escape');
        expect(W.recordKey(key('m', { ctrlKey: true }))).toBeNull();
    });

    it('M is the sex now, not a video key; Down still plays at 1x', () => {
        expect(W.isVideoKey(key('m'))).toBe(false);
        expect(W.isVideoKey(key('ArrowDown'))).toBe(true);
        expect(W.RECORD_KEYS.map(([k]) => k)).toEqual(expect.arrayContaining(['M', 'F', 'X', '?']));
    });
});

describe('Where the windows open (#418 walkthrough)', () => {
    const home = { left: 0, top: 0, width: 1920, height: 1040 };
    const second = { left: 1920, top: 0, width: 1920, height: 1040 };
    const there = { left: 2000, top: 50, width: 900, height: 700 };
    it('trusts a saved place on another monitor when the other screens are not known', () => {
        expect(W.placeFor('video', there, [home], home, { screensKnown: false })).toEqual(there);
    });
    it('checks it against the screens when they are known', () => {
        expect(W.placeFor('video', there, [home, second], home)).toEqual(there);
        expect(W.placeFor('video', there, [home], home)).toEqual(W.defaultPlace('video', home));
    });
});

describe('Session types retired (#418 walkthrough)', () => {
    it('Rugosity and InvertGULF are no longer offered, but old sessions still name their type', () => {
        const retired = SESSION_TYPES.filter((t) => t.retired).map((t) => t.type);
        expect(retired.sort()).toEqual(['InvertGULF', 'Rugosity']);
    });
});

describe('Windows come back the same size (#418 walkthrough)', () => {
    it('keeps the whole window size beside the inside one', () => {
        expect(W.placeOf({ left: 0, top: 0, width: 1000, height: 700, outerWidth: 1016, outerHeight: 778 }))
            .toEqual({ left: 0, top: 0, width: 1000, height: 700, outerWidth: 1016, outerHeight: 778 });
        // A whole size smaller than the inside is not one.
        expect(W.placeOf({ left: 0, top: 0, width: 1000, height: 700, outerWidth: 900, outerHeight: 778 }).outerWidth).toBeUndefined();
    });

    it('resizes to the whole size, not the inside one, so the window does not shrink each session', () => {
        const calls = [];
        const win = { innerWidth: 1000, innerHeight: 700, outerWidth: 1016, outerHeight: 778, moveTo: (x, y) => calls.push(['move', x, y]), resizeTo: (w, h) => calls.push(['size', w, h]) };
        W.putAt(win, { left: 10, top: 20, width: 1000, height: 700, outerWidth: 1016, outerHeight: 778 });
        // A place saved before the whole size was kept: the window's own frame is added to it.
        W.putAt(win, { left: 10, top: 20, width: 1000, height: 700 });
        expect(calls).toEqual([['move', 10, 20], ['size', 1016, 778], ['move', 10, 20], ['size', 1016, 778]]);
    });
});
