/**
 * The read step's database side (#405, R4, R6).
 *
 * Every test runs inside a transaction that is rolled back, so nothing it creates is left in
 * the database. The lines are made up (R18).
 */

'use strict';

const db = require('../model');
const { readFile } = require('../service/positional-read.service');

const { sequelize } = db;
const SELECT = { type: db.Sequelize.QueryTypes.SELECT };

const SM = { separator: 'spaces', fieldCount: 6, fields: { date: 1, dive: 2, time: 3, x: 5, y: 6 } };
const text = (xs) => xs.map((x, i) => `01/02/2030 7 16:00:0${i}.500 0 ${x} 4000000.00`).join('\n');

let made = 0;

/** A project, a raw SM file and a layout, inside transaction t. Project names are unique. */
async function fixture(t, layout = SM, kind = 'sm') {
    made += 1;
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t, ...SELECT });
    const [{ project_id: project }] = await q(
        `INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`, { name: `positional-read-store test ${made}` });
    const [{ id: vehicle }] = await q(`SELECT id FROM vehicles WHERE name = 'Beagle'`);
    const [{ id: file }] = await q(
        `INSERT INTO raw_files (project_id, kind, file_name, sha256, size_bytes) VALUES (:project, 'sm', 'Dive7.out', :sha, 10) RETURNING id`,
        { project, sha: 'a'.repeat(64) });
    const [{ id: layoutId }] = await q(
        `INSERT INTO column_layouts (vehicle_id, kind, name, fields) VALUES (:vehicle, :kind, 'test', :fields) RETURNING id`,
        { vehicle, kind, fields: JSON.stringify(layout) });
    return { file, layoutId, q };
}

/** Run fn inside a transaction and always roll it back. */
async function rolledBack(fn) {
    const t = await sequelize.transaction();
    try { await fn(t); } finally { await t.rollback(); }
}

describe('storing a raw file\'s readings', () => {
    test('each line is stored as recorded, with its line, and the file is marked read with its mapping', () => rolledBack(async (t) => {
        const { file, layoutId, q } = await fixture(t);
        const out = await readFile(file, text(['500000.25', '500001.75']), layoutId, { transaction: t });
        expect(out).toEqual({ stored: 2, problems: [], skipped: 0 });
        const rows = await q('SELECT line_number, reading_kind, stamped_at, dive, x, y FROM raw_readings WHERE raw_file_id = :file ORDER BY line_number', { file });
        expect(rows.map((r) => [r.line_number, r.reading_kind, r.stamped_at.toISOString(), r.dive, r.x])).toEqual([
            [1, 'position', '2030-01-02T16:00:00.500Z', '7', 500000.25],
            [2, 'position', '2030-01-02T16:00:01.500Z', '7', 500001.75],
        ]);
        const [f] = await q('SELECT read_at, column_layout_id FROM raw_files WHERE id = :file', { file });
        expect(f.read_at).not.toBeNull();
        expect(f.column_layout_id).toBe(layoutId);
    }));

    test('reading again replaces the earlier readings rather than adding to them', () => rolledBack(async (t) => {
        const { file, layoutId, q } = await fixture(t);
        await readFile(file, text(['1', '2', '3']), layoutId, { transaction: t });
        await readFile(file, text(['9']), layoutId, { transaction: t });
        const rows = await q('SELECT x FROM raw_readings WHERE raw_file_id = :file', { file });
        expect(rows.map((r) => r.x)).toEqual([9]);
    }));

    test('a mapping that cannot be used stores nothing and keeps what the file had', () => rolledBack(async (t) => {
        const { file, layoutId, q } = await fixture(t);
        await readFile(file, text(['1']), layoutId, { transaction: t });
        const broken = await fixture(t, { separator: 'spaces', fields: { date: 1 } });
        const out = await readFile(file, text(['2']), broken.layoutId, { transaction: t });
        expect(out.stored).toBe(0);
        expect(out.problems).toContain('Say which field is the time.');
        const rows = await q('SELECT x FROM raw_readings WHERE raw_file_id = :file', { file });
        expect(rows.map((r) => r.x)).toEqual([1]);
    }));

    test('a mapping made for another kind of file is refused in plain words', () => rolledBack(async (t) => {
        const { file } = await fixture(t);
        const osd = await fixture(t, { separator: 'comma', fields: { date: 14, time: 2 } }, 'osd');
        const out = await readFile(file, text(['1']), osd.layoutId, { transaction: t });
        expect(out).toEqual({ stored: 0, problems: ['This mapping is for OSD files; this file is SM.'], skipped: 0 });
    }));
});

describe('an older cruise\'s comma-separated SM file', () => {
    const OLD = { separator: 'comma', fieldCount: 21, fields: { date: 1, dive: 3, time: 4, x: 7, y: 8 } };
    const old = ['0', '1'].map((s) => `01/02/2030,D:\\HYPACK 2013\\x.ini,7,16:00:0${s}.241, ,100,500000.25,4000000.50${',0.00'.repeat(13)}`).join('\r\n');

    test('is stored with a comma mapping', () => rolledBack(async (t) => {
        const { file, layoutId, q } = await fixture(t, OLD);
        expect(await readFile(file, old, layoutId, { transaction: t })).toEqual({ stored: 2, problems: [], skipped: 0 });
        const [row] = await q('SELECT dive, x, y FROM raw_readings WHERE raw_file_id = :file AND line_number = 2', { file });
        expect(row).toEqual({ dive: '7', x: 500000.25, y: 4000000.5 });
    }));

    test('with a mapping made for spaces, nothing is stored and it says why', () => rolledBack(async (t) => {
        const { file, layoutId } = await fixture(t, { ...OLD, separator: 'spaces' });
        expect(await readFile(file, old, layoutId, { transaction: t })).toEqual({ stored: 0, skipped: 0,
            problems: ["This mapping is for fields separated by spaces; this file's are separated by commas."] });
    }));

    test('a file that changes to spaces partway is read with the saved mapping for each part', () => rolledBack(async (t) => {
        const { file, layoutId, q } = await fixture(t, OLD);
        const mixed = `${old}\r\n01/02/2030 D:\\HYPACK_2013\\x.ini 7 16:00:02.241 _ 100 500002.25 4000000.50${' 0.00'.repeat(13)}`;
        await q(`INSERT INTO positional_setups (project_id, vehicle_id, utm_zone) SELECT f.project_id, l.vehicle_id, 11 FROM raw_files f, column_layouts l WHERE f.id = :file AND l.id = :layoutId RETURNING project_id`, { file, layoutId });
        await q(`INSERT INTO column_layouts (vehicle_id, kind, name, fields) SELECT vehicle_id, 'sm', 'test spaces', :fields FROM column_layouts WHERE id = :layoutId RETURNING id`, { layoutId, fields: JSON.stringify({ ...OLD, separator: 'spaces' }) });
        expect(await readFile(file, mixed, layoutId, { transaction: t })).toEqual({ stored: 3, problems: [], skipped: 0 });
        const rows = await q('SELECT line_number, x FROM raw_readings WHERE raw_file_id = :file ORDER BY line_number', { file });
        expect(rows).toEqual([{ line_number: 1, x: 500000.25 }, { line_number: 2, x: 500000.25 }, { line_number: 3, x: 500002.25 }]);
    }));
});
