/**
 * Shows that a release step changed no row that was already in the database (#393).
 *
 * The release's two risky steps -- the migrations and the survey import -- must add to
 * production and change nothing already there, except what the release means to change.
 * This is the check, and it runs on production itself as well as on a rehearsal copy:
 *
 * 1. `snapshot` reads every table and records a fingerprint of every row, plus a
 *    fingerprint of each column for every small group of rows.
 * 2. `compare` reads the same rows again, over the same columns, and reports every row
 *    that changed (with which columns, where it can tell), every row that is gone, and
 *    every table or column that is gone. Rows added since are counted and otherwise
 *    ignored, and so are columns added since.
 * 3. A change is accepted only if the expected-changes file names it, with its reason.
 *    Anything else fails the check.
 *
 * **It only reads.** Both commands work inside one read-only transaction, so pointing
 * them at production cannot write to it; PostgreSQL refuses.
 *
 * A row is read as PostgreSQL's own text for it, with the session's time zone, date style
 * and float digits fixed, so the same row reads the same on any server. A table is matched
 * by its primary key; a table without one is compared as a bag of rows, so a changed row
 * there shows as one gone and one added.
 *
 * Usage (from the repository root; the connection is the API's own `DB_*` in `.env`):
 *   node scripts/compare-existing-rows.js snapshot --out <before.json.gz>
 *   node scripts/compare-existing-rows.js compare --before <before.json.gz>
 *        [--expect <expected-changes.json>] [--out <report.md>]
 * `--host`, `--port`, `--db` and `--user` override `DB_HOST`, `DB_PORT`, `DB_NAME` and
 * `DB_USER`; the password is always `DB_PASSWORD`.
 *
 * Exit status: 0 when every change was expected, 1 when any was not, 2 when it could not run.
 *
 * @fileoverview The before/after check on existing rows, for a release.
 * @module scripts/compare-existing-rows
 */

'use strict';

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const { Client } = require('pg');

/** Hex digits kept of each md5: 64 bits is plenty to see a change. */
const ROW_HEX = 16;
const COLUMN_HEX = 12;

/** Most column groups kept per table; groups grow with the table to stay under this. */
const MAX_GROUPS = 20000;

/** Changed or gone rows listed by key in a report, per table. */
const LIST = 20;

const INTEGER_TYPES = new Set(['smallint', 'integer', 'bigint']);

// ----------------------------------------------------------------------------- database

/** A double-quoted SQL identifier. */
const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

/**
 * Connect, read only. Everything after this sees one consistent moment of the database.
 *
 * @param {Object} opts - Parsed arguments.
 * @returns {Promise<Client>}
 */
async function open(opts) {
    const client = new Client({
        host: opts.host ?? process.env.DB_HOST,
        port: Number(opts.port ?? process.env.DB_PORT ?? 5432),
        database: opts.db ?? process.env.DB_NAME,
        user: opts.user ?? process.env.DB_USER,
        password: process.env.DB_PASSWORD,
    });
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Fixed, so a row's text does not depend on the server's or the role's own settings.
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
    await client.query("SET LOCAL IntervalStyle = 'postgres'");
    await client.query('SET LOCAL extra_float_digits = 1');
    await client.query("SET LOCAL bytea_output = 'hex'");
    return client;
}

/** Which database this is, so a report says what it was run on. */
async function identity(client) {
    const one = async (sql) => (await client.query(sql)).rows[0];
    const out = {
        database: (await one('SELECT current_database() AS d')).d,
        server: (await one('SHOW server_version')).server_version,
    };
    if ((await one(`SELECT to_regclass('"metaInfos"') AS t`)).t) {
        const meta = await one('SELECT name FROM "metaInfos" ORDER BY id LIMIT 1');
        out.name = meta ? meta.name : null;
    }
    if ((await one(`SELECT to_regclass('"SequelizeMeta"') AS t`)).t) {
        const ledger = await one('SELECT COUNT(*)::int AS n, MAX(name) AS last FROM "SequelizeMeta"');
        out.migrations = ledger.n;
        out.lastMigration = ledger.last;
    }
    return out;
}

/** Every table in `public`: its columns, its primary key, and whether that key is one integer. */
async function tables(client) {
    const { rows } = await client.query(`
        SELECT c.relname::text AS name,
               (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
               (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM pg_constraint p
                 CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY AS k(n, ord)
                 JOIN pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.n
                 WHERE p.conrelid = c.oid AND p.contype = 'p') AS key,
               (SELECT array_agg(format_type(a.atttypid, NULL)::text ORDER BY k.ord) FROM pg_constraint p
                 CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY AS k(n, ord)
                 JOIN pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.n
                 WHERE p.conrelid = c.oid AND p.contype = 'p') AS key_types
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         ORDER BY 1`);
    return new Map(rows.map((r) => [r.name, {
        columns: r.columns,
        key: r.key,
        intKey: Boolean(r.key && r.key.length === 1 && INTEGER_TYPES.has(r.key_types[0])),
    }]));
}

/**
 * Read one table's rows over `columns`: a fingerprint per row, keyed by its primary key,
 * or for a table without one, how many rows have each fingerprint. With an integer key,
 * only rows up to `upTo` -- a key handed out later belongs to a row added later.
 *
 * @returns {Promise<Object>} { count, maxKey, rows } or { count, bag }.
 */
async function readRows(client, name, shape, columns, upTo = null) {
    const table = ident(name);
    const hash = `left(md5(ROW(${columns.map(ident).join(', ')})::text), ${ROW_HEX})`;
    const total = (await client.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;

    if (!shape.key) {
        const { rows } = await client.query({ text: `SELECT ${hash}, COUNT(*)::int FROM ${table} GROUP BY 1`, rowMode: 'array' });
        return { count: total, bag: Object.fromEntries(rows) };
    }
    const keyText = shape.key.length === 1 ? `${ident(shape.key[0])}::text` : `ROW(${shape.key.map(ident).join(', ')})::text`;
    const limit = shape.intKey && upTo !== null ? `WHERE ${ident(shape.key[0])} <= $1` : '';
    const { rows } = await client.query({
        text: `SELECT ${keyText}, ${hash} FROM ${table} ${limit}`,
        values: limit ? [upTo] : [],
        rowMode: 'array',
    });
    const out = { count: total, rows: Object.fromEntries(rows) };
    if (shape.intKey) {
        out.maxKey = upTo ?? (await client.query(`SELECT MAX(${ident(shape.key[0])})::text AS m FROM ${table}`)).rows[0].m;
    }
    return out;
}

/**
 * A fingerprint of each column for each group of consecutive keys, so a changed row can
 * be put down to the columns that changed. Integer keys only. One key per group while the
 * table is small enough; larger groups beyond that.
 *
 * @returns {Promise<Object|null>} { size, groups: { group: [digest per column] } }.
 */
async function readColumns(client, name, shape, columns, count, upTo, size = null) {
    if (!shape.intKey || upTo === null) return null;
    const key = ident(shape.key[0]);
    const groupSize = size ?? Math.max(1, Math.ceil(count / MAX_GROUPS));
    const digests = columns.map((c) =>
        `left(md5(string_agg(coalesce(md5(${ident(c)}::text), 'n'), '' ORDER BY ${key})), ${COLUMN_HEX})`);
    const { rows } = await client.query({
        text: `SELECT (${key} / ${groupSize})::text, ${digests.join(', ')} FROM ${ident(name)} WHERE ${key} <= $1 GROUP BY 1`,
        values: [upTo],
        rowMode: 'array',
    });
    return { size: groupSize, groups: Object.fromEntries(rows.map(([g, ...d]) => [g, d])) };
}

// ----------------------------------------------------------------------------- snapshot

/** Read everything; the object written to the snapshot file. */
async function snapshot(client) {
    const out = { tool: 'compare-existing-rows', version: 1, takenAt: new Date().toISOString(), identity: await identity(client), tables: {} };
    for (const [name, shape] of await tables(client)) {
        const read = await readRows(client, name, shape, shape.columns);
        const columns = await readColumns(client, name, shape, shape.columns, read.count, read.maxKey ?? null);
        out.tables[name] = { columns: shape.columns, key: shape.key, intKey: shape.intKey, ...read, columnGroups: columns };
    }
    return out;
}

// ----------------------------------------------------------------------------- compare

/**
 * What became of one table's existing rows. Pure: `before` is the snapshot's entry and
 * `after` the same rows read again over the same columns.
 *
 * @param {Object} before - Snapshot entry.
 * @param {Object|null} after - { columns (now), rows|bag, count, columnGroups } or null when the table is gone.
 * @returns {Object} { tableGone, columnsGone, unreadable, gone: [keys], bagGone,
 *   changed: [{key, columns|null, wasEmpty}], added } -- `wasEmpty` lists the changed columns that
 *   held NULL in every row of the group before, which for a group of one row is that row.
 */
function diffTable(before, after) {
    const out = { tableGone: false, columnsGone: [], unreadable: false, gone: [], bagGone: 0, changed: [], added: 0 };
    if (!after) return { ...out, tableGone: true };
    out.columnsGone = before.columns.filter((c) => !after.columns.includes(c));
    // A gone column changes every row's text; which rows lost what can then not be said.
    if (out.columnsGone.length) return { ...out, unreadable: true };

    if (before.bag) {
        for (const h of new Set([...Object.keys(before.bag), ...Object.keys(after.bag)])) {
            out.bagGone += Math.max(0, (before.bag[h] ?? 0) - (after.bag[h] ?? 0));
        }
        out.added = after.count - (before.count - out.bagGone);
        return out;
    }

    let still = 0;
    for (const [key, hash] of Object.entries(before.rows)) {
        const now = after.rows[key];
        if (now === undefined) out.gone.push(key);
        else {
            still += 1;
            if (now !== hash) out.changed.push({ key, columns: null, wasEmpty: [] });
        }
    }
    out.added = after.count - still;

    // Put a changed row down to its columns from its group, when no other row in the group
    // changed or went: then whatever differs in the group is that row.
    if (before.columnGroups && after.columnGroups && out.changed.length) {
        const size = before.columnGroups.size;
        const groupOf = (key) => String(Math.floor(Number(key) / size));
        const touched = new Map();
        for (const key of [...out.gone, ...out.changed.map((c) => c.key)]) touched.set(groupOf(key), (touched.get(groupOf(key)) ?? 0) + 1);
        // How many rows each group held before: an all-NULL column over k rows has one digest.
        const sizes = new Map();
        for (const key of Object.keys(before.rows)) sizes.set(groupOf(key), (sizes.get(groupOf(key)) ?? 0) + 1);
        for (const c of out.changed) {
            const g = groupOf(c.key);
            const was = before.columnGroups.groups[g];
            const is = after.columnGroups.groups[g];
            if (touched.get(g) !== 1 || !was || !is) continue;
            const empty = emptyDigest(sizes.get(g));
            c.columns = before.columns.filter((_, i) => was[i] !== is[i]);
            c.wasEmpty = before.columns.filter((_, i) => was[i] !== is[i] && was[i] === empty);
        }
    }
    return out;
}

/** A column's group digest when all `k` of its rows held NULL, as readColumns computes it. */
function emptyDigest(k) {
    return crypto.createHash('md5').update('n'.repeat(k)).digest('hex').slice(0, COLUMN_HEX);
}

/**
 * Sort one table's differences into expected and not, by the expected-changes entries for it.
 *
 * An entry is `{ table, reason, gone?, changed?, columns?, filled?, tableGone?, columnsGone? }`:
 * - `gone`: `"all"`, or the keys of the rows that may go;
 * - `changed`: `"any"`, or the keys of the rows that may change, in any column;
 * - `columns`: rows may change, but only in these columns -- which needs the check to have
 *   been able to tell which columns a row changed in;
 * - `filled`: rows may change only by a value arriving in these columns where they were
 *   empty (NULL) before -- nothing already recorded overwritten;
 * - `tableGone`: the table may go; `columnsGone`: these columns may go.
 *
 * @returns {{expected: Array<string>, unexpected: Array<string>, used: Set<Object>}}
 */
function judge(name, diff, entries) {
    const expected = [];
    const unexpected = [];
    const used = new Set();
    const find = (pred) => entries.find(pred) ?? null;
    const file = (entry, line) => {
        if (!entry) { unexpected.push(line); return; }
        used.add(entry);
        expected.push(`${line} -- expected: ${entry.reason}`);
    };

    if (diff.tableGone) {
        file(find((e) => e.tableGone), `table ${name} is gone`);
        return { expected, unexpected, used };
    }
    for (const c of diff.columnsGone) file(find((e) => (e.columnsGone ?? []).includes(c)), `${name}.${c} is gone`);
    if (diff.unreadable) {
        file(find((e) => e.gone === 'all' && e.changed === 'any'), `${name}: its rows cannot be compared once a column is gone`);
        return { expected, unexpected, used };
    }
    if (diff.bagGone) file(find((e) => e.gone === 'all'), `${name}: ${diff.bagGone} row(s) gone or changed (the table has no key)`);

    const goneBy = (key) => find((e) => e.gone === 'all' || (Array.isArray(e.gone) && e.gone.map(String).includes(key)));
    const changeBy = (c) => find((e) => e.changed === 'any'
        || (Array.isArray(e.changed) && e.changed.map(String).includes(c.key))
        || (Array.isArray(e.columns) && c.columns !== null && c.columns.every((col) => e.columns.includes(col)))
        || (Array.isArray(e.filled) && c.columns !== null && c.columns.length > 0
            && c.columns.every((col) => e.filled.includes(col) && c.wasEmpty.includes(col))));

    for (const [entry, keys] of byEntry(diff.gone, goneBy)) file(entry, `${name}: ${keys.length} row(s) gone (${listed(keys)})`);
    for (const [entry, rows] of byEntry(diff.changed, changeBy)) {
        file(entry, `${name}: ${rows.length} row(s) changed (${listed(rows.map((r) => `${r.key}: ${columnsOf(r)}`), '; ')})`);
    }
    return { expected, unexpected, used };
}

/** Items grouped by the entry that expects them, null for none, in first-seen order. */
function byEntry(items, entryOf) {
    const out = new Map();
    for (const item of items) {
        const e = entryOf(item);
        if (!out.has(e)) out.set(e, []);
        out.get(e).push(item);
    }
    return out;
}

const listed = (items, sep = ', ') => items.slice(0, LIST).join(sep) + (items.length > LIST ? `${sep}...` : '');
const columnsOf = (r) => (r.columns === null ? 'columns not known'
    : (r.columns.map((c) => (r.wasEmpty.includes(c) ? `${c} (was empty)` : c)).join(', ') || 'no column it can name'));

/** Read the same rows again and compare them with the snapshot. */
async function compare(client, before, entries) {
    const now = await tables(client);
    const lines = [];
    const expected = [];
    const unexpected = [];
    const used = new Set();
    let added = 0;

    for (const [name, was] of Object.entries(before.tables)) {
        const shape = now.get(name);
        let after = null;
        if (shape) {
            const columns = was.columns.filter((c) => shape.columns.includes(c));
            if (columns.length === was.columns.length) {
                // Same key as before: a table whose key changed is compared as it was keyed.
                const as = { ...shape, key: was.key, intKey: was.intKey };
                const read = await readRows(client, name, as, was.columns, was.intKey ? was.maxKey ?? null : null);
                const groups = was.columnGroups
                    ? await readColumns(client, name, as, was.columns, read.count, was.maxKey ?? null, was.columnGroups.size)
                    : null;
                after = { columns: shape.columns, ...read, columnGroups: groups };
            } else {
                after = { columns: shape.columns };
            }
        }
        const diff = diffTable(was, after);
        added += Math.max(0, diff.added);
        const verdict = judge(name, diff, entries.filter((e) => e.table === name));
        verdict.used.forEach((e) => used.add(e));
        expected.push(...verdict.expected);
        unexpected.push(...verdict.unexpected);
        const existing = was.bag ? was.count : Object.keys(was.rows).length;
        const status = verdict.unexpected.length ? 'CHANGED' : (verdict.expected.length ? 'expected' : 'same');
        lines.push(`| ${name} | ${existing} | ${diff.tableGone ? 'gone' : diff.added} | ${status} |`);
    }

    // An expected change that did not happen is worth knowing, though it is not a failure.
    const unused = entries.filter((e) => !used.has(e));
    return { lines, expected, unexpected, unused, added, newTables: [...now.keys()].filter((n) => !before.tables[n]) };
}

/** The report, as Markdown. */
function report(before, afterIdentity, result, expectFile) {
    const who = (i) => `${i.database}${i.name ? ` ("${i.name}")` : ''}, PostgreSQL ${i.server}, ${i.migrations ?? '?'} migrations to ${i.lastMigration ?? '?'}`;
    const out = [
        '# Existing rows, before and after',
        '',
        `- Before: ${who(before.identity)}, taken ${before.takenAt}`,
        `- After: ${who(afterIdentity)}, read ${new Date().toISOString()}`,
        `- Expected changes: ${expectFile ?? 'none given'}`,
        '',
        result.unexpected.length
            ? `**FAILED: ${result.unexpected.length} change(s) to existing rows that nothing expected.**`
            : '**Passed: every existing row is unchanged, apart from the expected changes listed.**',
        '',
    ];
    if (result.unexpected.length) out.push('## Not expected', '', ...result.unexpected.map((l) => `- ${l}`), '');
    if (result.expected.length) out.push('## Expected', '', ...result.expected.map((l) => `- ${l}`), '');
    if (result.unused.length) out.push('## Expected, but did not happen', '', ...result.unused.map((e) => `- ${e.table}: ${e.reason}`), '');
    out.push('## Every table', '', '| Table | Rows before | Rows added | |', '| --- | ---: | ---: | --- |', ...result.lines, '');
    if (result.newTables.length) out.push(`New tables (not compared): ${result.newTables.join(', ')}`, '');
    return out.join('\n');
}

// ----------------------------------------------------------------------------- command line

/** Read `command --name value ...`. */
function parseArgs(argv) {
    const [command, ...rest] = argv;
    const out = { command };
    for (let i = 0; i < rest.length; i++) {
        if (!rest[i].startsWith('--')) throw new Error(`unexpected argument: ${rest[i]}`);
        out[rest[i].slice(2)] = rest[++i];
    }
    return out;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!['snapshot', 'compare'].includes(opts.command)) throw new Error('usage: snapshot --out <file> | compare --before <file> [--expect <file>] [--out <file>]');
    const client = await open(opts);
    try {
        if (opts.command === 'snapshot') {
            if (!opts.out) throw new Error('snapshot needs --out <file>');
            const snap = await snapshot(client);
            fs.writeFileSync(opts.out, zlib.gzipSync(JSON.stringify(snap)));
            const rows = Object.values(snap.tables).reduce((n, t) => n + t.count, 0);
            console.log(`snapshot of ${snap.identity.database}: ${Object.keys(snap.tables).length} tables, ${rows} rows -> ${opts.out}`);
            return 0;
        }
        if (!opts.before) throw new Error('compare needs --before <file>');
        const before = JSON.parse(zlib.gunzipSync(fs.readFileSync(opts.before)));
        const entries = opts.expect ? JSON.parse(fs.readFileSync(opts.expect, 'utf8')).changes : [];
        const result = await compare(client, before, entries);
        const text = report(before, await identity(client), result, opts.expect);
        if (opts.out) fs.writeFileSync(opts.out, text);
        console.log(text);
        return result.unexpected.length ? 1 : 0;
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.end();
    }
}

if (require.main === module) {
    main().then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 2; });
}

module.exports = { diffTable, judge, parseArgs };
