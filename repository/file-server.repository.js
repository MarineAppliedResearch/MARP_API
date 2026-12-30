/**
 * The file servers MARP knows, which files each keeps, and what each still has to catch up on
 * (MARP#40).
 *
 * @module repository/file-server
 */

'use strict';

const crypto = require('crypto');
const db = require('../model');

const CLIENT_NAME = 'MARP File Servers';
const MOST_WAITING = 50;             // joining needs no sign-in, so it cannot be allowed to fill the database
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

const { SELECT } = db.Sequelize.QueryTypes;
// Asked every few seconds, so not written in the log.
const read = (sql, replacements = {}, transaction = undefined) => db.sequelize.query(sql, { replacements, transaction, type: SELECT, logging: false });
const run = (sql, replacements = {}, transaction = undefined) => db.sequelize.query(sql, { replacements, transaction, logging: false });
/** The migration has not run: MARP goes on with the one file server in .env. */
const noTables = (error) => (error.original || error).code === '42P01';

/**
 * Everything there is to know, in one go.
 *
 * @param {boolean} fromEnv - Whether .env names a file server. It gets a row the first time.
 */
async function load(fromEnv) {
    try {
        const all = () => Promise.all([
            read('SELECT * FROM file_servers ORDER BY id'), read('SELECT name, mode FROM file_server_groups'),
            read('SELECT group_name, file_server_id, task, task_at, task_done FROM file_server_members ORDER BY file_server_id'),
            read('SELECT file_server_id, COUNT(*) AS files FROM file_server_missed GROUP BY file_server_id'),
        ]);
        let [servers, groups, members, missed] = await all();
        if (fromEnv && !servers.some((s) => s.from_env)) {
            await run("INSERT INTO file_servers (from_env, name, state) VALUES (TRUE, 'File server', 'used') ON CONFLICT DO NOTHING");
            [servers, groups, members, missed] = await all();
        }
        return { servers, groups, members, missed: new Map(missed.map((m) => [m.file_server_id, Number(m.files)])) };
    } catch (error) {
        if (!noTables(error)) throw error;
        return { servers: [], groups: [], members: [], missed: new Map() };
    }
}

const get = async (id) => (await read('SELECT * FROM file_servers WHERE id = :id', { id }))[0] || null;
const byArea = async (uid, area) => (await read('SELECT * FROM file_servers WHERE server_uid = :uid AND area = :area', { uid, area }))[0] || null;
const byToken = async (tokenId) => (await read('SELECT * FROM file_servers WHERE service_token_id = :tokenId', { tokenId }))[0] || null;
/** MARP's own file server. With `make`, it gets a row the first time. Null before the migration has run. */
async function builtInRow(make = false) {
    try {
        const find = async () => (await read('SELECT * FROM file_servers WHERE built_in'))[0] || null;
        const row = await find();
        if (row || !make) return row;
        await run("INSERT INTO file_servers (built_in, name, name_is_set) VALUES (TRUE, 'This MARP', TRUE) ON CONFLICT DO NOTHING");
        return await find();
    } catch (error) { if (noTables(error)) return null; throw error; }
}
const envRow = async () => (await read('SELECT * FROM file_servers WHERE from_env'))[0] || null;

const REPORTED = ['name', 'address', 'certificate', 'version', 'storage_state', 'disk_total_bytes', 'disk_free_bytes', 'disk_keep_free_bytes', 'program_commit', 'program_release', 'update_state', 'update_reason'];
/** Set columns of one server. Only names written here ever reach the statement. */
const WRITABLE = new Set([...REPORTED, 'server_uid', 'area', 'state', 'address_is_set', 'name_is_set', 'sealed_key', 'public_url', 'removals_server', 'removals_after', 'chosen', 'emptied', 'service_token_id', 'changed_by_user_id']);
async function update(id, fields, { seen = false, transaction } = {}) {
    const names = Object.keys(fields).filter((name) => fields[name] !== undefined);
    for (const name of names) if (!WRITABLE.has(name)) throw new Error(`file_servers.${name} is not one to write.`);
    const sets = names.map((name) => `${name} = :${name}`);
    if (seen) sets.push('last_seen_at = NOW()');
    if ('changed_by_user_id' in fields) sets.push('changed_at = NOW()');
    if (sets.length) await run(`UPDATE file_servers SET ${sets.join(', ')} WHERE id = :id`, { ...fields, id }, transaction);
}

/**
 * Give a file server a credential of its own, as a GPU worker is given one. Any it had stops working.
 *
 * @param {Object|null} row - Its row, or null for a new one, which then waits to be used.
 * @returns {Promise<{id: number, credential: string}|null>} Null when too many are waiting already.
 */
async function join(row, fields) {
    return db.sequelize.transaction(async (transaction) => {
        let id = row && row.id;
        if (!id) {
            const [{ waiting }] = await read("SELECT COUNT(*) AS waiting FROM file_servers WHERE state = 'waiting' AND NOT built_in", {}, transaction);
            if (Number(waiting) >= MOST_WAITING) return null;
            const [made] = await read('INSERT INTO file_servers (name, server_uid, area) VALUES (:name, :server_uid, :area) RETURNING id', { name: fields.name, server_uid: fields.server_uid, area: fields.area }, transaction);
            id = made.id;
        }
        const [client] = await db.service_clients.findOrCreate({
            where: { name: CLIENT_NAME }, transaction,
            defaults: { description: 'Individually revocable credentials for file servers that have joined.', status: 'active' },
        });
        const credential = `svc_${crypto.randomBytes(32).toString('base64url')}`;
        const token = await db.service_tokens.create({ service_client_id: client.service_client_id, token_prefix: credential.slice(0, 12), token_hash: hash(credential) }, { transaction });
        await update(id, { ...fields, service_token_id: token.service_token_id }, { seen: true, transaction });
        if (row && row.service_token_id) await db.service_tokens.update({ revoked_at: new Date() }, { where: { service_token_id: row.service_token_id }, transaction });
        return { id, credential };
    });
}

/* ------------------------------------------------------------------ which files are where */

/** Write how one group is arranged: its mode, and each member with what it has to do. */
async function arrange(group, mode, members, userId) {
    await db.sequelize.transaction(async (transaction) => {
        await run(`INSERT INTO file_server_groups (name, mode, changed_by_user_id) VALUES (:group, :mode, :userId)
            ON CONFLICT (name) DO UPDATE SET mode = :mode, changed_by_user_id = :userId, changed_at = NOW()`, { group, mode, userId: userId ?? null }, transaction);
        await run('DELETE FROM file_server_members WHERE group_name = :group', { group }, transaction);
        for (const { id, task, task_at: at = null, task_done: done = 0 } of members) {
            await run('INSERT INTO file_server_members (group_name, file_server_id, task, task_at, task_done) VALUES (:group, :id, :task, :at, :done)', { group, id, task: task ?? null, at, done }, transaction);
        }
    });
}

const progress = (group, id, task, at, done) => run('UPDATE file_server_members SET task_at = :at, task_done = :done WHERE group_name = :group AND file_server_id = :id AND task = :task', { group, id, task, at, done });
/** What it had to do is done. One that has handed everything over is no longer a member. */
const finish = (group, id, task) => run(task === 'leave'
    ? "DELETE FROM file_server_members WHERE group_name = :group AND file_server_id = :id AND task = 'leave'"
    : 'UPDATE file_server_members SET task = NULL, task_at = NULL, task_done = 0 WHERE group_name = :group AND file_server_id = :id AND task = :task', { group, id, task });

/* --------------------------------------------------------- what happened while one was away */

/** Remember that a server was away when a file was stored or deleted. The latest is what counts. */
const miss = (id, kind, path, action) => run(`INSERT INTO file_server_missed (file_server_id, kind, path, action) VALUES (:id, :kind, :path, :action)
    ON CONFLICT (file_server_id, kind, path) DO UPDATE SET action = :action, number = nextval('file_server_missed_number_seq')`, { id, kind, path, action });
const missed = (id, limit = 500) => read('SELECT number, kind, path, action FROM file_server_missed WHERE file_server_id = :id ORDER BY number LIMIT :limit', { id, limit });
/** Whether a server was away when this file, or a folder it is in, was last changed. */
const wasMissed = async (id, kind, path) => {
    const folders = path.split('/').slice(0, -1).map((_, i, parts) => `${parts.slice(0, i + 1).join('/')}/`);
    return (await read('SELECT 1 FROM file_server_missed WHERE file_server_id = :id AND kind = :kind AND path IN (:paths) LIMIT 1', { id, kind, paths: [path, ...folders] })).length > 0;
};
const caughtUp = (id, kind, path, number) => run('DELETE FROM file_server_missed WHERE file_server_id = :id AND kind = :kind AND path = :path AND number = :number', { id, kind, path, number });
const forgetMissed = (id, kinds) => run('DELETE FROM file_server_missed WHERE file_server_id = :id AND kind IN (:kinds)', { id, kinds });

module.exports = { load, get, byArea, byToken, envRow, builtInRow, update, join, arrange, progress, finish, miss, missed, wasMissed, caughtUp, forgetMissed };
