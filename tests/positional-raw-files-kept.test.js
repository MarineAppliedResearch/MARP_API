/**
 * Raw ROV files are originals: MARP never removes one, and puts back one it no longer has (#405).
 * Made-up contents (R18); the files are real, in a temporary folder, and the database is stood in for.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-raw-'));
const db = require('../model');
const storage = require('../service/positional-storage.service');
const service = require('../service/positional.service');

const before = { here: process.env.POSITIONAL_STORAGE_DIR, backup: process.env.POSITIONAL_BACKUP_DIR };
const SM = '01/02/2030 1 16:00:00 400000 4000000\r\n';
let rows;

beforeEach(() => {
    process.env.POSITIONAL_STORAGE_DIR = fs.mkdtempSync(path.join(dir, 'here-'));
    delete process.env.POSITIONAL_BACKUP_DIR;
    rows = [];
    jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, { replacements: r = {} } = {}) => {
        if (/SELECT id, name FROM projects|FROM projects/.test(sql)) return [{ id: r.projectId, name: 'Made-up cruise' }];
        if (/FROM raw_files WHERE project_id/.test(sql)) return rows.filter((x) => x.project_id === r.projectId && x.sha256 === r.sha256);
        if (/INSERT INTO raw_files/.test(sql)) { rows.push({ id: rows.length + 1, project_id: r.projectId, file_name: r.name, sha256: r.sha256, storage_key: null }); return [{ id: rows.length }]; }
        if (/UPDATE raw_files SET storage_key/.test(sql)) { rows.find((x) => x.id === r.id).storage_key = r.key; return []; }
        return [];
    });
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
    for (const [name, value] of [['POSITIONAL_STORAGE_DIR', before.here], ['POSITIONAL_BACKUP_DIR', before.backup]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

const upload = (projectId, text = SM) => service.addFile(projectId, { name: 'Dive1.out', buffer: Buffer.from(text), kind: 'sm' }, 1);

describe('raw files are kept for good', () => {
    test('uploads for a sixth cruise leave the first five cruises\' files in place', async () => {
        for (const cruise of [1, 2, 3, 4, 5, 6]) await upload(cruise);
        expect(rows).toHaveLength(6);
        for (const row of rows) expect((await storage.read(row.storage_key)).toString()).toBe(SM);
    });

    test('a file already here is not stored again', async () => {
        await upload(1);
        const again = await upload(1);
        expect(again).toMatchObject({ id: 1, duplicate: true });
        expect(rows).toHaveLength(1);
    });

    test.each([
        ['removed when MARP kept only the newest cruises', (row) => { fs.rmSync(path.join(storage.storageDir(), row.storage_key)); row.storage_key = null; }],
        ['gone from the disk', (row) => { fs.rmSync(path.join(storage.storageDir(), row.storage_key)); }],
    ])('a file %s is put back by uploading it again, as the same file', async (_, lose) => {
        await upload(1);
        lose(rows[0]);
        const back = await upload(1);
        expect(back).toMatchObject({ id: 1, kind: 'sm', restored: true });
        expect(rows).toHaveLength(1);
        expect((await storage.read(rows[0].storage_key)).toString()).toBe(SM);
    });

    test('nothing in the storage service can remove a file', () => {
        expect(Object.keys(storage).sort()).toEqual(['backupDir', 'has', 'keep', 'keyFor', 'locations', 'read', 'storageDir']);
        expect(fs.readFileSync(require.resolve('../service/positional-storage.service'), 'utf8')).not.toMatch(/\brm\w*\(|unlink/);
    });
});
