/**
 * File servers joining this MARP, phoning home, and being set up (MARP#40).
 *
 * It works as it does for GPU workers. A file server is given MARP's address and joins with no
 * code. It is given a credential of its own, and reports with it every few seconds. **Until an
 * administrator uses it, nothing is stored on it and MARP never connects to it.** One that
 * should not be there is removed, and stays removed however often it asks.
 *
 * @module service/file-servers/joining
 */

'use strict';

const crypto = require('crypto');
const os = require('os');
const { ApiError, ERROR_CODES } = require('../../middleware/error-contract.middleware');
const repository = require('../../repository/file-server.repository');
const fileServer = require('../file-server.service');
const builtIn = require('./built-in');
const { Client } = require('./client');
const { GROUPS } = require('./groups');
const { seal, unseal } = require('./secret');
const standby = require('./standby');
const updates = require('./updates');

const HEARTBEAT_SECONDS = 10;
const UPDATE_STATES = new Set(['current', 'fetching', 'restarting', 'failed', 'by hand']);
const HERE_MS = 45000;               // heard from within this long is here now

const bad = (message) => { throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message); };
const conflict = (message) => { throw new ApiError(409, ERROR_CODES.CONFLICT, message); };
const text = (body, name, most, needed = true) => {
    const value = body[name];
    if (value === undefined || value === null || value === '') return needed ? bad(`${name} is needed.`) : null;
    if (typeof value !== 'string' || value.length > most) bad(`${name} must be text, up to ${most} characters.`);
    return value;
};
const bytes = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const marpName = () => String(process.env.MARP_NAME || '').trim() || os.hostname();
const sameKey = (a, b) => Boolean(a && b) && crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

/** An address and port, and nothing after them. */
function origin(value, { secure = false } = {}) {
    let url;
    try { url = new URL(value); } catch (error) { bad('That is not a web address.'); }
    if (secure && url.protocol !== 'https:') bad('The address must start with https://');
    if (!['http:', 'https:'].includes(url.protocol)) bad('The address must start with http:// or https://');
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') bad('Give only the address and port, such as https://192.0.2.10:3100');
    return url.origin;
}

/** What a file server says about itself, and where it can be reached. */
function reported(body, from) {
    const port = body.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad('port is a whole number.');
    const ip = String(from || '').replace(/^::ffff:/, '');
    const host = text(body, 'address', 255, false) || ip;
    const certificate = text(body, 'certificate', 20000, false);
    const disk = body.disk || {};
    return {
        name: text(body, 'name', 255), version: text(body, 'version', 64, false), storage_state: text(body, 'storage_state', 32, false),
        address: origin(`${body.secure ? 'https' : 'http'}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`), certificate,
        disk_total_bytes: bytes(disk.total_bytes), disk_free_bytes: bytes(disk.free_bytes), disk_keep_free_bytes: bytes(disk.keep_free_bytes),
        // One from before there were updates says none of this.
        program_commit: /^[0-9a-f]{40}$/.test(body.commit) ? body.commit : null, program_release: bytes(body.release),
        update_state: UPDATE_STATES.has(body.update_state) ? body.update_state : null, update_reason: body.update_reason ? String(body.update_reason).slice(0, 500) : null,
    };
}

/** What a report may change. A name or address an administrator has set stays as it is. */
function changes(row, report) {
    const { address, name, ...rest } = report;
    return { ...rest, ...(row.from_env || row.built_in || row.address_is_set ? {} : { address }), ...(row.name_is_set ? {} : { name }) };
}

/**
 * A file server asks to join.
 *
 * @param {string} from - The address it called from.
 * @returns {Promise<{credential: string, state: string, marp_name: string, heartbeat_seconds: number}>}
 */
async function join(body, from) {
    const uid = text(body, 'server_id', 64);
    const area = text(body, 'area', 64);
    const key = text(body, 'key', 256);
    if (key.length < 32) bad('key must be at least 32 characters.');
    const report = reported(body, from);

    const env = String(process.env.MARP_FILES_KEY || '').trim();
    let row;
    if (sameKey(key, env) && process.env.MARP_FILES_URL) {
        await fileServer.ready(true);                          // which gives it its row
        row = await repository.envRow();
    } else if (sameKey(key, builtIn.connection()?.key)) {
        row = await repository.builtInRow(true);
    } else {
        row = await repository.byArea(uid, area);
        const had = row && !row.from_env && !row.built_in ? unseal(row.sealed_key) : null;
        if (row && (row.from_env || row.built_in)) conflict('That file server is set up on MARP itself, with another key.');
        // Whoever knows its id could otherwise take its place, and be sent its files.
        if (row && row.state === 'used' && !sameKey(key, had) && !await isIt(row, key)) conflict('That file server has joined already with another key. An administrator has to remove it first.');
    }
    const joined = await repository.join(row, {
        server_uid: uid, area, ...(row ? changes(row, report) : report), ...(row && (row.from_env || row.built_in) ? {} : { sealed_key: seal(key) }),
    });
    if (!joined) throw new ApiError(429, ERROR_CODES.RATE_LIMITED, 'Too many file servers are waiting already. An administrator has to use or remove some.');
    await fileServer.ready(true);
    return { credential: joined.credential, state: row ? row.state : 'waiting', marp_name: marpName(), heartbeat_seconds: HEARTBEAT_SECONDS };
}

/** Whether the server at the address MARP knows takes this key, when MARP can no longer read its own. */
async function isIt(row, key) {
    if (unseal(row.sealed_key) || !row.address) return false;
    try { return (await new Client({ url: row.address, key, certificate: row.certificate }).status()).id === row.server_uid; } catch (error) { return false; }
}

/** A file server says how it is. */
async function heartbeat(tokenId, body, from) {
    const row = tokenId ? await repository.byToken(tokenId) : null;
    if (!row) throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This credential does not belong to a file server.');
    if (row.state === 'removed') throw new ApiError(410, 'REMOVED', 'An administrator removed this file server.');
    const report = reported(body, from);
    await repository.update(row.id, changes(row, report), { seen: true });
    updates.heard(row.id, report.update_state);
    const program = updates.offerTo(row, report);
    return { state: row.state, marp_name: marpName(), heartbeat_seconds: HEARTBEAT_SECONDS, ...(program ? { program } : {}) };
}

/** The version of the file server MARP carries, for one that is in use here. */
async function programFor(tokenId) {
    const row = tokenId ? await repository.byToken(tokenId) : null;
    if (!row || row.state !== 'used') throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'Only a file server in use here may fetch that.');
    const program = updates.carried();
    if (!program) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'This MARP carries none.');
    return program;
}

/* ------------------------------------------------------------------------ the admin page */

const number = (value) => (value === null || value === undefined ? null : Number(value));

/** Every file server and how each group is arranged. Asks the ones in use how they are now. */
async function overview() {
    const { servers, groups } = await fileServer.ready(true);
    const list = await Promise.all([...servers.values()].map(async (s) => {
        const used = s.state === 'used';
        const now = used ? await fileServer.look(s) : {};
        const marps = now.answering ? await s.client.marps().catch(() => null) : null;
        const mine = marps && (marps.find((m) => m.id === s.area) || (marps.length === 1 ? marps[0] : null));
        const at = s.last_seen_at ? new Date(s.last_seen_at) : null;
        return {
            id: s.id, name: s.name, state: s.built_in && !used ? 'standby' : s.state, fromEnv: s.from_env, builtIn: s.built_in, address: used && s.client ? s.client.url.origin : s.address, addressIsSet: s.address_is_set, publicUrl: s.public_url ?? null,
            answering: used ? now.answering : Boolean(at) && Date.now() - at < HERE_MS, error: (s.built_in && builtIn.status().problem) || now.error || null, lastSeenAt: at, version: now.version ?? s.version, startedAt: now.startedAt ?? null,
            storage: now.storage ?? (s.storage_state ? { state: s.storage_state } : null),
            disk: now.disk ?? { totalBytes: number(s.disk_total_bytes), freeBytes: number(s.disk_free_bytes), keepFreeBytes: number(s.disk_keep_free_bytes) },
            backups: (now.backups ?? []).map((b) => ({ ...b, groups: Object.keys(GROUPS).filter((name) => GROUPS[name].kinds.every((k) => b.kinds.includes(k))) })), choosesBackups: Boolean(now.answering && now.manages && now.backups), missed: s.missed ?? 0,
            update: s.built_in || !s.update_state ? null : { state: s.update_state, reason: s.update_reason, behind: Boolean(updates.carried()) && updates.carried().release > number(s.program_release) },
            released: number(s.program_release) ? new Date(number(s.program_release) * 1000) : null,
            phoneHome: mine ? mine.phoneHome : null, manages: Boolean(mine && mine.manages) && !s.built_in,
            files: mine ? mine.files : null, bytes: mine ? mine.bytes : null,
            otherMarps: mine && mine.manages ? marps.filter((m) => m !== mine) : [],
        };
    }));
    return {
        marpName: marpName(),
        servers: list,
        groups: Object.entries(GROUPS).map(([name, { label, limited = false }]) => {
            const { mode, members } = groups.get(name);
            return { name, label, limited, mode, older: require('./older-files').progressOf(name), members: members.map((m) => ({ id: m.server.id, task: m.task, done: m.taskDone })) };
        }),
    };
}

async function mustGet(id) {
    const { servers } = await fileServer.ready(true);
    const server = servers.get(Number(id));
    if (!server) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'There is no such file server.');
    return server;
}

/** Start using one that is waiting. It takes new files of every group that is spread. */
async function use(id, userId) {
    const row = await mustGet(id);
    if (row.state === 'used') return;
    if (row.built_in) {
        if (!await builtIn.start()) conflict(`It could not be started. ${builtIn.status().problem}`);
        await repository.update(row.id, { state: 'used', chosen: true, changed_by_user_id: userId });
        const { groups } = await fileServer.ready(true);
        for (const group of groups.values()) if (group.mode === 'spread' && !isMemberOf(group, row.id)) await repository.arrange(group.name, group.mode, [...memberRows(group), { id: row.id }], userId);
        await fileServer.ready(true);
        return;
    }
    const key = unseal(row.sealed_key);
    if (!key) conflict('It has to join again first.');
    // Asked before it is trusted with anything: that MARP reaches it, and that it is the one that joined.
    let status;
    try { status = await new Client({ url: row.address, key, certificate: row.certificate }).status(); } catch (error) { conflict(`MARP cannot reach it at ${row.address}. ${error.message}`); }
    if (status.id !== row.server_uid) conflict('Another file server is at that address.');
    const { groups, servers } = await fileServer.ready();
    const usedBefore = [...servers.values()].some((s) => s.state === 'used' && !s.built_in);
    await repository.update(row.id, { state: 'used', emptied: false, changed_by_user_id: userId, disk_total_bytes: status.disk?.totalBytes, disk_free_bytes: status.disk?.freeBytes, disk_keep_free_bytes: status.disk?.keepFreeBytes });
    for (const group of groups.values()) {
        if (usedBefore && group.mode === 'mirror') continue;
        await repository.arrange(group.name, group.mode, [...memberRows(group), { id: row.id }], userId);
    }
    await fileServer.ready(true);
    // MARP's own has done its part. If it is busy starting, the next pass sees to it.
    await Promise.race([standby.settle(), new Promise((done) => { setTimeout(done, 5000).unref(); })]);
}

const memberRows = (group) => group.members.map((m) => ({ id: m.server.id, task: m.task, task_at: m.taskAt, task_done: m.taskDone }));
const isMemberOf = (group, id) => group.explicit && group.members.some((m) => m.server.id === id);
const isMember = (groups, id) => [...groups.values()].some((g) => g.members.some((m) => m.server.id === id));

/** Remove one that holds nothing of this MARP's. It may be allowed back. */
async function remove(id, userId) {
    const row = await mustGet(id);
    if (row.built_in) conflict('That is MARP itself.');
    if (row.from_env) conflict('That file server is in .env. Take MARP_FILES_URL out of there.');
    if (row.state === 'used') {
        const { groups } = await fileServer.ready();
        if (isMember(groups, row.id)) conflict('It has files of this MARP. Empty it first.');
        const holding = row.client ? (await row.client.kinds()).reduce((n, k) => n + (k.files ?? 0), 0) : 0;
        if (holding) conflict(`It still has ${holding} files of this MARP.`);
    }
    await repository.update(row.id, { state: 'removed', changed_by_user_id: userId });
    await fileServer.ready(true);
}
async function allowBack(id, userId) {
    const row = await mustGet(id);
    if (row.state !== 'removed') return;
    await repository.update(row.id, { state: 'waiting', changed_by_user_id: userId });
    await fileServer.ready(true);
}

/** Take a file server off everything, handing its files to the others. */
async function empty(id, userId) {
    const row = await mustGet(id);
    const { groups, servers } = await fileServer.ready();
    let others = [...servers.values()].filter((s) => s.state === 'used' && s.id !== row.id && !s.emptied);
    if (row.built_in) {
        if (!others.length) conflict('There is no other file server to hand its files to.');
        await repository.update(row.id, { chosen: false, changed_by_user_id: userId });
        await fileServer.ready(true);
        await standby.settle();
        return;
    }
    if (row.state !== 'used') conflict('It is not in use.');
    if (!others.length) {
        // It is the last one, so its files come to MARP itself.
        await repository.update(row.id, { emptied: true });
        const own = builtIn.program().file ? await standby.bring() : null;
        if (!own) { await repository.update(row.id, { emptied: false }); conflict(`There is no other file server to hand its files to, and MARP's own is not running. ${builtIn.program().reason || builtIn.status().problem || ''}`); }
        others = [{ id: own }];
    }
    await repository.update(row.id, { emptied: true });
    for (const group of groups.values()) {
        const left = group.members.filter((m) => m.server.id !== row.id && m.task !== 'leave').map((m) => m.server.id);
        if (group.members.some((m) => m.server.id === row.id)) await arrange(group.name, { mode: group.mode, servers: left.length ? left : others.map((s) => s.id) }, userId);
    }
}

/**
 * Say which servers keep a group of files, and whether each file is on one of them or on all.
 *
 * @param {{mode: 'spread'|'mirror', servers: number[]}} wanted
 */
async function arrange(name, { mode, servers: ids }, userId, { byHand = false } = {}) {
    const { groups, servers } = await fileServer.ready(true);
    const group = groups.get(name);
    if (!group) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'There is no such group of files.');
    if (!['spread', 'mirror'].includes(mode)) bad('mode is spread or mirror.');
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) bad('Choose at least one file server.');
    for (const id of ids) if (servers.get(id)?.state !== 'used') bad('Choose from the file servers that are in use.');

    const was = new Map(memberRows(group).map((m) => [m.id, m]));
    const members = ids.map((id) => {
        const had = was.get(id);
        const settled = had && had.task === null;
        if (mode === group.mode && had && had.task !== 'leave') return had;
        // In a mirror each must have everything; out of one, each keeps only its part.
        if (mode === 'mirror') return { id, task: ids.length > 1 || was.size > 1 ? 'fill' : null };
        return { id, task: group.mode === 'mirror' && ids.length > 1 && (settled || had) ? 'thin' : null };
    });
    for (const m of was.values()) if (!ids.includes(m.id)) members.push(m.task === 'leave' ? m : { id: m.id, task: 'leave' });
    await repository.arrange(name, mode, members, userId);
    if (byHand) {
        for (const id of ids) {
            const { built_in: own, emptied } = servers.get(id);
            if (own && ids.length > 1) await repository.update(id, { chosen: true });
            if (emptied) await repository.update(id, { emptied: false });
        }
    }
    await fileServer.ready(true);
}

/** Its name, where MARP and browsers reach it, and whether it phones home. */
async function change(id, body, userId) {
    const row = await mustGet(id);
    const fields = { changed_by_user_id: userId };
    if (body.name !== undefined) Object.assign(fields, { name: text(body, 'name', 100), name_is_set: true });
    if (body.publicUrl !== undefined) fields.public_url = body.publicUrl ? origin(body.publicUrl, { secure: true }) : null;
    if (body.address !== undefined) {
        if (row.from_env || row.built_in) conflict('Its address is not set here.');
        // Null goes back to the address it calls from, with its next report.
        Object.assign(fields, body.address ? { address: origin(body.address), address_is_set: true } : { address_is_set: false });
        if (body.address && row.state === 'used') {
            const status = await new Client({ url: fields.address, key: unseal(row.sealed_key), certificate: row.certificate }).status().catch((error) => conflict(`MARP cannot reach it there. ${error.message}`));
            if (status.id !== row.server_uid) conflict('Another file server is at that address.');
        }
    }
    if (body.phoneHome !== undefined) {
        if (typeof body.phoneHome !== 'boolean') bad('phoneHome is true or false.');
        await onServer(row, async (client) => client.askJson('PUT', `/v1/marps/${(await client.status()).area}`, { phoneHome: body.phoneHome }));
    }
    await repository.update(row.id, fields);
    await fileServer.ready(true);
}

/** Something asked of the file server itself, with its refusal passed on. */
async function onServer(row, work) {
    if (row.state !== 'used' || !row.client) conflict('Use it first.');
    try { return await work(row.client); } catch (error) {
        if (error.status >= 400 && error.status < 500) throw new ApiError(error.status, error.code || ERROR_CODES.VALIDATION_ERROR, error.message, error.said?.found);
        throw error;
    }
}

/** Have a file server work for another MARP too, which keeps its own files there. */
const addMarp = async (id, body) => onServer(await mustGet(id), (client) => client.askJson('POST', '/v1/marps', { url: origin(body.address), phoneHome: true }));
const changeMarp = async (id, marp, body) => onServer(await mustGet(id), (client) => client.askJson('PUT', `/v1/marps/${encodeURIComponent(marp)}`, body));
const removeMarp = async (id, marp) => onServer(await mustGet(id), (client) => client.ask('DELETE', `/v1/marps/${encodeURIComponent(marp)}`, { accept: [] }));

/* ---------------------------------------------------------------------------- backups */

const kindsOf = (groups) => {
    if (!Array.isArray(groups) || !groups.every((g) => GROUPS[g])) bad('groups is a list of groups of files.');
    return groups.flatMap((g) => GROUPS[g].kinds);
};

/** The drives of a file server's computer, or the folders in one of them. */
const folders = async (id, folder) => onServer(await mustGet(id), (client) => client.folders(folder || null));
const makeFolder = async (id, body) => onServer(await mustGet(id), (client) => client.askJson('POST', '/v1/folders', { in: body.in, name: body.name }));

/** Back up to a folder there. Unless it is said, everything that cannot be made again goes to it. */
const addBackup = async (id, body) => onServer(await mustGet(id), (client) => client.askJson('POST', '/v1/backups', {
    folder: body.folder, kinds: kindsOf(body.groups ?? Object.keys(GROUPS).filter((g) => !GROUPS[g].limited)), ...(body.name ? { name: body.name } : {}), ...(body.carryOn === undefined ? {} : { carryOn: body.carryOn }),
}, { timeout: 60000 }));
const changeBackup = async (id, backup, body) => onServer(await mustGet(id), (client) => client.askJson('PUT', `/v1/backups/${encodeURIComponent(backup)}`, { ...(body.name ? { name: body.name } : {}), ...(body.groups ? { kinds: kindsOf(body.groups) } : {}) }, { timeout: 60000 }));
const removeBackup = async (id, backup) => onServer(await mustGet(id), (client) => client.ask('DELETE', `/v1/backups/${encodeURIComponent(backup)}`, { accept: [], timeout: 60000 }));
const restoreBackup = async (id, backup) => onServer(await mustGet(id), (client) => client.askJson('POST', `/v1/backups/${encodeURIComponent(backup)}/restore`, undefined, { timeout: 120000 }));

module.exports = { folders, makeFolder, addBackup, changeBackup, removeBackup, restoreBackup, join, heartbeat, programFor, overview, use, remove, allowBack, empty, arrange, change, addMarp, changeMarp, removeMarp, HEARTBEAT_SECONDS };
