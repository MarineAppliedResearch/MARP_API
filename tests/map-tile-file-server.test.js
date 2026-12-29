/**
 * Map tiles kept on the MARP File Server (MARP#40). The file server and the tile servers are
 * stood in for here; the file server's own repository tests the real one.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-tiles-'));
process.env.MAP_TILE_STORAGE_DIR = dir;
let mockMaxBytes = 5 * 1024 ** 3;
let mockPublicUrl = null;
jest.mock('../model', () => ({
    Sequelize: { QueryTypes: { SELECT: 'SELECT' } },
    sequelize: {
        query: async (sql, options = {}) => {
            if (/^UPDATE map_tile_settings/.test(sql)) { mockMaxBytes = options.replacements.maxBytes; return []; }
            if (/^UPDATE file_server_settings/.test(sql)) { mockPublicUrl = options.replacements.publicUrl; return []; }
            if (/file_server_settings/.test(sql)) return [{ public_url: mockPublicUrl }];
            return [{ max_bytes: mockMaxBytes, changed_at: null, changed_by_user_id: null }];
        },
    },
}));

const KEY = 'k'.repeat(40);
const held = { kinds: new Map(), files: new Map(), down: false, keys: new Set() };
const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    held.keys.add(req.headers['x-marp-files-key']);
    if (held.down) return req.socket.destroy();
    if (held.hangUpOnce && req.socket.used) { held.hangUpOnce = false; return req.socket.destroy(); }
    req.socket.used = true;
    const answer = (status, body = {}, headers = {}) => res.writeHead(status, headers).end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const [, , area, kind, ...rest] = req.url.split('/');
    if (area === 'status') return answer(200, { version: '1', startedAt: 'x', storage: { state: 'running' }, disk: { freeBytes: 5 } });
    if (area === 'kinds' && req.method === 'PUT') { held.kinds.set(kind, JSON.parse(Buffer.concat(chunks))); return answer(200, { removed: { files: 3, bytes: 30 } }); }
    if (area === 'kinds') return answer(200, { kinds: [...held.kinds].map(([name]) => ({ name, files: held.files.size, bytes: 4 * held.files.size })) });
    if (!held.kinds.has(kind)) return answer(404, { error: { code: 'NO_SUCH_KIND', message: 'No.' } });
    const name = rest.join('/');
    if (req.method === 'PUT') { held.files.set(name, { bytes: Buffer.concat(chunks), type: req.headers['content-type'], at: new Date() }); return answer(201); }
    const file = held.files.get(name);
    if (!file) return answer(404, { error: { code: 'NOT_FOUND', message: 'No.' } });
    return answer(200, file.bytes, { 'last-modified': file.at.toUTCString() });
});

let tiles, fileServer;
const realFetch = global.fetch;
let calls = 0;
const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); };

beforeAll(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); });
afterAll(async () => {
    global.fetch = realFetch;
    delete process.env.MARP_FILES_URL; delete process.env.MARP_FILES_KEY; delete process.env.MAP_TILE_STORAGE_DIR;
    server.closeAllConnections(); await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
    held.kinds.clear(); held.files.clear(); held.down = false; held.hangUpOnce = false; held.keys.clear();
    mockMaxBytes = 5 * 1024 ** 3; mockPublicUrl = null; calls = 0;
    process.env.MARP_FILES_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.MARP_FILES_KEY = KEY;
    global.fetch = async () => { calls++; return new Response(Buffer.from('tile'), { status: 200, headers: { 'content-type': 'image/jpeg' } }); };
    jest.resetModules();
    tiles = require('../service/map-tile-cache.service');
    fileServer = require('../service/file-server.service');
});

describe('map tiles on the file server (MARP#40)', () => {
    test('a tile is kept there with the limit set here, served from there after, and never on this disk', async () => {
        expect((await tiles.tile('ocean', 4, 3, 6)).bytes.toString()).toBe('tile');
        expect(held.kinds.get('map-tiles')).toEqual({ workersMayWrite: false, maxBytes: 5 * 1024 ** 3 });
        expect(held.files.get('ocean/4/3/6.jpg').type).toBe('image/jpeg');
        expect([...held.keys]).toEqual([KEY]);
        const again = await tiles.tile('ocean', 4, 3, 6);
        expect(again).toEqual({ bytes: Buffer.from('tile'), type: 'jpeg' });
        expect(calls).toBe(1);
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('the map still draws while the file server is down, and keeps nothing on this disk', async () => {
        held.down = true;
        expect((await tiles.tile('ocean', 4, 3, 6)).bytes.toString()).toBe('tile');
        expect((await tiles.status()).totalBytes).toBeNull();
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('a connection it closed for being idle is not mistaken for it being down', async () => {
        await tiles.tile('ocean', 4, 3, 6);
        held.hangUpOnce = true;
        expect((await tiles.status()).tiles).toBe(1);
        expect(held.hangUpOnce).toBe(false);
    });

    test('a file server set up afresh is told the limit again', async () => {
        await tiles.tile('ocean', 4, 3, 6);
        held.kinds.clear(); held.files.clear();
        await tiles.tile('ocean', 4, 3, 7);
        expect(held.kinds.has('map-tiles')).toBe(true);
        expect(held.files.has('ocean/4/3/7.jpg')).toBe(true);
    });

    test('a changed limit is passed on, and what was removed is reported', async () => {
        const answer = await tiles.updateSettings(200 * 1024 * 1024, null);
        expect(held.kinds.get('map-tiles').maxBytes).toBe(200 * 1024 * 1024);
        expect(answer.eviction).toEqual({ evicted: 3, bytesFreed: 30 });
        expect(answer.onFileServer).toBe(true);
    });

    test('a limit changed while it is down is saved, and passed on when it is back', async () => {
        held.down = true;
        const answer = await tiles.updateSettings(200 * 1024 * 1024, null);
        expect(answer).toMatchObject({ eviction: null, maxBytes: 200 * 1024 * 1024, tiles: null });
        held.down = false;
        await fileServer.status();                           // the admin page looking
        await tiles.status();
        expect(held.kinds.get('map-tiles').maxBytes).toBe(200 * 1024 * 1024);
    });

    test('an old tile is served, and fetched again behind it', async () => {
        await tiles.tile('ocean', 4, 3, 6);
        held.files.get('ocean/4/3/6.jpg').at = new Date(Date.now() - 61 * 864e5);
        global.fetch = async () => { calls++; return new Response(Buffer.from('newer'), { status: 200, headers: { 'content-type': 'image/jpeg' } }); };
        expect((await tiles.tile('ocean', 4, 3, 6)).bytes.toString()).toBe('tile');
        await until(() => held.files.get('ocean/4/3/6.jpg').bytes.toString() === 'newer');
        expect(held.files.get('ocean/4/3/6.jpg').bytes.toString()).toBe('newer');
    });

    test('with a public address, a browser is sent there and a program is not', async () => {
        await fileServer.setPublicUrl('https://files.example.org:3100/', null);
        // Not kept yet: it is fetched, and served from here this once.
        expect((await tiles.tile('ocean', 4, 3, 6, { mayRedirect: true })).bytes.toString()).toBe('tile');
        expect(await tiles.tile('ocean', 4, 3, 6, { mayRedirect: true })).toEqual({ redirect: 'https://files.example.org:3100/v1/files/map-tiles/ocean/4/3/6.jpg', type: 'jpeg' });
        expect((await tiles.tile('ocean', 4, 3, 6)).bytes.toString()).toBe('tile');
        await fileServer.setPublicUrl(null, null);
        expect((await tiles.tile('ocean', 4, 3, 6, { mayRedirect: true })).bytes.toString()).toBe('tile');
    });

    test('refuses a public address that is not private, or not only an address', async () => {
        for (const bad of ['files.example.org', 'http://files.example.org', 'https://a:b@files.example.org', 'https://files.example.org/x', 'https://files.example.org/?a']) {
            await expect(fileServer.setPublicUrl(bad, null)).rejects.toThrow(TypeError);
        }
    });

    test('says what state it is in, never the key', async () => {
        const up = await fileServer.status();
        expect(up).toMatchObject({ setUp: true, answering: true, version: '1', disk: { freeBytes: 5 } });
        expect(JSON.stringify(up)).not.toContain(KEY);
        held.down = true;
        expect(await fileServer.status()).toMatchObject({ setUp: true, answering: false });
        delete process.env.MARP_FILES_URL;
        expect(await fileServer.status()).toMatchObject({ setUp: false, answering: false });
    });
});
