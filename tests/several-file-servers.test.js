/**
 * Several file servers at once (MARP#40): joining, spreading, mirroring, one being away, and moving
 * files when the arrangement changes. The file servers are stood in for; the database is real.
 */

'use strict';

process.env.FILE_SERVERS_SECRET = 'a secret for these tests';

const request = require('supertest');
const { fakeFileServer, sha256 } = require('./support/fake-file-server');
const tables = require('./support/file-server-tables');

let app, db, files, fileServer, joining, mover, repository;
let a, b;

const row = async (id) => repository.get(id);
const wipe = async () => {
    await tables.start();
    await fileServer.ready(true);
};
/** Everything a file server says when it joins. */
const about = (held, more = {}) => ({ server_id: held.id, area: held.area, key: held.key, name: held.id, version: '1', port: Number(new URL(held.url).port), secure: false, address: '127.0.0.1', disk: { total_bytes: 1000e9, free_bytes: 500e9, keep_free_bytes: 1e9 }, storage_state: 'running', ...more });
const join = async (held, more) => (await request(app).post('/api/v2/file-servers/join').send(about(held, more)));
const idOf = async (held) => (await repository.byArea(held.id, held.area)).id;
const useBoth = async () => { for (const held of [a, b]) { await join(held); await joining.use(await idOf(held), null); } return [await idOf(a), await idOf(b)]; };
/** The background work, until there is none. */
async function settle() {
    for (let i = 0; i < 10; i += 1) {
        await mover.run();
        const { groups, servers } = await fileServer.ready(true);
        if (![...groups.values()].some((g) => g.members.some((m) => m.task)) && ![...servers.values()].some((s) => s.missed)) return;
    }
    throw new Error('The background work did not finish.');
}
const back = async (held) => { held.down = false; for (const s of (await fileServer.ready(true)).servers.values()) if (s.client) s.client.downUntil = 0; };

beforeAll(async () => {
    process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = '';
    app = require('../app');
    db = require('../model');
    files = require('../service/stored-files');
    fileServer = require('../service/file-server.service');
    joining = require('../service/file-servers/joining.service');
    mover = require('../service/file-servers/mover');
    repository = require('../repository/file-server.repository');
    await tables.remember();
});
beforeEach(async () => { await wipe(); [a, b] = [await fakeFileServer('server-a'), await fakeFileServer('server-b')]; });
afterEach(async () => { await a.close(); await b.close(); });
afterAll(() => tables.putBack());

const N = Array.from({ length: 30 }, (_, i) => `dive/${String(i).padStart(2, '0')}.raw`);
const putAll = () => Promise.all(N.map((name) => files.put('raw-files', name, Buffer.from(`file ${name}`))));
const onEach = (kind = 'raw-files') => [a.names(kind), b.names(kind)];

test('every kind of file MARP stores belongs to a group, so it is moved and shown with the rest', () => {
    const { GROUPS } = require('../service/file-servers/groups');
    // Map tiles are stored by their own service.
    expect(Object.values(GROUPS).flatMap((g) => g.kinds).sort()).toEqual([...Object.keys(files.KINDS), 'map-tiles'].sort());
});

describe('joining, as a GPU worker does', () => {
    test('it needs no code, waits, and is not contacted or used until an administrator says so', async () => {
        const res = await join(a);
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ state: 'waiting', heartbeat_seconds: 10 });
        expect(a.asked).toEqual([]);
        expect(fileServer.isSetUp()).toBe(false);
        const beat = await request(app).post('/api/v2/file-servers/heartbeat').set('Authorization', `Bearer ${res.body.credential}`).send(about(a));
        expect(beat.body.state).toBe('waiting');

        await joining.use(await idOf(a), null);
        expect(fileServer.isSetUp()).toBe(true);
        await files.put('raw-files', 'one.raw', Buffer.from('x'));
        expect(a.names('raw-files')).toEqual(['one.raw']);
    });

    test('its key is never stored as it is, nor shown', async () => {
        await join(a);
        await joining.use(await idOf(a), null);
        expect(JSON.stringify(await row(await idOf(a)))).not.toContain(a.key);
        expect(JSON.stringify(await joining.overview())).not.toContain(a.key);
    });

    test('nobody can take the place of one in use, and one that lost its credential comes back', async () => {
        const first = await join(a);
        await joining.use(await idOf(a), null);
        expect((await join(a, { key: 'x'.repeat(40) })).status).toBe(409);
        const again = await join(a);
        expect([again.status, again.body.state]).toEqual([201, 'used']);
        const beat = (credential) => request(app).post('/api/v2/file-servers/heartbeat').set('Authorization', `Bearer ${credential}`).send(about(a));
        expect((await beat(first.body.credential)).status).toBe(401);
        expect((await beat(again.body.credential)).status).toBe(200);
    });

    test('one that is removed stays removed, and can be let back', async () => {
        const { credential } = (await join(a)).body;
        const id = await idOf(a);
        await joining.remove(id, null);
        const beat = () => request(app).post('/api/v2/file-servers/heartbeat').set('Authorization', `Bearer ${credential}`).send(about(a));
        expect((await beat()).status).toBe(410);
        expect((await join(a)).body.state).toBe('removed');
        await joining.allowBack(id, null);
        expect((await row(id)).state).toBe('waiting');
    });

    test('one that MARP cannot reach, or that is somebody else, is not used', async () => {
        await join(a, { port: 1 });
        await expect(joining.use(await idOf(a), null)).rejects.toMatchObject({ status: 409 });
        await join(a);
        a.id = 'somebody else';
        await expect(joining.use((await repository.byArea('server-a', 'area-of-server-a')).id, null)).rejects.toMatchObject({ status: 409 });
    });

    test('it follows the server to a new address, unless an administrator set one', async () => {
        const { credential } = (await join(a)).body;
        const id = await idOf(a);
        const beat = (port) => request(app).post('/api/v2/file-servers/heartbeat').set('Authorization', `Bearer ${credential}`).send(about(a, { port }));
        await beat(4000);
        expect((await row(id)).address).toBe('http://127.0.0.1:4000');
        await joining.change(id, { address: a.url }, null);
        await beat(5000);
        expect((await row(id)).address).toBe(a.url);
    });

    test('where browsers reach it has to be private, and only an address', async () => {
        await join(a);
        const id = await idOf(a);
        for (const bad of ['files.example.org', 'http://files.example.org', 'https://a:b@files.example.org', 'https://files.example.org/x', 'https://files.example.org/?a']) await expect(joining.change(id, { publicUrl: bad }, null)).rejects.toMatchObject({ status: 400 });
        await joining.use(id, null);
        await joining.change(id, { publicUrl: 'https://files.example.org:3100/' }, null);
        await files.put('raw-files', 'one.raw', Buffer.from('x'));
        // Which MARP the sign-in is for goes with it, as the file server may work for several.
        expect((await fileServer.direct('raw-files', 'one.raw')).url).toBe('https://files.example.org:3100/v1/files/raw-files/one.raw?marp=area-of-server-a');
        expect(await fileServer.direct('raw-files', 'none.raw')).toBeNull();
    });

    test('the page says how each is, and one that is down is said to be', async () => {
        await useBoth();
        b.down = true;
        const { servers, groups } = await joining.overview();
        expect(servers.map((s) => [s.name, s.state, s.answering])).toEqual([['server-a', 'used', true], ['server-b', 'used', false]]);
        expect(servers[0]).toMatchObject({ phoneHome: true, manages: true, disk: { freeBytes: 500e9 } });
        expect(groups.find((g) => g.name === 'raw-files')).toMatchObject({ mode: 'spread', members: [{ task: null }, { task: null }] });
    });

    test('the pages are for administrators, and joining refuses nonsense', async () => {
        expect((await request(app).get('/api/v2/admin/file-servers')).status).toBe(401);
        expect((await request(app).post('/api/v2/file-servers/heartbeat').send({})).status).toBe(401);
        for (const bad of [{ key: 'short' }, { port: 0 }, { address: 'http://x/y' }, { server_id: null }]) expect((await join(a, bad)).status).toBe(400);
    });

    test('the one in .env is recognised when it joins, and goes on being used', async () => {
        a.use();
        try {
            await files.put('raw-files', 'before.raw', Buffer.from('x'));
            expect((await join(a)).body.state).toBe('used');
            const rows = [...(await fileServer.ready(true)).servers.values()];
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ from_env: true, area: a.area });
            expect((await files.read('raw-files', 'before.raw')).toString()).toBe('x');
        } finally {
            process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = '';
            await db.sequelize.query('UPDATE file_servers SET server_uid = NULL, area = NULL, service_token_id = NULL WHERE from_env');
        }
    });
});

describe('spread over two', () => {
    beforeEach(useBoth);

    test('each file is on one of them, found wherever it is, and removed from there', async () => {
        await putAll();
        const [onA, onB] = onEach();
        expect([...onA, ...onB].sort()).toEqual(N);
        expect(onA.length && onB.length).toBeTruthy();
        for (const name of N) expect((await files.read('raw-files', name)).toString()).toBe(`file ${name}`);
        expect(await files.missing('raw-files', [...N, 'not there'])).toEqual(['not there']);
        await files.remove('raw-files', N[0]);
        expect(await files.has('raw-files', N[0])).toBe(false);
        await files.removeFolder('raw-files', 'dive');
        expect(onEach()).toEqual([[], []]);
    });

    test('a file stored again replaces the one there is, even with more room elsewhere', async () => {
        b.store('raw-files', 'same.raw', 'old');
        await db.sequelize.query("UPDATE file_servers SET disk_free_bytes = 900000000000 WHERE name = 'server-a'");
        await fileServer.ready(true);
        await files.put('raw-files', 'same.raw', Buffer.from('new'));
        expect(onEach()).toEqual([[], ['same.raw']]);
        expect((await files.read('raw-files', 'same.raw')).toString()).toBe('new');
    });

    test('new files go where there is room, and past one that is full', async () => {
        await db.sequelize.query("UPDATE file_servers SET disk_free_bytes = 5 WHERE name = 'server-a'");
        await fileServer.ready(true);
        await files.put('raw-files', '1', Buffer.from('x'));
        expect(onEach()).toEqual([[], ['1']]);
        b.full = true;
        await files.put('raw-files', '2', Buffer.from('x'));
        expect(onEach()).toEqual([['2'], ['1']]);
    });

    test('with one away, new files are kept on the other, and a file only it has is not said to be missing', async () => {
        b.store('raw-files', 'on-b.raw', 'x');
        b.down = true;
        await files.put('raw-files', 'new.raw', Buffer.from('x'));
        expect(a.names('raw-files')).toEqual(['new.raw']);
        await expect(files.read('raw-files', 'on-b.raw')).rejects.toThrow('not answering');
        expect(await files.has('raw-files', 'new.raw')).toBe(true);
    });

    test('an old version on a server that was away is never served, and goes when it is back', async () => {
        b.store('raw-files', 'same.raw', 'old');
        b.down = true;
        await files.put('raw-files', 'same.raw', Buffer.from('new'));
        await back(b);
        for (let i = 0; i < 5; i += 1) expect((await files.read('raw-files', 'same.raw')).toString()).toBe('new');
        await settle();
        expect(onEach()).toEqual([['same.raw'], []]);
    });

    test('a limit is for both together, by the size of their disks', async () => {
        await db.sequelize.query("UPDATE file_servers SET disk_total_bytes = 3000000000000 WHERE name = 'server-b'");
        await fileServer.ready(true);
        await fileServer.setKind('map-tiles', { workersMayWrite: false, maxBytes: 4000 });
        expect([a.kinds.get('map-tiles').maxBytes, b.kinds.get('map-tiles').maxBytes]).toEqual([1000, 3000]);
    });

    test('a server new to a limit takes only what the others have not used, so nothing is deleted for it', async () => {
        a.store('map-tiles', 'tile', Buffer.alloc(3000));
        await fileServer.setKind('map-tiles', { workersMayWrite: false, maxBytes: 4000 });
        expect([a.kinds.get('map-tiles').maxBytes, b.kinds.get('map-tiles').maxBytes]).toEqual([3500, 500]);
        // All used: the new one gets a little all the same, or it would never be used.
        a.store('map-tiles', 'another', Buffer.alloc(1000));
        await fileServer.setKind('map-tiles', { workersMayWrite: false, maxBytes: 4000 });
        expect(b.kinds.get('map-tiles').maxBytes).toBeGreaterThan(150);
        expect(a.kinds.get('map-tiles').maxBytes + b.kinds.get('map-tiles').maxBytes).toBeLessThanOrEqual(4000);
    });
});

describe('mirrored on two', () => {
    let ids;
    beforeEach(async () => { ids = await useBoth(); await joining.arrange('raw-files', { mode: 'mirror', servers: ids }, null); await settle(); });

    test('each file is on both, both are read from, and one is enough', async () => {
        await putAll();
        expect(onEach()).toEqual([N, N]);
        a.asked.length = 0; b.asked.length = 0;
        for (const name of N) await files.read('raw-files', name);
        expect(a.asked.length).toBeGreaterThan(3);
        expect(b.asked.length).toBeGreaterThan(3);
        a.down = true;
        for (const name of N) expect((await files.read('raw-files', name)).toString()).toBe(`file ${name}`);
    });

    test('one that was away is brought up to date, with what was stored, replaced and deleted', async () => {
        await putAll();
        b.down = true;
        await files.put('raw-files', 'new.raw', Buffer.from('new'));
        await files.put('raw-files', N[1], Buffer.from('changed'));
        await files.remove('raw-files', N[2]);
        await back(b);
        // Until it has caught up, it is not believed about those files.
        for (let i = 0; i < 6; i += 1) {
            expect((await files.read('raw-files', N[1])).toString()).toBe('changed');
            expect(await files.has('raw-files', N[2])).toBe(false);
        }
        await settle();
        const wanted = [...N.filter((n) => n !== N[2]), 'new.raw'].sort();
        expect(onEach()).toEqual([wanted, wanted]);
        expect(b.file('raw-files', N[1]).bytes.toString()).toBe('changed');
    });

    test('a folder removed while one was away does not come back, and a file put in it since does stay', async () => {
        await putAll();
        b.down = true;
        await files.removeFolder('raw-files', 'dive');
        await files.put('raw-files', 'dive/since.raw', Buffer.from('since'));
        await back(b);
        expect(await files.has('raw-files', N[3])).toBe(false);
        await settle();
        expect(onEach()).toEqual([['dive/since.raw'], ['dive/since.raw']]);
    });

    test('with both away nothing is said to be stored', async () => {
        a.down = true; b.down = true;
        await expect(files.put('raw-files', 'x', Buffer.from('x'))).rejects.toThrow('not answering');
        await expect(files.remove('raw-files', 'x')).rejects.toThrow('not answering');
    });

    test('raw files on two servers count as having a second copy', async () => {
        expect(await fileServer.safety('raw-files')).toMatchObject({ safe: true, mirrored: true });
        b.down = true;
        await fileServer.find('raw-files', 'x').catch(() => {});
        await files.put('raw-files', 'x', Buffer.from('x'));
        await fileServer.ready(true);
        expect(await fileServer.safety('raw-files')).toMatchObject({ safe: false });
    });

    test('a limit is the whole of it for each', async () => {
        await joining.arrange('map-tiles', { mode: 'mirror', servers: ids }, null);
        await fileServer.setKind('map-tiles', { workersMayWrite: false, maxBytes: 4000 });
        expect([a.kinds.get('map-tiles').maxBytes, b.kinds.get('map-tiles').maxBytes]).toEqual([4000, 4000]);
    });
});

describe('changing the arrangement', () => {
    let ids;
    beforeEach(async () => { ids = await useBoth(); a.page = b.page = 7; await putAll(); });
    const contents = () => { for (const held of [a, b]) for (const name of held.names('raw-files')) expect(held.file('raw-files', name).bytes.toString()).toBe(`file ${name}`); };

    test('spread to mirror fills both, and back again leaves each file once', async () => {
        await joining.arrange('raw-files', { mode: 'mirror', servers: ids }, null);
        for (const name of N) expect(await files.has('raw-files', name)).toBe(true);
        await settle();
        expect(onEach()).toEqual([N, N]);
        contents();
        await joining.arrange('raw-files', { mode: 'spread', servers: ids }, null);
        await settle();
        const [onA, onB] = onEach();
        expect([...onA, ...onB].sort()).toEqual(N);
        expect(Math.min(onA.length, onB.length)).toBeGreaterThan(5);
    });

    test('a server is emptied onto the other, with every file there throughout, and can then be removed', async () => {
        await expect(joining.remove(ids[0], null)).rejects.toMatchObject({ status: 409 });
        await joining.empty(ids[0], null);
        await files.put('raw-files', 'during.raw', Buffer.from('file during.raw'));
        expect(await files.missing('raw-files', N)).toEqual([]);
        await settle();
        expect(onEach()).toEqual([[], [...N, 'during.raw'].sort()]);
        contents();
        await joining.remove(ids[0], null);
        expect((await row(ids[0])).state).toBe('removed');
        await expect(joining.empty(ids[1], null)).rejects.toMatchObject({ status: 409 });
    });

    test('nothing is moved while a server is away, and it carries on after', async () => {
        await joining.arrange('raw-files', { mode: 'mirror', servers: ids }, null);
        const before = a.names('raw-files');
        b.down = true;
        await files.read('raw-files', b.names('raw-files')[0]).catch(() => {});
        await mover.run();
        expect(a.names('raw-files')).toEqual(before);
        await back(b);
        await settle();
        expect(onEach()).toEqual([N, N]);
    });

    test('a file damaged on the way is not counted as moved', async () => {
        const [name] = a.names('raw-files');
        a.file('raw-files', name).shown = sha256('something else');
        await joining.empty(ids[0], null);
        const said = jest.spyOn(console, 'error').mockImplementation(() => {});
        await mover.run();
        said.mockRestore();
        expect(a.names('raw-files')).toContain(name);
    });

    test('what is asked for has to make sense', async () => {
        for (const bad of [{ mode: 'both', servers: ids }, { mode: 'spread', servers: [] }, { mode: 'spread', servers: [ids[0], ids[0]] }, { mode: 'spread', servers: [999999] }]) await expect(joining.arrange('raw-files', bad, null)).rejects.toMatchObject({ status: 400 });
        await expect(joining.arrange('nothing', { mode: 'spread', servers: ids }, null)).rejects.toMatchObject({ status: 404 });
    });
});
