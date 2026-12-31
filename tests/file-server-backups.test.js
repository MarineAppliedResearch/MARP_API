/**
 * Choosing where a file server's backups go, and which files go there (marp-file-server#8). The file
 * servers are stood in for; the database is real. The copying itself is tested in marp-file-server.
 */

'use strict';

process.env.FILE_SERVERS_SECRET = 'a secret for these tests';

const { fakeFileServer } = require('./support/fake-file-server');
const tables = require('./support/file-server-tables');

let fileServer, joining, repository, positional;
let a, b, ids;

const serverOf = async (held) => (await joining.overview()).servers.find((s) => s.id === ids.get(held));
const use = async (held) => {
    await joining.join({ server_id: held.id, area: held.area, key: held.key, name: held.id, version: '1', port: Number(new URL(held.url).port), secure: false, address: '127.0.0.1', disk: { total_bytes: 1000e9, free_bytes: 500e9, keep_free_bytes: 1e9 }, storage_state: 'running' }, '127.0.0.1');
    ids.set(held, (await repository.byArea(held.id, held.area)).id);
    await joining.use(ids.get(held), null);
};

beforeAll(async () => {
    process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = '';
    require('../app');
    fileServer = require('../service/file-server.service');
    joining = require('../service/file-servers/joining.service');
    repository = require('../repository/file-server.repository');
    positional = require('../service/positional-storage.service');
    await tables.remember();
});
beforeEach(async () => { ids = new Map(); await tables.start(); await fileServer.ready(true); [a, b] = [await fakeFileServer('server-a'), await fakeFileServer('server-b')]; await use(a); });
afterEach(async () => { await a.close(); await b.close(); });
afterAll(() => tables.putBack());

test('a new place takes everything that cannot be made again, and nothing that can', async () => {
    await joining.addBackup(ids.get(a), { folder: '/drive' });
    expect(a.backups[0].folder).toBe('/drive');
    expect([...a.backups[0].kinds].sort()).toEqual(['dataset-crops', 'datasets', 'gpu-files', 'models', 'raw-files', 'screenshots', 'species-pictures', 'worker-files']);
    const [shown] = (await serverOf(a)).backups;
    expect(shown.groups).toEqual(['raw-files', 'models', 'datasets', 'gpu-files', 'worker-files', 'species-pictures', 'screenshots']);
});

test('a group is ticked and unticked with every kind in it', async () => {
    await joining.addBackup(ids.get(a), { folder: '/drive', groups: [] });
    await joining.changeBackup(ids.get(a), '1', { groups: ['review-pictures', 'models'] });
    expect(a.backups[0].kinds).toEqual(['thumbnails', 'full-frames', 'models']);
    expect((await serverOf(a)).backups[0].groups).toEqual(['models', 'review-pictures']);
    await expect(joining.changeBackup(ids.get(a), '1', { groups: ['nothing'] })).rejects.toMatchObject({ status: 400 });
    await joining.restoreBackup(ids.get(a), '1');
    expect(a.restored).toBe('1');
    await joining.removeBackup(ids.get(a), '1');
    expect((await serverOf(a)).backups).toEqual([]);
});

test('a backup found there is told of, so that somebody can choose', async () => {
    a.earlier = 'Old MARP 3000';
    await expect(joining.addBackup(ids.get(a), { folder: '/drive' })).rejects.toMatchObject({ status: 409, code: 'BACKUP_FOUND', details: [{ dir: 'Old MARP 3000' }] });
    await joining.addBackup(ids.get(a), { folder: '/drive', carryOn: null });
    expect(a.backups[0].carryOn).toBe(null);
});

test('drives and folders can be looked through, but only on a server in use that this MARP manages', async () => {
    expect((await joining.folders(ids.get(a))).drives).toHaveLength(1);
    expect((await joining.folders(ids.get(a), '/x y&z')).folder).toBe('/x y&z');
    expect((await joining.makeFolder(ids.get(a), { in: '/x', name: 'new' })).folder).toBe('/x/new');
    expect((await serverOf(a)).choosesBackups).toBe(true);
    a.manages = false;
    expect((await serverOf(a)).choosesBackups).toBe(false);
    a.backups = undefined; a.manages = true;                 // one from before there were backups
    expect(await serverOf(a)).toMatchObject({ choosesBackups: false, backups: [] });
});

test('raw files are only called backed up when every server that has some backs them up', async () => {
    await use(b);
    const kept = async () => (await positional.keep(1, 1, 'x.raw', Buffer.from('x'))).backedUp;
    expect(await kept()).toBe(false);
    await joining.addBackup(ids.get(a), { folder: '/drive' });
    expect(await kept()).toBe(false);
    await joining.addBackup(ids.get(b), { folder: '/drive', name: 'Other drive' });
    expect(await kept()).toBe(true);
    expect((await positional.locations()).backupLocation).toBe('Drive, Other drive');
    b.backups[0].state = 'unavailable';
    expect((await positional.keep(1, 1, 'x.raw', Buffer.from('x'))).backupProblem).toMatch(/drive is not ready/);
    b.backups[0].state = 'running'; b.backups[0].kinds = ['models'];
    expect(await kept()).toBe(false);
});
