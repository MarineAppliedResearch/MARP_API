/**
 * Verify every pending migration on a restored copy of a database, before it touches the real one.
 *
 * #173. Production `mare_v1` is a scientific record and is far behind `develop`: its
 * pending migrations include the Mosaic review schema (#103) and, since #321, an in-place
 * rewrite of `ml_models`. The rule is that a migration must lose nothing, and the only way
 * to show that about production's data is to run them on a copy of it and compare. This is
 * that run, written down so it is the same run every time:
 *
 * 1. Record what the copy is: PostgreSQL version, the migration ledger, and which
 *    migrations are pending.
 * 2. Before: row counts of the scientific tables; dataset rows whose observation is gone
 *    (the review-schema migration aborts on any, which needs a data-meaning decision);
 *    a checksum of the observations' scientific fields; and a checksum of `ml_models`.
 * 3. Run every pending migration in one pass.
 * 4. After: the counts and the observation checksum must be unchanged, and every
 *    observation must have version 1. `ml_models` is rewritten on purpose (#321), so
 *    every row it changed must carry its originals in `notes`.
 * 5. With `--undo`: undo back to where the copy started, and both checksums must be the
 *    ones it started with -- the migrations are reversible on real data, not only in tests.
 *
 * **It refuses anything that is not a local database.** It runs on a copy restored for the
 * purpose (for example `marp db up --port 5440` and a restore into it), never on the
 * database the copy came from. A written report lands in `.marp/local/`.
 *
 * Usage:
 *   node scripts/verify-migrations-on-copy.js --port 5440 --db mare_v1
 *   node scripts/verify-migrations-on-copy.js --port 5440 --db mare_v1 --undo
 *
 * @fileoverview The pre-production migration check on a restored copy.
 * @author Isaac Travers
 * @module scripts/verify-migrations-on-copy
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Client } = require('pg');

/** The tables whose rows must all still be there afterwards. */
const COUNTED = ['observations', 'keyframes', 'dataset_observations', 'datasets', 'sessions', 'projects', 'ml_models', 'model_species', 'species'];

/** The migration that gives observations a version, which starts every one at 1 (#103). */
const VERSIONS = '20260909120000-add-observations-version-and-model.js';

/** The observation fields a scientist reads, which no migration may change. */
const SCIENTIFIC = ['comname', 'taxserial', 'taxReview', 'sizereview', 'tc', 'etc', 'mediaPosition', 'actualPosition', 'frame'];

const arg = (name, fallback = null) => {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : fallback;
};

const host = arg('--host', '127.0.0.1');
const port = Number(arg('--port', process.env.DB_PORT));
const database = arg('--db', process.env.DB_NAME);
const undo = process.argv.includes('--undo');

const lines = [];
const say = (line = '') => { console.log(line); lines.push(line); };

/** A query's rows. */
async function rows(client, sql, values) {
    return (await client.query(sql, values)).rows;
}

/** Which of `names` the table has, quoted for SQL. */
async function present(client, table, names) {
    const found = new Set((await rows(client,
        'SELECT column_name FROM information_schema.columns WHERE table_name = $1', [table])).map((r) => r.column_name));
    return names.filter((name) => found.has(name)).map((name) => `"${name}"`);
}

/** One digest over a table's chosen columns, order-independent. */
async function checksum(client, table, columns, key) {
    if (!columns.length) return null;
    const [row] = await rows(client,
        `SELECT md5(string_agg(md5(ROW(${columns.join(', ')})::text), '' ORDER BY ${key})) AS digest, COUNT(*)::int AS n FROM ${table}`);
    return `${row.digest} over ${row.n}`;
}

/**
 * Every project's name, and how many rows in each referring table point at it.
 *
 * The referring tables are read from the database's own foreign keys, so a table
 * that starts pointing at projects later is counted without anyone listing it.
 * `project_aliases` is left out: it records merges rather than holding survey rows.
 */
async function projectReferences(client) {
    const exists = (await rows(client, "SELECT to_regclass('projects') AS t"))[0].t;
    if (!exists) return { names: new Map(), refs: new Map(), tables: [], digest: null };
    const names = new Map((await rows(client, 'SELECT project_id, name FROM projects')).map((r) => [r.project_id, r.name]));
    const fks = await rows(client, `
        SELECT child.relname AS "table", col.attname AS "column"
          FROM pg_constraint c
          JOIN pg_class child ON child.oid = c.conrelid
          JOIN pg_class parent ON parent.oid = c.confrelid
          JOIN pg_attribute col ON col.attrelid = c.conrelid AND col.attnum = c.conkey[1]
         WHERE c.contype = 'f' AND parent.relname = 'projects' AND child.relname <> 'project_aliases'
         ORDER BY 1, 2`);
    const refs = new Map();
    for (const { table, column } of fks) {
        for (const r of await rows(client, `SELECT "${column}" AS id, COUNT(*)::int AS n FROM "${table}" WHERE "${column}" IS NOT NULL GROUP BY 1`)) {
            const key = `${table}.${column}`;
            if (!refs.has(r.id)) refs.set(r.id, {});
            refs.get(r.id)[key] = r.n;
        }
    }
    const [d] = await rows(client, "SELECT md5(string_agg(project_id || '|' || name, ',' ORDER BY project_id)) AS digest FROM projects");
    return { names, refs, tables: fks.map((f) => `${f.table}.${f.column}`), digest: d.digest };
}

/**
 * Whether a drop in `projects` is a recorded merge rather than a loss (#393).
 *
 * Duplicate projects are merged: the extra rows go and everything that pointed at them
 * is re-pointed at the survivor. That shrinks `projects` and loses nothing, but only if
 * every part of it can be shown. Each removed project must be in `project_aliases` under
 * its old name, pointing at a survivor that still exists; no table may hold fewer
 * references to projects than before; each survivor must now hold exactly its own
 * references plus those of the projects merged into it; and every other project's
 * references must be untouched. Anything else is a loss and fails.
 *
 * @returns {Promise<Array<{ok: boolean, text: string}>>} One line per thing proven or not.
 */
async function proveProjectMerge(client, before, after) {
    const removed = [...before.names.keys()].filter((id) => !after.names.has(id));
    const out = [];
    const aliasTable = (await rows(client, "SELECT to_regclass('project_aliases') AS t"))[0].t;
    if (!aliasTable) return [{ ok: false, text: `${removed.length} project(s) removed with no project_aliases table to record them` }];

    const aliases = await rows(client, 'SELECT alias, project_id, former_project_id FROM project_aliases');
    const survivorOf = new Map();
    for (const id of removed) {
        const a = aliases.find((x) => x.former_project_id === id);
        const ok = Boolean(a) && a.alias === before.names.get(id) && after.names.has(a.project_id);
        out.push({ ok, text: `project ${id} "${before.names.get(id)}" recorded as an alias of ${a ? `${a.project_id} "${after.names.get(a.project_id)}"` : 'nothing'}` });
        if (a) survivorOf.set(id, a.project_id);
    }

    const total = (snap, key) => [...snap.refs.values()].reduce((n, r) => n + (r[key] || 0), 0);
    const tables = [...new Set([...before.tables, ...after.tables])];
    for (const key of tables) {
        const b = total(before, key);
        const a = total(after, key);
        out.push({ ok: a >= b, text: `${key}: ${b} -> ${a} rows pointing at a project` });
    }

    let moved = 0;
    // Every surviving project: its own references, plus those of any project merged into it.
    for (const id of after.names.keys()) {
        // A table a pending migration created holds rows it seeded, not rows moved by a merge.
        for (const key of before.tables) {
            const expected = (before.refs.get(id)?.[key] || 0)
                + removed.filter((r) => survivorOf.get(r) === id).reduce((n, r) => n + (before.refs.get(r)?.[key] || 0), 0);
            const got = after.refs.get(id)?.[key] || 0;
            if (got !== expected) {
                out.push({ ok: false, text: `project ${id} "${after.names.get(id)}": ${key} holds ${got}, expected ${expected}` });
            }
        }
    }
    for (const r of removed) moved += Object.values(before.refs.get(r) || {}).reduce((n, x) => n + x, 0);
    out.push({ ok: out.every((x) => x.ok), text: `${removed.length} project(s) merged; ${moved} row(s) that pointed at them now point at their survivor` });
    return out;
}

/** What the copy holds now. */
async function snapshot(client) {
    const counts = {};
    for (const table of COUNTED) {
        const exists = (await rows(client, 'SELECT to_regclass($1) AS t', [table]))[0].t;
        counts[table] = exists ? (await rows(client, `SELECT COUNT(*)::int AS n FROM ${table}`))[0].n : null;
    }
    const obsColumns = await present(client, 'observations', SCIENTIFIC);
    const modelColumns = (await rows(client,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'ml_models' AND column_name NOT IN ('updated_at') ORDER BY ordinal_position"))
        .map((r) => `"${r.column_name}"`);
    // Which rows each of these holds, so a row that goes can be named and looked for.
    const ids = {};
    for (const table of ['species', 'ml_models', 'model_species']) {
        if (counts[table] !== null) ids[table] = new Set((await rows(client, `SELECT id FROM ${table}`)).map((r) => r.id));
    }
    return {
        counts,
        ids,
        observations: await checksum(client, 'observations', obsColumns, 'observation_id'),
        observationColumns: obsColumns,
        models: await checksum(client, 'ml_models', modelColumns, 'id'),
        projects: await projectReferences(client),
    };
}

/** Run sequelize-cli against the copy. */
function cli(args) {
    const env = { ...process.env, DB_HOST: host, DB_PORT: String(port), DB_NAME: database };
    return execFileSync(process.execPath, [require.resolve('sequelize-cli/lib/sequelize'), ...args],
        { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function main() {
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
        throw new Error(`refusing ${host}: this runs on a local restored copy, never on the database it came from`);
    }
    if (!port || !database) throw new Error('name the copy: --port <port> --db <database>');

    const client = new Client({ host, port, database, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
    await client.connect();

    say(`# Migration check on ${database} at ${host}:${port}, ${new Date().toISOString()}`);
    say(`PostgreSQL ${(await rows(client, 'SHOW server_version'))[0].server_version}`);

    const ledger = (await rows(client, 'SELECT name FROM "SequelizeMeta" ORDER BY name')).map((r) => r.name);
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.js')).sort();
    const pending = files.filter((file) => !ledger.includes(file));
    const gone = ledger.filter((name) => !files.includes(name));
    say(`Ledger: ${ledger.length} rows; ${gone.length} name files that are not in this checkout; ${pending.length} pending.`);
    for (const file of pending) say(`  pending: ${file}`);

    const orphans = (await rows(client, `SELECT COUNT(*)::int AS n FROM dataset_observations d
        WHERE NOT EXISTS (SELECT 1 FROM observations o WHERE o.observation_id = d.observation_id)`))[0].n;
    say(`Dataset rows whose observation is gone: ${orphans}${orphans ? '  <-- stop: what these rows meant is a decision, not a migration' : ''}`);

    const before = await snapshot(client);
    say(`Before: ${JSON.stringify(before.counts)}`);
    say(`  observations (${before.observationColumns.join(', ')}): ${before.observations}`);
    say(`  ml_models: ${before.models}`);

    let failed = 0;
    const check = (ok, text) => { say(`${ok ? '  ok  ' : '  FAIL'} ${text}`); if (!ok) failed += 1; };

    if (orphans) {
        check(false, 'orphaned dataset rows: not migrating');
    } else if (!pending.length) {
        say('Nothing pending.');
    } else {
        say('Migrating, in one pass...');
        cli(['db:migrate']);
        const after = await snapshot(client);
        say(`After: ${JSON.stringify(after.counts)}`);
        for (const table of COUNTED) {
            if (table === 'projects' && after.counts[table] < before.counts[table]) {
                say(`  ....  projects: ${before.counts[table]} -> ${after.counts[table]}, which is only right as a recorded merge:`);
                for (const line of await proveProjectMerge(client, before.projects, after.projects)) check(line.ok, `  ${line.text}`);
                continue;
            }
            // Migrations add species (#393's archived lists); none may take one away.
            if (table === 'species' && after.counts[table] > before.counts[table]) {
                const kept = [...before.ids.species].every((id) => after.ids.species.has(id));
                check(kept, `species: ${before.counts[table]} -> ${after.counts[table]}, every species there before still there`);
                continue;
            }
            // #379 removes models with no weights, copying each row into legacy_model_archive first.
            if (['ml_models', 'model_species'].includes(table) && after.counts[table] < before.counts[table]) {
                const goneIds = [...before.ids[table]].filter((id) => !after.ids[table].has(id));
                const archived = new Set((await rows(client,
                    "SELECT (row->>'id')::int AS id FROM legacy_model_archive WHERE source_table = $1", [table])).map((r) => r.id));
                const lost = goneIds.filter((id) => !archived.has(id));
                check(!lost.length, `${table}: ${before.counts[table]} -> ${after.counts[table]}, the ${goneIds.length} removed kept in legacy_model_archive (#379)`
                    + (lost.length ? `; NOT archived: ${lost.slice(0, 10).join(', ')}` : ''));
                continue;
            }
            check(after.counts[table] === before.counts[table], `${table}: ${before.counts[table]} -> ${after.counts[table]}`);
        }
        check(after.observations === before.observations, `observations' scientific fields unchanged (${after.observations})`);

        /* Only right after the migration that adds versions: on a copy that already had
           them, an observation edited since is rightly past 1. */
        if (pending.includes(VERSIONS)) {
            const versioned = (await rows(client, "SELECT COUNT(*)::int AS n FROM observations WHERE version IS DISTINCT FROM 1"))[0].n;
            check(versioned === 0, `every observation at version 1 (${versioned} not)`);
        }

        const rewritten = (await rows(client, "SELECT COUNT(*)::int AS n FROM ml_models WHERE notes LIKE '%Before #321:%'"))[0].n;
        say(`  ml_models rows rewritten by #321, originals in notes: ${rewritten}`);

        if (undo) {
            // Only what this run applied, newest first. `undo:all --to` would also undo a
            // migration the copy already had that sorts after the first pending one -- production
            // took 5.0.1's 20261007 hotfix before 20261006 -- and that is not this run's to undo.
            say(`Undoing the ${pending.length} migration(s) this run applied, newest first...`);
            for (const name of [...pending].reverse()) cli(['db:migrate:undo', '--name', name]);
            const restored = await snapshot(client);
            check(restored.observations === before.observations, 'observations checksum back to the start');
            check(restored.models === before.models, 'ml_models checksum back to the start: #321 lost nothing');
            for (const table of COUNTED) check(restored.counts[table] === before.counts[table], `${table} back to ${before.counts[table]}`);
            check(restored.projects.digest === before.projects.digest, 'every project back under its own id and name');
        }
    }

    say(failed ? `\n${failed} check(s) FAILED` : '\nEvery check passed.');
    await client.end();

    const out = path.join(__dirname, '..', '.marp', 'local', `migration-check-${database}-${port}-${Date.now()}.md`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, lines.join('\n') + '\n');
    console.log(`Report: ${out}`);
    process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 2;
});
