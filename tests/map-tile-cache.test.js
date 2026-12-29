/**
 * The Dive map's tiles, kept on the server (#393): fetched once, then served from disk to
 * everyone, with or without an internet connection. The tile servers are stood in for here.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-tiles-'));
process.env.MAP_TILE_STORAGE_DIR = dir;
delete process.env.MARP_FILES_URL;
// The limit, stood in for, so a test never changes the real setting.
let mockMaxBytes = 5 * 1024 ** 3;
jest.mock('../model', () => ({
    Sequelize: { QueryTypes: { SELECT: 'SELECT' } },
    sequelize: {
        query: async (sql, options = {}) => {
            if (/^UPDATE map_tile_settings/.test(sql)) { mockMaxBytes = options.replacements.maxBytes; return []; }
            return [{ max_bytes: mockMaxBytes, changed_at: null, changed_by_user_id: null }];
        },
    },
}));
// The test setup has already loaded the app, and this service with the real database: load it again.
jest.resetModules();
const tiles = require('../service/map-tile-cache.service');

const realFetch = global.fetch;
let calls = 0;
const serve = (type, status = 200) => { global.fetch = async () => { calls++; return new Response(Buffer.from('tile'), { status, headers: { 'content-type': type } }); }; };
const offline = () => { global.fetch = async () => { calls++; throw new Error('no internet'); }; };

afterAll(() => { global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { calls = 0; });

describe('map tiles kept on the server (#393)', () => {
    test('a tile is fetched once, then served from disk without asking again, offline too', async () => {
        serve('image/jpeg');
        const first = await tiles.tile('ocean', 4, 3, 6);
        expect(calls).toBe(1);
        expect(fs.readFileSync(first.file, 'utf8')).toBe('tile');
        offline(); calls = 0;
        const again = await tiles.tile('ocean', 4, 3, 6);
        expect(again.file).toBe(first.file);
        expect(calls).toBe(0);
    });

    test('an error page is never kept in a tile\'s place', async () => {
        serve('text/html', 200);
        await expect(tiles.tile('osm', 3, 1, 1)).rejects.toThrow();
        serve('image/png', 503);
        await expect(tiles.tile('osm', 3, 1, 1)).rejects.toThrow();
        expect(fs.existsSync(path.join(dir, 'osm', '3', '1', '1.png'))).toBe(false);
    });

    test('no such layer, a tile off the map, or closer than the layer goes is nothing', async () => {
        expect(await tiles.tile('nope', 1, 0, 0)).toBeNull();
        expect(await tiles.tile('ocean', 2, 4, 0)).toBeNull();
        expect(await tiles.tile('ocean', 14, 0, 0)).toBeNull();
        expect(calls).toBe(0);
    });

    test('past the limit, the oldest tiles go until they use 90% of it; a lowered limit applies at once', async () => {
        // Ten tiles of 100 MiB stood in by size alone: sparse files, each a day older than the next.
        fs.rmSync(dir, { recursive: true, force: true });
        const MiB = 1024 * 1024;
        const files = [];
        for (let i = 0; i < 10; i++) {
            const file = path.join(dir, 'osm', '5', String(i), '0.png');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.closeSync(fs.openSync(file, 'w'));
            fs.truncateSync(file, 100 * MiB);
            const when = new Date(Date.now() - (10 - i) * 864e5);
            fs.utimesSync(file, when, when);
            files.push(file);
        }
        const answer = await tiles.updateSettings(500 * MiB, null);
        // 1000 MiB down to at most 450: the six oldest go, the four newest stay.
        expect(answer.eviction).toEqual({ evicted: 6, bytesFreed: 600 * MiB });
        expect(files.map((f) => fs.existsSync(f))).toEqual([false, false, false, false, false, false, true, true, true, true]);
        expect(answer.totalBytes).toBe(400 * MiB);
        expect(answer.tiles).toBe(4);
        expect(answer.maxBytes).toBe(500 * MiB);
    });

    test('refuses a limit that is not one', async () => {
        await expect(tiles.updateSettings(1024, null)).rejects.toThrow(TypeError);
        await expect(tiles.updateSettings(NaN, null)).rejects.toThrow(TypeError);
    });
});
