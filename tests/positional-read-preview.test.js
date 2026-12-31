/**
 * The Read step (#405, R4): files grouped by the shape of their lines, and a mapping tried on a
 * whole group before anything is stored.
 *
 * A mapping one column off reads every file without a single refusal -- the numbers are simply
 * the wrong ones -- so the dry run has to show it in its figures. Only the database and rotating
 * storage are stood in for. Made-up lines only (R18).
 */

'use strict';

const db = require('../model');
const storage = require('../service/positional-storage.service');
const service = require('../service/positional.service');

afterEach(() => jest.restoreAllMocks());

const SM = [
    '01/02/2030 1 16:00:00.000 400000.00 4000000.00',
    '01/02/2030 1 16:00:01.000 0 0',
    '01/02/2030 1 16:00:02.000 400001.00 4000001.00',
    '01/02/2030 1 16:00:01.500 400002.00 4000002.00',
    '',
].join('\r\n');
const RIGHT = { fieldCount: 5, fields: { date: 1, dive: 2, time: 3, x: 4, y: 5 } };

/** The database and storage answering for some files; every statement is kept. */
function files(rows, projectId = 7) {
    const sqls = [];
    jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options = {}) => {
        sqls.push(sql);
        if (/FROM projects/.test(sql)) return [{ id: projectId, name: 'Made-up cruise' }];
        if (/FROM raw_files f LEFT JOIN column_layouts/.test(sql)) return rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, readAt: null, layoutId: null, layoutName: null, stored: true }));
        if (/FROM raw_files WHERE id = :fileId/.test(sql)) {
            const r = rows.find((x) => x.id === options.replacements.fileId);
            return r ? [{ id: r.id, project_id: r.project ?? projectId, kind: r.kind, file_name: r.name, storage_key: `k${r.id}` }] : [];
        }
        throw new Error(`unexpected SQL: ${sql}`);
    });
    jest.spyOn(storage, 'read').mockImplementation(async (key) => Buffer.from(rows.find((r) => `k${r.id}` === key).text, 'latin1'));
    return sqls;
}

test('a dry run reads every line and stores nothing', async () => {
    const sqls = files([{ id: 1, kind: 'sm', name: 'Dive1.out', text: SM }]);
    const p = await service.previewRead({ fileIds: [1], kind: 'sm', fields: RIGHT }, 7);

    expect(p).toMatchObject({ files: 1, lines: 4, read: 4, skipped: 1, problems: [], backwards: 1, utm: { ok: 3, outside: 0 } });
    expect(p.readings.find((r) => r.name === 'x')).toMatchObject({ min: 0, max: 400002, zeros: 1 });
    expect(p.sample).toHaveLength(4);
    expect(p.sample[0].reading.x).toBe(400000);
    expect(sqls.some((s) => /INSERT|UPDATE|DELETE/i.test(s))).toBe(false);
});

test('a mapping one column off reads without refusal, and its positions fall outside UTM', async () => {
    files([{ id: 1, kind: 'sm', name: 'Dive1.out', text: SM }]);
    const p = await service.previewRead({ fileIds: [1], kind: 'sm', fields: { fieldCount: 5, fields: { date: 1, dive: 2, time: 3, x: 5, y: 4 } } }, 7);

    expect(p.problems).toEqual([]);
    expect(p.utm).toEqual({ ok: 0, outside: 3 });
});

test('a line of another width is reported with its file and line, and the mapping is checked first', async () => {
    files([{ id: 1, kind: 'sm', name: 'Dive1.out', text: `${SM}01/02/2030 1 16:00:03.000 400003.00\r\n` }]);
    const p = await service.previewRead({ fileIds: [1], kind: 'sm', fields: RIGHT }, 7);
    expect(p.problems).toEqual(['1 line has 4 fields; this mapping expects 5 (line Dive1.out:5).']);

    const bad = await service.previewRead({ fileIds: [1], kind: 'sm', fields: { fieldCount: 5, fields: { date: 1, time: 3, x: 4, y: 9 } } }, 7);
    expect(bad.problems).toEqual(['Y (northing) is field 9, but lines have only 5 fields.']);
    expect(bad.lines).toBe(0);
});

test("a file from another cruise is refused", async () => {
    files([{ id: 1, kind: 'sm', name: 'Dive1.out', text: SM, project: 8 }]);
    await expect(service.previewRead({ fileIds: [1], kind: 'sm', fields: RIGHT }, 7)).rejects.toThrow('not in this cruise');
});

test('files are grouped by kind and by how many fields their lines have', async () => {
    const wider = SM.replace(/\r\n(?=.)/g, ' 9\r\n').replace(/(\d)$/, '$1 9');
    files([
        { id: 11, kind: 'sm', name: 'Dive1.out', text: SM },
        { id: 12, kind: 'sm', name: 'Dive2.out', text: SM },
        { id: 13, kind: 'sm', name: 'Dive3.out', text: wider },
        { id: 14, kind: 'osd', name: '01_02_2030.txt', text: 'not data\r\n$PDOEC,01/02/2030,16:00:00,1,2\r\n' },
        { id: 15, kind: 'sm', name: 'Dive4b.out', text: '' },
    ], 7);
    const shapes = await service.shapesOf(7);

    expect(shapes.map((g) => [g.key, g.files.map((f) => f.name)])).toEqual([
        ['sm|5', ['Dive1.out', 'Dive2.out']],
        ['sm|6', ['Dive3.out']],
        ['sm|0', ['Dive4b.out']],
        ['osd|5', ['01_02_2030.txt']],
    ]);
    expect(shapes.find((g) => g.key === 'sm|0').fieldCount).toBe(0); // an empty file is named as that
});

test('an empty file is read as it is uploaded: it never waits on the Read step', async () => {
    const sqls = [];
    jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql) => {
        sqls.push(sql);
        if (/FROM projects/.test(sql)) return [{ id: 7, name: 'Made-up cruise' }];
        if (/SELECT id, file_name, storage_key FROM raw_files/.test(sql)) return [];
        if (/INSERT INTO raw_files/.test(sql)) return [{ id: 21 }];
        return [];
    });
    jest.spyOn(storage, 'keep').mockResolvedValue({ storageKey: 'k21', backedUp: true });

    const r = await service.addFile(7, { name: 'Dive4b.out', buffer: Buffer.from(''), kind: 'sm' }, 1);
    expect(r.empty).toBe(true);
    expect(sqls.some((s) => /UPDATE raw_files SET storage_key = :key, read_at = NOW\(\)/.test(s))).toBe(true);

    sqls.length = 0;
    const full = await service.addFile(7, { name: 'Dive4.out', buffer: Buffer.from('01/02/2030 1 16:00:00 400000 4000000\r\n'), kind: 'sm' }, 1);
    expect(full.empty).toBeUndefined();
    expect(sqls.some((s) => /read_at/.test(s))).toBe(false);
});

test("one cruise's SM files written two ways are two groups, and each is tried with its own separator", async () => {
    const line = (sep, first = []) => [...first, '01/02/2030', 'x.ini', '7', '16:00:00.000', '_', '100', '400000.00', '4000000.00', '90', '40', '1', '0.5', '3600.0', '12000.0', '400010.00', '4000020.00', '12', '9', '1', '0', '0'].join(sep);
    files([
        { id: 31, kind: 'sm', name: '1.out', text: `${line(',')}\r\n` },
        { id: 32, kind: 'sm', name: '2.out', text: `${line(' ')}\r\n` },
        { id: 33, kind: 'sm', name: '3.out', text: `${['1390', '01/02/2030', 'x.ini', '7', '16:00:00.000', '_', ...line(' ').split(' ').slice(6)].join(' ')}\r` },
    ]);
    const shapes = await service.shapesOf(7);
    expect(shapes.map((g) => [g.key, g.separator, g.dateField, Boolean(g.startHeader)])).toEqual([
        ['sm|21|comma', 'comma', 1, false], ['sm|21', 'spaces', 1, false], ['sm|21|line first', 'spaces', 2, true],
    ]);

    const fields = { fieldCount: 21, fields: { date: 1, dive: 3, time: 4, x: 7, y: 8, ship_x: 15, ship_y: 16 } };
    for (const id of [31, 32]) {
        const p = await service.previewRead({ fileIds: [id], kind: 'sm', fields }, 7);
        expect(p).toMatchObject({ lines: 1, read: 1, problems: [], utm: { ok: 1, outside: 0 } });
    }
    const lineFirst = service.defaultLayout('sm', shapes[2].startHeader).layout;
    expect(await service.previewRead({ fileIds: [33], kind: 'sm', fields: lineFirst }, 7)).toMatchObject({ lines: 1, read: 1, problems: [], utm: { ok: 1, outside: 0 } });
    expect((await service.sample(31)).fields).toHaveLength(21);
});
