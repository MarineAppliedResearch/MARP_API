/**
 * Exports the processed MPA survey database (the biologists' PostgreSQL `mpa_database`) into the
 * import package, one folder per project, for `scripts/load-position-data.js --package`.
 *
 *   node scripts/export-mpa-database.js --dump <mpa_database_*.dump> --db <database> --out <package dir>
 *       [--host 127.0.0.1] [--port 5432] [--user <user>] [--psql <path to psql>]
 *
 * `--db` is a database the dump has been restored into (`pg_restore -d <db> -t fish1sec -t invert1sec
 * -t habitat -t invertseg_1sec -t rovanalysis -t stereosize <dump>`). `--dump` is only read to name the
 * source and to checksum it, so every loaded row can be traced back to the file it came from.
 *
 * Each project gets `<out>/mpa_database <Project>/` holding the six tables' rows for that project
 * as CSV, and a `source.json` naming the dump and the project. The rows with no project are written
 * to `mpa_database (no project)/` for review; the manifest does not load that folder.
 *
 * Read only: it selects from the restored database and writes files; it changes no database.
 * The output is survey data: it goes in a git-ignored folder (`.marp/local/`), never the repository.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const TABLES = ['rovanalysis', 'fish1sec', 'invert1sec', 'habitat', 'invertseg_1sec', 'stereosize'];

function args(argv) {
    const a = {};
    for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1];
    for (const k of ['dump', 'db', 'out']) if (!a[k]) throw new Error(`--${k} is required; see the top of this file.`);
    return { host: '127.0.0.1', port: '5432', user: process.env.DB_USER || 'postgres', psql: 'psql', ...a };
}

function sha256(file) {
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(8 << 20); let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    fs.closeSync(fd);
    return h.digest('hex');
}

function main() {
    const a = args(process.argv.slice(2));
    const psql = (sql) => execFileSync(a.psql, ['-h', a.host, '-p', a.port, '-U', a.user, '-d', a.db, '-X', '-At', '-c', sql],
        { encoding: 'utf8', env: process.env, maxBuffer: 64 << 20 });
    const dumpSha = sha256(a.dump);
    const dumpName = path.basename(a.dump);
    const projects = psql(TABLES.map((t) => `SELECT DISTINCT coalesce("Project", '') FROM ${t}`).join(' UNION ') + ' ORDER BY 1')
        .split('\n').map((s) => s.trim()).filter((s, i, all) => all.indexOf(s) === i && s !== undefined);
    for (const project of projects) {
        const label = project || '(no project)';
        const dir = path.join(a.out, `mpa_database ${label}`.replace(/[\\/:*?"<>|]/g, '_'));
        fs.mkdirSync(dir, { recursive: true });
        for (const t of TABLES) {
            const where = project ? `"Project" = '${project.replace(/'/g, "''")}'` : `coalesce("Project", '') = ''`;
            const file = path.join(dir, `${t}.csv`).replace(/\\/g, '/');
            psql(`\\copy (SELECT * FROM ${t} WHERE ${where}) TO '${file.replace(/'/g, "''")}' WITH (FORMAT csv, HEADER true)`);
        }
        // One import per project: its checksum is the dump's and the project's together.
        fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({
            source_file: `${dumpName.replace(/_\d{4}-\d{2}-\d{2}_\d{4}\.dump$/, '')} ${label}`,
            source_sha256: crypto.createHash('sha256').update(`${dumpSha}|${label}`).digest('hex'),
            dump_file: dumpName, dump_sha256: dumpSha, project: project || null, exported_at: new Date().toISOString(),
        }, null, 2));
        const sizes = TABLES.map((t) => `${t} ${Math.round(fs.statSync(path.join(dir, `${t}.csv`)).size / 1024)} KB`).join(', ');
        console.log(`${label}: ${sizes}`);
    }
}

main();
