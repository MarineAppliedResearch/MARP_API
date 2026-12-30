/**
 * Sending what is in MARP's old folders to its file servers, by itself (MARP#40). The file
 * servers are stood in for, the folders are temporary, and the database is real.
 */

'use strict';

process.env.FILE_SERVERS_SECRET = 'a secret for these tests';
process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = '';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeFileServer } = require('./support/fake-file-server');
const tables = require('./support/file-server-tables');

const mockFolder = { root: null };
const mockOwn = { held: null };
const ORIGINALS = ['models', 'raw-files', 'species-pictures', 'datasets', 'gpu-files', 'dataset-crops', 'worker-files'];
const REBUILT = ['thumbnails', 'full-frames', 'map-tiles'];
const DATASET = `${'a'.repeat(64)}.tar`;
const nameOf = (kind) => ({ datasets: DATASET, models: 'models/one/weights/one.pt', thumbnails: 'ab.jpg', 'full-frames': 'cd.jpg', 'map-tiles': 'osm/1/2/3.png' }[kind] || 'folder/a.jpg');

let own, other, db, files, fileServer, joining, olderFiles, repository, said;
const at = (kind, name = nameOf(kind)) => path.join(mockFolder.root, kind, name);
const write = (kind, name, text = `${kind} ${name}`) => { fs.mkdirSync(path.dirname(at(kind, name)), { recursive: true }); fs.writeFileSync(at(kind, name), text); };
const here = (kinds) => kinds.filter((kind) => fs.existsSync(at(kind)));
const on = (held, kinds) => kinds.filter((kind) => held.names(kind).includes(nameOf(kind)));

async function useOther() {
    await joining.join({ server_id: other.id, area: other.area, key: other.key, name: other.id, port: Number(new URL(other.url).port), address: '127.0.0.1', disk: { total_bytes: 1000e9, free_bytes: 500e9, keep_free_bytes: 0 } }, '127.0.0.1');
    await joining.use((await repository.byArea(other.id, other.area)).id, null);
}

beforeEach(async () => {
    jest.resetModules();                     // so that nothing is remembered as sent
    jest.doMock('../service/file-servers/built-in', () => ({
        program: () => ({ file: 'x' }), connection: () => (mockOwn.held ? { url: mockOwn.held.url, key: mockOwn.held.key } : null),
        start: async () => true, stop: async () => {}, status: () => ({ state: 'running', problem: null }), expect: () => {}, whenUp: async () => {},
    }));
    const onDisk = jest.requireActual('../service/map-tile-storage/on-disk');
    jest.doMock('../service/map-tile-storage/on-disk', () => Object.assign((...given) => onDisk(...given), onDisk, { storageDir: () => path.join(mockFolder.root, 'map-tiles') }));
    mockFolder.root = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-older-'));
    db = require('../model');
    files = require('../service/stored-files');
    fileServer = require('../service/file-server.service');
    joining = require('../service/file-servers/joining.service');
    olderFiles = require('../service/file-servers/older-files');
    repository = require('../repository/file-server.repository');
    for (const kind of Object.keys(files.KINDS)) files.KINDS[kind].dir = () => path.join(mockFolder.root, kind);
    process.env.MODEL_STORAGE_ROOT = path.join(mockFolder.root, 'models');
    jest.spyOn(db.ml_models, 'findAll').mockResolvedValue([{ storage_path: nameOf('models') }, { storage_path: 'models/lost/weights/lost.pt' }]);
    said = jest.spyOn(console, 'log').mockImplementation(() => {});
    await tables.remember();
    await tables.start();
    [own, other] = [await fakeFileServer('this-marp'), await fakeFileServer('server-b')];
    mockOwn.held = own;
    await fileServer.ready(true);
    await require('../service/file-servers/standby').settle();
    for (const kind of olderFiles.KINDS) write(kind, nameOf(kind));
});
afterEach(async () => {
    await tables.putBack();
    said.mockRestore();
    delete process.env.MODEL_STORAGE_ROOT;
    await own.close(); await other.close();
    fs.rmSync(mockFolder.root, { recursive: true, force: true });
});

test('MARP\'s own file server takes the pictures and map tiles, and originals stay where they are', async () => {
    await olderFiles.send();
    expect(on(own, REBUILT)).toEqual(REBUILT);
    expect(here(REBUILT)).toEqual([]);
    expect(on(own, ORIGINALS)).toEqual([]);
    expect(here(ORIGINALS)).toEqual(ORIGINALS);
});

test('once another is used, every original is copied to it by itself, and none leaves its folder', async () => {
    await olderFiles.send();
    await useOther();
    await olderFiles.send();
    expect(on(other, ORIGINALS)).toEqual(ORIGINALS);
    expect(here(ORIGINALS)).toEqual(ORIGINALS);
    expect(other.names('models')).toEqual([nameOf('models')]);          // and not what else is in that folder
    expect((await files.read('models', nameOf('models'))).toString()).toBe(`models ${nameOf('models')}`);
});

test('what is on it already is left as it is there, even when the old folder has another', async () => {
    await useOther();
    await files.put('raw-files', 'folder/a.jpg', Buffer.from('newer'));
    write('raw-files', 'folder/a.jpg', 'older');
    await olderFiles.send();
    expect((await files.read('raw-files', 'folder/a.jpg')).toString()).toBe('newer');
});

test('one that is down is tried again later, nothing is lost, and how far it is can be seen', async () => {
    await useOther();
    other.down = true;
    await expect(olderFiles.send()).rejects.toThrow();
    expect(here([...ORIGINALS, ...REBUILT])).toEqual([...ORIGINALS, ...REBUILT]);
    other.down = false;
    for (const s of (await fileServer.ready(true)).servers.values()) if (s.client) s.client.downUntil = 0;
    await olderFiles.send();                                             // too soon
    expect(on(other, ORIGINALS)).toEqual([]);

    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now + 6 * 60 * 1000);
    const seen = [];
    const store = files.copyIn;
    files.copyIn = async (kind, ...rest) => { seen.push(olderFiles.progressOf('raw-files')); return store(kind, ...rest); };
    try { await olderFiles.send(); } finally { clock.mockRestore(); files.copyIn = store; }
    expect(on(other, ORIGINALS)).toEqual(ORIGINALS);
    expect(seen).toContainEqual({ done: 0, of: 1 });
    expect(olderFiles.progressOf('raw-files')).toBeNull();
});

test('a pass of the background work does not touch the old folders, so no test can empty real ones', async () => {
    await require('../service/file-servers/mover').run();
    expect(here(REBUILT)).toEqual(REBUILT);
});
