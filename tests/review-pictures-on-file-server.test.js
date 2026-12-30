/**
 * Thumbnails and full frames on the file server: it keeps to the limit, and MARP learns which
 * went (MARP#40). The database is stood in for; `stored-files.test.js` covers the storing.
 */

'use strict';

const { fakeFileServer } = require('./support/fake-file-server');

const mockRows = { settings: null, removals: null, ready: null, evicted: null };
jest.mock('../repository/review-imagery.repository', () => ({
    readSettings: async () => mockRows.settings,
    writeSettings: async ({ maxBytes, lowWatermarkPercent, evictionOrder }) => { mockRows.settings = { max_bytes: maxBytes, low_watermark_percent: lowWatermarkPercent, eviction_order: evictionOrder }; },
    usage: async () => ({ thumbnail_bytes: 10, full_frame_bytes: 20 }),
    readyFilenames: async (kind) => mockRows.ready[kind],
    markFilesEvicted: async (kind, names) => { mockRows.evicted.push(...names.map((name) => `${kind} ${name}`)); return names.length; },
    markFileEvicted: async (kind, name) => { mockRows.evicted.push(`${kind} ${name}`); return 1; },
    referenceCount: async () => 0,
    touch: async () => {},
}));

jest.mock('../repository/file-server.repository', () => ({
    load: async () => ({ servers: [{ id: 1, from_env: true, name: 'File server', state: 'used', removals_server: mockRows.removals.server, removals_after: mockRows.removals.after }], groups: [], members: [], missed: new Map() }),
    update: async (id, { removals_server: server, removals_after: after }) => { mockRows.removals = { server, after }; },
}));

let held, pictures;
beforeEach(async () => {
    Object.assign(mockRows, { settings: { max_bytes: 1000, low_watermark_percent: 80, eviction_order: 'full_frames_first' }, removals: { server: null, after: 0 }, ready: { thumbnail: [], full_frame: [] }, evicted: [] });
    held = await fakeFileServer();
    held.use();
    jest.resetModules();
    pictures = require('../service/review-imagery-storage.service');
});
afterEach(async () => { await held.close(); });

describe('review pictures on the file server', () => {
    test('it is told the limit as the admin page has it, and again when that changes', async () => {
        await pictures.enforceLimit();
        expect(held.limits.get('review-pictures')).toEqual({ kinds: ['full-frames', 'thumbnails'], maxBytes: 1000, reduceToPercent: 80, takeFrom: 'listed-order' });
        await pictures.updateSettings({ maxBytes: 500, lowWatermarkPercent: 90, evictionOrder: 'oldest_first' }, null);
        expect(held.limits.get('review-pictures')).toMatchObject({ maxBytes: 500, reduceToPercent: 90, takeFrom: 'oldest-of-all' });
        await pictures.updateSettings({ maxBytes: 500, lowWatermarkPercent: 90, evictionOrder: 'thumbnails_first' }, null);
        expect(held.limits.get('review-pictures').kinds).toEqual(['thumbnails', 'full-frames']);
        const asked = held.asked.filter((a) => a === 'PUT /v1/limits/review-pictures').length;
        await pictures.enforceLimit();
        expect(held.asked.filter((a) => a === 'PUT /v1/limits/review-pictures')).toHaveLength(asked);
        held.limits.clear();                                 // it has been set up afresh
        await pictures.enforceLimit();
        expect(held.limits.has('review-pictures')).toBe(true);
    });

    test('pictures that went are recorded once each, and one made again since is not', async () => {
        for (const n of [1, 2, 3, 4]) await pictures.store('thumbnail', `t${n}.jpg`, Buffer.from('x'));
        await pictures.store('full_frame', 'f1.jpg', Buffer.from('x'));
        for (const n of [1, 2, 3]) held.rotate('thumbnails', `t${n}.jpg`);
        held.rotate('full-frames', 'f1.jpg');
        held.rotate('map-tiles', 'ocean/1/1/1.jpg');         // not a picture of an observation
        await pictures.store('thumbnail', 't2.jpg', Buffer.from('x'));
        expect((await pictures.enforceLimit()).evicted).toBe(3);
        expect(mockRows.evicted.sort()).toEqual(['full_frame f1.jpg', 'thumbnail t1.jpg', 'thumbnail t3.jpg']);
        expect(mockRows.removals).toEqual({ server: 'server-1', after: 5 });
        expect((await pictures.enforceLimit()).evicted).toBe(0);
    });

    test('with another file server, or one that has forgotten some, every picture is looked for', async () => {
        held.store('thumbnails', 'here.jpg', 'x');
        mockRows.ready = { thumbnail: ['here.jpg', 'gone.jpg'], full_frame: ['gone-too.jpg'] };
        mockRows.removals = { server: 'an older one', after: 9 };
        await pictures.enforceLimit();
        expect(mockRows.evicted.sort()).toEqual(['full_frame gone-too.jpg', 'thumbnail gone.jpg']);
        mockRows.evicted = [];
        held.complete = false;
        await pictures.enforceLimit();
        expect(mockRows.evicted).toHaveLength(2);
    });

    test('a limit changed while it is down is saved, and it is told when it is back', async () => {
        held.down = true;
        const answer = await pictures.updateSettings({ maxBytes: 700, lowWatermarkPercent: 90, evictionOrder: 'oldest_first' }, null);
        expect(answer).toMatchObject({ maxBytes: 700, eviction: null, onFileServer: true });
        held.down = false;
        await require('./support/fake-file-server').lookAgain();
        await pictures.enforceLimit();
        expect(held.limits.get('review-pictures').maxBytes).toBe(700);
    });

    test('a picture is not said to be gone because the file server is away', async () => {
        held.down = true;
        const res = { type() {}, setHeader() {}, removeHeader() {}, get: () => 'image/jpeg' };
        await expect(pictures.sendPicture('thumbnail', { observation_id: 1, filename: 'a.jpg', generation: 1 }, { headers: {} }, res)).rejects.toThrow('not answering');
        expect(mockRows.evicted).toEqual([]);
    });
});
