/**
 * File servers keeping themselves up to date from the copy MARP carries (MARP#40). They are
 * stood in for; the copy and the database are real.
 */

'use strict';

process.env.FILE_SERVERS_SECRET = 'a secret for these tests';

const crypto = require('crypto');
const request = require('supertest');
const { fakeFileServer } = require('./support/fake-file-server');
const tables = require('./support/file-server-tables');
const { files: LISTED, commit: COMMIT, release: RELEASE } = require('../vendor/marp-file-server.json');

let app, fileServer, joining, repository, updates, a, b;
const OLD = { commit: 'a'.repeat(40), release: 1, update_state: 'current', update_reason: null };
const about = (held, more = {}) => ({ server_id: held.id, area: held.area, key: held.key, name: held.id, version: '1', port: Number(new URL(held.url).port), secure: false, address: '127.0.0.1', disk: { total_bytes: 1000e9, free_bytes: 500e9, keep_free_bytes: 1e9 }, storage_state: 'running', ...OLD, ...more });
const inUse = async (held) => {
    const { body } = await request(app).post('/api/v2/file-servers/join').send(about(held));
    held.credential = body.credential;
    await joining.use((await repository.byArea(held.id, held.area)).id, null);
};
const phone = async (held, more) => (await request(app).post('/api/v2/file-servers/heartbeat').set('authorization', `Bearer ${held.credential}`).send(about(held, more)).expect(200)).body;
const DONE = { commit: COMMIT, release: RELEASE };

beforeAll(async () => {
    process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = '';
    app = require('../app');
    fileServer = require('../service/file-server.service');
    joining = require('../service/file-servers/joining.service');
    repository = require('../repository/file-server.repository');
    updates = require('../service/file-servers/updates');
    await tables.remember();
});
beforeEach(async () => {
    await tables.start(); await fileServer.ready(true);
    [a, b] = [await fakeFileServer('server-a'), await fakeFileServer('server-b')];
    await inUse(a); await inUse(b);
});
afterEach(async () => { await phone(a, DONE); await phone(b, DONE); await a.close(); await b.close(); });
afterAll(() => tables.putBack());

test('one with an older version is told of the one MARP carries, and one that has it is not', async () => {
    expect((await phone(a)).program).toEqual({ commit: COMMIT, release: RELEASE });
    expect((await phone(a, DONE)).program).toBeUndefined();
    expect((await phone(a, { release: RELEASE + 1 })).program).toBeUndefined();        // never back to an older one
});

test('one that cannot change by itself, or says nothing of it, is left alone', async () => {
    expect((await phone(a, { update_state: 'by hand' })).program).toBeUndefined();
    expect((await phone(a, { commit: undefined, release: undefined, update_state: undefined })).program).toBeUndefined();
});

test('they take turns, so that two with the same files are never away together', async () => {
    expect((await phone(a)).program).toBeDefined();
    expect((await phone(b)).program).toBeUndefined();
    await phone(a, { update_state: 'restarting' });
    expect((await phone(b)).program).toBeUndefined();
    await phone(a, DONE);
    expect((await phone(b)).program).toBeDefined();
});

test('one that could not change does not hold up the other, and the page says why', async () => {
    await phone(a);
    await phone(a, { update_state: 'failed', update_reason: 'it did not start in time' });
    expect((await phone(b)).program).toBeDefined();
    const { servers } = await joining.overview();
    expect(servers.find((s) => s.name === 'server-a').update).toEqual({ state: 'failed', reason: 'it did not start in time', behind: true });
});

test('it gets the list and every file with its own credential, and nobody else does', async () => {
    const get = (path, credential) => { const r = request(app).get(`/api/v2/file-servers/program${path}`); return credential ? r.set('authorization', `Bearer ${credential}`) : r; };
    const { body } = await get('', a.credential).expect(200);
    expect(body).toMatchObject({ commit: COMMIT, release: RELEASE });
    expect(Object.fromEntries(body.files.map((f) => [f.path, f.sha256]))).toEqual(LISTED);
    const main = body.files.find((f) => f.path === 'src/main.js');
    const file = await get(`/${main.sha256}`, a.credential).buffer(true).parse((res, done) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => done(null, Buffer.concat(c))); }).expect(200);
    expect([file.body.length, crypto.createHash('sha256').update(file.body).digest('hex')]).toEqual([main.size, main.sha256]);
    await get(`/${'0'.repeat(64)}`, a.credential).expect(404);
    await get('').expect(401);
    const waiting = await fakeFileServer('server-c');
    const { body: joined } = await request(app).post('/api/v2/file-servers/join').send(about(waiting));
    await get('', joined.credential).expect(403);
    await waiting.close();
});

test('what is asked of one that is restarting waits until it is back', async () => {
    const { groups } = await fileServer.ready(true);
    await joining.arrange('models', { mode: 'spread', servers: [(await repository.byArea(a.id, a.area)).id] }, null);
    expect(groups.size).toBeGreaterThan(0);
    const files = require('../service/stored-files');
    await files.put('models', 'one', Buffer.from('weights'));
    await phone(a, { update_state: 'restarting' });
    a.down = true;
    let got = null;
    const reading = files.read('models', 'one').then((bytes) => { got = bytes.toString(); });
    await new Promise((done) => setTimeout(done, 300));
    expect(got).toBeNull();
    a.down = false;
    await phone(a, DONE);
    await reading;
    expect(got).toBe('weights');
    expect(await updates.whenBack((await repository.byArea(a.id, a.area)).id)).toBe(false);
});
