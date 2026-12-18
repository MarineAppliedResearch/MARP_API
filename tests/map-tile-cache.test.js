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
});
