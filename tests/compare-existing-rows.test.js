/**
 * The release's before/after check on existing rows (#393): `scripts/compare-existing-rows.js`.
 *
 * It is what says, on production, that the migrations and the survey import changed nothing
 * already there. So what matters is that it sees a change: a rewritten column, a deleted
 * row, a dropped column, a changed row in a table with a two-column key or none at all --
 * and that it lets through only what the expected-changes file names: in particular that
 * "filled" lets a value into an empty column and never over one already recorded.
 *
 * The first half runs the real command against a database of its own, made and dropped on
 * the local server, never the workspace's. The second half tests the comparison on its own.
 *
 * @fileoverview Tests for the before/after row check.
 * @module tests/compare-existing-rows.test
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');

const { diffTable, judge } = require('../scripts/compare-existing-rows');

const ROOT = path.join(__dirname, '..');
const SCRATCH_DB = `marp_rowcheck_scratch_${process.pid}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rowcheck-'));

const server = () => ({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
});

async function run(database, statements) {
    const client = new Client({ ...server(), database });
    await client.connect();
    try {
        for (const sql of statements) await client.query(sql);
    } finally {
        await client.end();
    }
}

/** The command, against the scratch database. */
function cli(...args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compare-existing-rows.js'), ...args, '--db', SCRATCH_DB],
        { cwd: ROOT, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
}

describe('against a real database', () => {
    const before = path.join(DIR, 'before.json.gz');

    beforeAll(async () => {
        await run('postgres', [`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`, `CREATE DATABASE "${SCRATCH_DB}"`]);
        await run(SCRATCH_DB, [
            'CREATE TABLE things (id integer PRIMARY KEY, name text, size integer, seen timestamptz)',
            `INSERT INTO things VALUES (1, 'kept', 1, '2026-01-01 00:00Z'), (2, 'resized', 2, NULL), (3, 'deleted', 3, NULL)`,
            'CREATE TABLE pairs (a integer, b text, note text, PRIMARY KEY (a, b))',
            `INSERT INTO pairs VALUES (1, 'x', 'first'), (2, 'y', 'second')`,
            'CREATE TABLE loose (v text)',
            `INSERT INTO loose VALUES ('one'), ('two')`,
            'CREATE TABLE filling (id integer PRIMARY KEY, tag text)',
            `INSERT INTO filling VALUES (1, NULL), (2, 'recorded')`,
            'CREATE TABLE doomed (id integer PRIMARY KEY)',
            'INSERT INTO doomed VALUES (1)',
        ]);
        expect(cli('snapshot', '--out', before).status).toBe(0);
    });

    afterAll(async () => {
        await run('postgres', [`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`]);
        fs.rmSync(DIR, { recursive: true, force: true });
    });

    test('an untouched database passes', () => {
        const r = cli('compare', '--before', before);
        expect(r.status).toBe(0);
        expect(r.out).toContain('**Passed');
    });

    describe('after changes', () => {
        beforeAll(async () => {
            await run(SCRATCH_DB, [
                'UPDATE things SET size = 9 WHERE id = 2',
                'DELETE FROM things WHERE id = 3',
                `INSERT INTO things VALUES (4, 'added', 4, NULL)`,
                'ALTER TABLE things ADD COLUMN extra text',
                `UPDATE pairs SET note = 'rewritten' WHERE a = 2`,
                `UPDATE loose SET v = 'TWO' WHERE v = 'two'`,
                `UPDATE filling SET tag = 'linked' WHERE id = 1`,
                'DROP TABLE doomed',
            ]);
        });

        test('every change to an existing row fails, named, and an added row and column do not', () => {
            const r = cli('compare', '--before', before);
            expect(r.status).toBe(1);
            expect(r.out).toContain('things: 1 row(s) changed (2: size)');
            expect(r.out).toContain('things: 1 row(s) gone (3)');
            expect(r.out).toContain('pairs: 1 row(s) changed ((2,y): columns not known)');
            expect(r.out).toContain('loose: 1 row(s) gone or changed (the table has no key)');
            expect(r.out).toContain('table doomed is gone');
            expect(r.out).toContain('filling: 1 row(s) changed (1: tag (was empty))');
            expect(r.out).not.toMatch(/things.*\b4\b.*changed|extra/);
        });

        test('changes the expected-changes file names pass; one that did not happen is listed', () => {
            const expectFile = path.join(DIR, 'expect.json');
            fs.writeFileSync(expectFile, JSON.stringify({ changes: [
                { table: 'things', columns: ['size'], reason: 'sizes were recounted' },
                { table: 'things', gone: [3], reason: 'row 3 was a duplicate' },
                { table: 'pairs', changed: ['(2,y)'], reason: 'a note corrected' },
                { table: 'loose', gone: 'all', reason: 'loose rows are rebuilt' },
                { table: 'doomed', tableGone: true, reason: 'replaced' },
                { table: 'filling', filled: ['tag'], reason: 'tags linked' },
                { table: 'pairs', gone: 'all', reason: 'never happens' },
            ] }));
            const r = cli('compare', '--before', before, '--expect', expectFile);
            expect(r.status).toBe(0);
            expect(r.out).toContain('things: 1 row(s) changed (2: size) -- expected: sizes were recounted');
            expect(r.out).toMatch(/Expected, but did not happen\s+- pairs: never happens/);
        });

        test('a change in a column the entry does not name, or over a recorded value, still fails', async () => {
            await run(SCRATCH_DB, [`UPDATE things SET name = 'renamed' WHERE id = 1`, `UPDATE filling SET tag = 'overwritten' WHERE id = 2`]);
            const expectFile = path.join(DIR, 'expect-size.json');
            fs.writeFileSync(expectFile, JSON.stringify({ changes: [
                { table: 'things', columns: ['size'], reason: 'sizes' },
                { table: 'filling', filled: ['tag'], reason: 'tags linked' },
            ] }));
            const r = cli('compare', '--before', before, '--expect', expectFile);
            expect(r.status).toBe(1);
            const unexpected = r.out.split('## Expected')[0];
            expect(unexpected).toContain('things: 1 row(s) changed (1: name)');
            expect(unexpected).toContain('filling: 1 row(s) changed (2: tag)');
            expect(r.out).toContain('filling: 1 row(s) changed (1: tag (was empty)) -- expected: tags linked');
        });
    });
});

describe('the comparison', () => {
    const table = (rows, groups) => ({ columns: ['id', 'a', 'b'], key: ['id'], intKey: true, count: Object.keys(rows).length, rows, columnGroups: groups });

    test('a changed row whose group also lost a row cannot be put down to a column', () => {
        const before = table({ 1: 'h1', 2: 'h2' }, { size: 10, groups: { 0: ['i', 'a1', 'b1'] } });
        const after = { ...table({ 1: 'H1' }, { size: 10, groups: { 0: ['i2', 'a2', 'b1'] } }), columns: ['id', 'a', 'b'] };
        const d = diffTable(before, after);
        expect(d.gone).toEqual(['2']);
        expect(d.changed).toEqual([{ key: '1', columns: null, wasEmpty: [] }]);
    });

    test('a columns entry never covers a row whose columns are not known', () => {
        const v = judge('t', { columnsGone: [], gone: [], changed: [{ key: '1', columns: null }] }, [{ table: 't', columns: ['a'], reason: 'r' }]);
        expect(v.unexpected).toEqual(['t: 1 row(s) changed (1: columns not known)']);
    });

    test('a gone column fails unless named, and stops the row comparison', () => {
        const before = table({ 1: 'h1' }, null);
        const d = diffTable(before, { columns: ['id', 'a'] });
        expect(d.columnsGone).toEqual(['b']);
        const v = judge('t', d, []);
        expect(v.unexpected).toEqual(['t.b is gone', 't: its rows cannot be compared once a column is gone']);
    });
});
