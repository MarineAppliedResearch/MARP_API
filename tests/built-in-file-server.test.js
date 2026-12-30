/**
 * MARP's own file server (MARP#40): starting and watching it, with a stand-in for its program,
 * and when it is used, with stand-ins for the servers. The database is real.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeFileServer } = require('./support/fake-file-server');
const tables = require('./support/file-server-tables');

process.env.FILE_SERVERS_SECRET = 'a secret for these tests';
const until = async (what, ready) => { for (let i = 0; i < 200; i += 1) { if (await ready()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`Gave up waiting for ${what}.`); };

describe('its program', () => {
    const supported = ['win32-x64', 'linux-x64'].includes(`${process.platform}-${process.arch}`);
    let dir, builtIn, said;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-built-in-'));
        Object.assign(process.env, { MARP_FILES_BUILT_IN: 'yes', MARP_FILES_BUILT_IN_DIR: dir, MARP_FILES_PROGRAM: path.join(__dirname, 'support', 'fake-built-in') });
        said = jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.resetModules();
        builtIn = require('../service/file-servers/built-in');
    });
    afterEach(async () => {
        await builtIn.stop();
        said.mockRestore();
        process.env.MARP_FILES_BUILT_IN = 'no';
        delete process.env.MARP_FILES_BUILT_IN_DIR; delete process.env.MARP_FILES_PROGRAM;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const ask = async (at = '/') => { const { url, key } = builtIn.connection(); return (await fetch(url + at, { headers: { 'x-marp-files-key': key } })).json(); };

    (supported ? test : test.skip)('it is started for this computer only, with a key of its own, and kept the same after', async () => {
        expect(builtIn.connection()).toBeNull();
        expect(await builtIn.start()).toBe(true);
        const answer = await ask();
        expect(answer.key).toBe(true);
        expect(answer.settings).toMatchObject({ MARP_FILES_DATA: dir, MARP_FILES_NAME: 'This MARP' });
        expect(answer.settings.MARP_FILES_HOST).toBeUndefined();         // so it stays on this computer
        const first = builtIn.connection();
        await builtIn.stop();
        await expect(ask()).rejects.toThrow();
        await builtIn.start();
        expect(builtIn.connection()).toEqual(first);
    });

    (supported ? test : test.skip)('it is started again when it fails or stops by itself, and requests wait for it', async () => {
        fs.writeFileSync(path.join(dir, 'fail.txt'), '1');
        expect(await builtIn.start()).toBe(false);
        expect(builtIn.status()).toEqual({ state: 'failed', problem: 'not yet' });
        await until('another try', () => builtIn.status().state === 'running');
        await ask('/crash').catch(() => {});
        await until('it to be seen', () => builtIn.status().state !== 'running');
        await until('it to be started again', () => builtIn.status().state === 'running');
        expect((await ask()).key).toBe(true);
    });

    test('it can be turned off, and says why it cannot run', () => {
        process.env.MARP_FILES_BUILT_IN = 'no';
        expect(builtIn.program().reason).toMatch(/turned off/);
        process.env.MARP_FILES_BUILT_IN = 'yes';
        process.env.MARP_FILES_PROGRAM = dir;
        if (supported) expect(builtIn.program().reason).toMatch(/not there/);
        expect(builtIn.connection()).toBeNull();
    });
});

describe('the copy of it that comes with MARP', () => {
    const { COPY, LIST, filesIn, sha256 } = require('../scripts/update-file-server');

    test('it is as it left marp-file-server: change it there, and run scripts/update-file-server.js', () => {
        const { files } = JSON.parse(fs.readFileSync(LIST, 'utf8'));
        expect(Object.fromEntries(filesIn(COPY).map((name) => [name, sha256(path.join(COPY, name))]))).toEqual(files);
    });

    test('it is whole: the storage engine for Windows and for Linux is in it, and nothing has to be installed', () => {
        const { programs } = JSON.parse(fs.readFileSync(path.join(COPY, 'vendor', 'seaweedfs', 'release.json'), 'utf8'));
        expect(Object.keys(programs).sort()).toEqual(['linux-x64', 'win32-x64']);
        for (const { packed } of Object.values(programs)) expect(fs.existsSync(path.join(COPY, 'vendor', 'seaweedfs', packed))).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(COPY, 'package.json'), 'utf8')).dependencies).toBeUndefined();
    });
});

const mockOwn = { held: null, program: { file: 'x' }, started: false, works: true };
describe('when it is used', () => {
    let own, other, db, files, fileServer, joining, mover, standby, repository;
    beforeAll(async () => {
        jest.resetModules();
        jest.doMock('../service/file-servers/built-in', () => ({
            program: () => mockOwn.program,
            connection: () => (mockOwn.held ? { url: mockOwn.held.url, key: mockOwn.held.key } : null),
            start: async () => { mockOwn.started = mockOwn.works; return mockOwn.works; },
            stop: async () => { mockOwn.started = false; },
            status: () => ({ state: mockOwn.started ? 'running' : 'off', problem: mockOwn.works ? null : 'It broke.' }),
            expect: () => {}, whenUp: async () => {},
        }));
        db = require('../model');
        files = require('../service/stored-files');
        fileServer = require('../service/file-server.service');
        joining = require('../service/file-servers/joining.service');
        mover = require('../service/file-servers/mover');
        standby = require('../service/file-servers/standby');
        repository = require('../repository/file-server.repository');
        await tables.remember();
    });
    afterAll(async () => { await tables.putBack(); jest.dontMock('../service/file-servers/built-in'); });
    beforeEach(async () => {
        await tables.start();
        [own, other] = [await fakeFileServer('this-marp'), await fakeFileServer('server-b')];
        Object.assign(mockOwn, { held: own, program: { file: 'x' }, started: false, works: true });
        await fileServer.ready(true);
    });
    afterEach(async () => { await own.close(); await other.close(); });

    const joinOther = async () => {
        await joining.join({ server_id: other.id, area: other.area, key: other.key, name: other.id, port: Number(new URL(other.url).port), address: '127.0.0.1', disk: { total_bytes: 1000e9, free_bytes: 500e9, keep_free_bytes: 0 } }, '127.0.0.1');
        return (await repository.byArea(other.id, other.area)).id;
    };
    const settled = async () => {
        for (let i = 0; i < 10; i += 1) {
            await mover.run();
            if (![...(await fileServer.ready(true)).groups.values()].some((g) => g.members.some((m) => m.task))) { await standby.settle(); return; }
        }
        throw new Error('It did not settle.');
    };
    const names = ['a.raw', 'b.raw', 'c.raw'];
    const putAll = () => Promise.all(names.map((n) => files.put('raw-files', n, Buffer.from(n))));

    test('with no other, everything goes to it', async () => {
        await standby.settle();
        await putAll();
        expect(own.names('raw-files')).toEqual(names);
        expect(fileServer.placeOf('raw-files')).toBe('This MARP');
        const { servers } = await joining.overview();
        expect(servers).toMatchObject([{ builtIn: true, state: 'used', manages: false }]);
    });

    test('when another is used, it hands its files over and stands by', async () => {
        await standby.settle();
        await putAll();
        await joining.use(await joinOther(), null);
        for (const n of names) expect((await files.read('raw-files', n)).toString()).toBe(n);
        await settled();
        expect([own.names('raw-files'), other.names('raw-files')]).toEqual([[], names]);
        expect(mockOwn.started).toBe(false);
        expect((await joining.overview()).servers.find((s) => s.builtIn).state).toBe('standby');
        await files.put('raw-files', 'new.raw', Buffer.from('x'));
        expect(own.names('raw-files')).toEqual([]);
    });

    test('when the last other one is emptied, the files come back to it, and stay', async () => {
        const id = await joinOther();
        await joining.use(id, null);
        await standby.settle();
        await putAll();
        expect(other.names('raw-files')).toEqual(names);
        await joining.empty(id, null);
        await settled();
        await settled();
        expect([own.names('raw-files'), other.names('raw-files')]).toEqual([names, []]);
        await joining.remove(id, null);
        await standby.settle();
        await files.put('raw-files', 'new.raw', Buffer.from('x'));
        expect(own.names('raw-files')).toContain('new.raw');
    });

    test('one that has never run here is shown standing by, so that the last other one can be emptied', async () => {
        mockOwn.held = null;
        const id = await joinOther();
        await joining.use(id, null);
        await standby.settle();
        expect((await joining.overview()).servers.map((s) => s.state).sort()).toEqual(['standby', 'used']);
        await putAll();
        mockOwn.held = own;                                  // as when it is started
        await joining.empty(id, null);
        await settled();
        expect(own.names('raw-files')).toEqual(names);
    });

    test('an administrator can use it beside the others, and take it off again', async () => {
        const id = await joinOther();
        await joining.use(id, null);
        await standby.settle();
        const { id: mine } = await repository.builtInRow();
        await joining.use(mine, null);
        await joining.arrange('raw-files', { mode: 'mirror', servers: [id, mine] }, null, { byHand: true });
        await settled();
        await putAll();
        expect([own.names('raw-files'), other.names('raw-files')]).toEqual([names, names]);
        await joining.empty(mine, null);
        await settled();
        expect([own.names('raw-files'), other.names('raw-files')]).toEqual([[], names]);
        expect((await repository.builtInRow()).state).toBe('waiting');
    });

    test('one named in .env takes over from it', async () => {
        await standby.settle();
        await putAll();
        other.use();
        await standby.settle();
        await settled();
        expect([own.names('raw-files'), other.names('raw-files')]).toEqual([[], names]);
    });

    test('where it cannot run, MARP keeps files in folders, and the last server cannot be emptied', async () => {
        mockOwn.works = false; mockOwn.held = null;
        await standby.settle();
        expect(fileServer.isSetUp()).toBe(false);
        const id = await joinOther();
        await joining.use(id, null);
        await expect(joining.empty(id, null)).rejects.toMatchObject({ status: 409 });
        await putAll();
        expect(other.names('raw-files')).toEqual(names);
    });

    test('with files on it, its being down is not taken for them being gone', async () => {
        await standby.settle();
        await putAll();
        own.down = true;
        await expect(files.read('raw-files', 'a.raw')).rejects.toThrow('not answering');
    });
});
