/**
 * Leaves the file server tables exactly as they were found, whatever a test does to them. The
 * database a test runs on may have file servers of its own.
 */

'use strict';

const CLIENT = "name = 'MARP File Servers'";
const OURS = `service_client_id IN (SELECT service_client_id FROM service_clients WHERE ${CLIENT})`;
const TABLES = ['file_servers', 'file_server_groups', 'file_server_members', 'file_server_missed'];

const db = () => require('../../model');
const run = (sql, replacements = {}) => db().sequelize.query(sql, { replacements });
let was = null;

/** Every row as text, so that putting it back loses no digit of a time. */
async function remember() {
    was = {};
    for (const [table, where] of [...TABLES.map((t) => [t, 'TRUE']), ['service_clients', CLIENT], ['service_tokens', OURS]]) {
        const [[{ rows }]] = await run(`SELECT COALESCE(json_agg(t), '[]')::text AS rows FROM ${table} t WHERE ${where}`);
        was[table] = rows;
    }
}

const clear = async () => { for (const table of [...TABLES].reverse()) await run(`DELETE FROM ${table}`); };
const mine = () => `service_token_id NOT IN (SELECT service_token_id FROM json_populate_recordset(NULL::service_tokens, :tokens))`;

/** As they are on a new database: the row for .env, and everything spread. */
async function start() {
    await clear();
    await run(`DELETE FROM service_tokens WHERE ${OURS} AND ${mine()}`, { tokens: was.service_tokens });
    await run("INSERT INTO file_servers (from_env, name, state) VALUES (TRUE, 'File server', 'used')");
}

async function putBack() {
    await new Promise((done) => setTimeout(done, 200));           // the last use of a token is written after its answer
    await clear();
    await run(`DELETE FROM service_tokens WHERE ${OURS} AND ${mine()}`, { tokens: was.service_tokens });
    for (const table of TABLES) await run(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, :rows)`, { rows: was[table] });
    if (was.service_clients === '[]') await run(`DELETE FROM service_clients WHERE ${CLIENT}`);
    else await run('UPDATE service_clients c SET "updatedAt" = o."updatedAt", last_used_at = o.last_used_at FROM json_populate_recordset(NULL::service_clients, :rows) o WHERE c.service_client_id = o.service_client_id', { rows: was.service_clients });
}

module.exports = { remember, start, putBack };
