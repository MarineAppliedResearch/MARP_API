/**
 * Every MARP File Server this MARP uses, as if they were one (MARP#40).
 *
 * MARP decides what is kept and where; the file servers keep it. One can be named in .env
 * (MARP_FILES_URL and MARP_FILES_KEY), and others join by themselves and are used once an
 * administrator says so. With none, MARP runs one itself (`file-servers/standby.js`).
 *
 * For each group of files an administrator picks the servers, and one of:
 * - **spread**: each file is on one of them, so there is more room.
 * - **mirror**: each file is on all of them, so they share the work and any one may be away.
 *
 * **MARP keeps no list of which server has a file.** It asks them, so a list can never be wrong.
 * What it does write down is what a server missed while it was away (`file-servers/mover.js`
 * puts that right), and until then that server is not believed about those files.
 *
 * @fileoverview Store, find and remove files across the file servers.
 * @module service/file-server
 */

'use strict';

const builtIn = require('./file-servers/built-in');
const { Client, FileServerError } = require('./file-servers/client');
const { GROUPS, groupOf } = require('./file-servers/groups');
const { unseal } = require('./file-servers/secret');
const updates = require('./file-servers/updates');
// Only when it is needed, so that nothing connects to a database by being loaded.
const repository = () => require('../repository/file-server.repository');

const FRESH_MS = 5000;               // another MARP process, or a heartbeat, may have changed it
const MOST_HINTS = 50000;

/* -------------------------------------------------------------- which servers, and for what */

/** The file server in .env, or null. */
function envServer() {
    const url = String(process.env.MARP_FILES_URL || '').trim();
    const key = String(process.env.MARP_FILES_KEY || '').trim();
    return url && key ? { url, key } : null;
}

let known = { servers: new Map(), groups: new Map(), at: 0, env: null };
const clients = new Map();           // kept from one load to the next, with their open connections
let loading = null;

function clientFor(row, env, own) {
    const about = row.built_in ? { ...own, whenUp: builtIn.whenUp } : row.from_env
        ? { ...env, certificate: row.certificate, allowUntrustedCert: process.env.MARP_FILES_ALLOW_UNTRUSTED_CERT === 'yes' }
        : { url: row.address, key: unseal(row.sealed_key), certificate: row.certificate };
    // While it changes to a newer version, requests wait for it.
    about.whenUp ??= async () => { if (await updates.whenBack(row.id)) clients.get(row.id).client.downUntil = 0; };
    if (!about.url || !about.key) return null;
    const same = JSON.stringify([about.url, about.key, about.certificate, about.allowUntrustedCert]);
    const had = clients.get(row.id);
    if (had && had.same === same) { had.client.name = row.name; return had.client; }
    const client = new Client({ id: row.id, name: row.name, ...about });
    clients.set(row.id, { client, same });
    return client;
}

async function load() {
    const env = envServer();
    const own = builtIn.connection();
    const found = await repository().load(Boolean(env));
    const rows = found.servers.length || !env ? found.servers : [{ id: 0, from_env: true, name: 'File server', state: 'used' }];
    const servers = new Map();
    for (const row of rows) {
        if (row.from_env && !env) continue;
        // One that has never run here is still there to be used, if its program is.
        if (row.built_in && !own && (row.state === 'used' || !builtIn.program().file)) continue;
        servers.set(row.id, { ...row, client: row.state === 'used' ? clientFor(row, env, own) : null, missed: found.missed.get(row.id) || 0 });
    }
    const used = [...servers.values()].filter((s) => s.state === 'used');
    const groups = new Map();
    for (const name of Object.keys(GROUPS)) {
        const members = found.members.filter((m) => m.group_name === name && servers.get(m.file_server_id)?.state === 'used')
            .map((m) => ({ server: servers.get(m.file_server_id), task: m.task, taskAt: m.task_at, taskDone: Number(m.task_done) }));
        groups.set(name, {
            name, explicit: members.length > 0, mode: found.groups.find((g) => g.name === name)?.mode || 'spread',
            members: members.length ? members : used.map((server) => ({ server, task: null, taskAt: null, taskDone: 0 })),
        });
    }
    known = { servers, groups, at: Date.now(), env: JSON.stringify(env) };
    return known;
}

/**
 * What is known of the file servers, no older than a few seconds. Await this before `isSetUp`.
 *
 * @param {boolean} [again] - Something was just changed.
 */
async function ready(again = false) {
    const stale = again || !known.at || known.env !== JSON.stringify(envServer());
    if (!stale && Date.now() - known.at < FRESH_MS) return known;
    if (again && loading) await loading.catch(() => {});
    loading ??= load().finally(() => { loading = null; });
    if (stale) return loading;
    loading.catch(() => { /* what was known a moment ago will do */ });
    return known;
}

/** Whether files are kept on a file server at all. */
const isSetUp = () => envServer() !== null || [...known.servers.values()].some((s) => s.state === 'used');

const holdersOf = (kind) => known.groups.get(groupOf(kind))?.members ?? [...known.servers.values()].filter((s) => s.state === 'used').map((server) => ({ server, task: null }));
const isMirror = (kind) => known.groups.get(groupOf(kind))?.mode === 'mirror';
const writersOf = (kind) => holdersOf(kind).filter((m) => m.task !== 'leave');

/** A mirror becoming spread. Until each has dropped what is not its part, all need the whole limit. */
const isThinning = (kind) => holdersOf(kind).some((m) => m.task === 'thin');

/** What to call where a kind is kept: the names of its servers. */
const placeOf = (kind) => writersOf(kind).map((m) => m.server.name).join(', ') || 'File server';

/** Changes when the servers for a kind do, and so when they have to be told things again. */
const arrangement = (kind) => `${isMirror(kind) || isThinning(kind) ? 'whole' : 'part'} ${writersOf(kind).map((m) => `${m.server.id}:${m.server.disk_total_bytes ?? ''}`).join(' ')}`;

function clientOf({ server }) {
    if (!server.client) throw new FileServerError(`The key for ${server.name} cannot be read on this computer.`);
    return server.client;
}
const isUp = ({ server }) => Boolean(server.client) && !server.client.isDown;

async function holders(kind) {
    await ready();
    const found = holdersOf(kind);
    if (!found.length) throw new FileServerError('No file server is set up.');
    return found;
}

/* ------------------------------------------------------------------------------- reading */

/** Where a spread file was last seen. Only a guess at whom to ask first. */
const hints = new Map();
function hint(name, id) {
    hints.delete(name);
    hints.set(name, id);
    if (hints.size > MOST_HINTS) hints.delete(hints.keys().next().value);
}

/** Whom to ask first: one that is up, that is not on its way out, and that is least busy. */
function inOrder(kind, name, members) {
    const guess = isMirror(kind) ? null : hints.get(name);
    const score = (m) => (isUp(m) ? 0 : 1000000) + (m.server.id === guess ? -100000 : 0) + (m.task ? 10000 : 0) + (m.server.missed ? 5000 : 0) + (isMirror(kind) ? m.server.client?.busy ?? 0 : 0);
    return members.map((m) => ({ m, at: score(m) + Math.random() / 2 })).sort((a, b) => a.at - b.at).map(({ m }) => m);
}

/**
 * Ask the servers for a file until one has it.
 *
 * @param {(client: Client) => Promise<*>} ask - Gives null when that one does not have it.
 * @returns {Promise<{found: *, server: Object}|null>} Null when none has it.
 * @throws {FileServerError} When none has it and one could not be asked: it may be there.
 */
async function first(kind, path, ask) {
    const members = await holders(kind);
    const name = `${kind}/${path}`;
    let down = null;
    for (const member of members.length > 1 ? inOrder(kind, name, members) : members) {
        try {
            // It was away when this file changed, so what it has is not to be believed yet.
            if (members.length > 1 && member.server.missed && await repository().wasMissed(member.server.id, kind, path)) continue;
            const found = await ask(clientOf(member));
            if (!found) continue;
            if (members.length > 1 && !isMirror(kind)) hint(name, member.server.id);
            return { found, server: member.server };
        } catch (error) {
            if (!(error instanceof FileServerError)) throw error;
            // One that has not been told of the kind yet has none of it.
            if (error.code === 'NO_SUCH_KIND') continue;
            down = error;
        }
    }
    if (down) throw down;
    return null;
}

/** A file, or with `bytes` false only when it was stored. Null when it is not there. */
const find = async (kind, path, options) => (await first(kind, path, (client) => client.find(kind, path, options)))?.found ?? null;
/** A file as a stream that must be read or destroyed. Null when it is not there. */
const open = async (kind, path, options) => (await first(kind, path, (client) => client.open(kind, path, options)))?.found ?? null;

/** Which of many files are on none of them. */
async function missing(kind, paths) {
    let left = paths;
    for (const member of await holders(kind)) {
        if (!left.length) break;
        left = await clientOf(member).missing(kind, left);
    }
    return left;
}

/**
 * Where a browser gets a file from the file server itself, or null when MARP passes files on.
 *
 * @returns {Promise<{url: string|null, storedAt: number}|null>} `url` null means pass it on;
 *   null alone means there is no such file, and is only said when some server is direct.
 */
async function direct(kind, path) {
    if (!(await holders(kind)).some((m) => m.server.public_url)) return { url: null };
    const at = await first(kind, path, (client) => client.find(kind, path, { bytes: false }));
    if (!at) return null;
    const { server, found } = at;
    return { url: server.public_url ? server.client.directAddress(server.public_url, server.area, kind, path) : null, storedAt: found.storedAt };
}

/* ------------------------------------------------------------------------------- storing */

/** One change to a file at a time, or two could end up on different servers. */
const changing = new Map();
async function alone(name, work) {
    const before = changing.get(name);
    let done;
    const mine = new Promise((resolve) => { done = resolve; });
    changing.set(name, mine);
    try {
        await before;
        return await work();
    } finally {
        done();
        if (changing.get(name) === mine) changing.delete(name);
    }
}

const room = ({ disk_free_bytes: free, disk_keep_free_bytes: keep }) => (free === null || free === undefined ? 0 : Number(free) - Number(keep || 0));
const weight = ({ disk_total_bytes: total }) => Math.max(Number(total) || 0, 1);
/**
 * For spread files, which to try, best first. Each gets new files in proportion to its room, so
 * they fill together and share the work. For files with a limit, that is the room in its share.
 */
function byRoom(kind, members) {
    const limited = GROUPS[groupOf(kind)]?.limited;
    const shares = limited ? parts.get(groupOf(kind)) : null;
    const left = ({ id }) => { const p = shares?.get(id); return p ? Math.max(p.bytes - p.used, p.bytes / 50) : null; };
    const score = ({ server }) => Math.log(Math.random()) / Math.max(limited ? left(server) ?? weight(server) : room(server), 1);
    return members.map((m) => ({ m, up: isUp(m), full: room(m.server) <= 0 && m.server.disk_free_bytes !== null, at: score(m) }))
        .sort((a, b) => b.up - a.up || a.full - b.full || b.at - a.at).map(({ m }) => m);
}

/** Not this file's fault: another server may well take it. */
const tryAnother = (error) => error instanceof FileServerError && (error.status === null || error.status === 507 || error.status === 503);

/**
 * Store a file where it belongs.
 *
 * @param {(client: Client) => Promise<void>} send
 * @param {number} size
 * @throws {FileServerError} When no server took it. Nothing was stored.
 */
async function store(kind, path, size, send) {
    const members = await holders(kind);
    if (members.length === 1) return send(clientOf(members[0]));
    return alone(`${kind}/${path}`, async () => {
        const writers = members.filter((m) => m.task !== 'leave');
        const miss = (list, action) => Promise.all(list.map((m) => repository().miss(m.server.id, kind, path, action)));
        if (isMirror(kind)) {
            const results = await Promise.allSettled(writers.map(async (m) => send(clientOf(m))));
            const refused = results.find((r) => r.status === 'rejected' && !tryAnother(r.reason));
            if (refused) throw refused.reason;
            const away = writers.filter((_, i) => results[i].status === 'rejected');
            if (away.length === writers.length) throw results[0].reason;
            const old = members.filter((m) => m.task === 'leave');
            await miss([...away, ...await dropFrom(kind, path, old)], 'store');
            return undefined;
        }
        // It may be there already, and must not then be in two places with two contents.
        const has = await Promise.allSettled(members.map((m) => clientOf(m).find(kind, path, { bytes: false })));
        const withIt = members.filter((_, i) => has[i].status === 'fulfilled' && has[i].value);
        const cannotSay = members.filter((_, i) => has[i].status === 'rejected' && has[i].reason.code !== 'NO_SUCH_KIND');
        const order = [...withIt.filter((m) => m.task !== 'leave'), ...byRoom(kind, writers.filter((m) => !withIt.includes(m)))];
        let last = null;
        for (const member of order) {
            try {
                await send(clientOf(member));
                if (member.server.disk_free_bytes !== null && member.server.disk_free_bytes !== undefined) member.server.disk_free_bytes = Number(member.server.disk_free_bytes) - size;
                const part = parts.get(groupOf(kind))?.get(member.server.id);
                if (part) part.used += size;
                hint(`${kind}/${path}`, member.server.id);
                await miss([...cannotSay.filter((m) => m !== member), ...await dropFrom(kind, path, withIt.filter((m) => m !== member))], 'store');
                return undefined;
            } catch (error) {
                if (!tryAnother(error)) throw error;
                last = error;
            }
        }
        throw last;
    });
}

/** Delete from each of some servers. Gives back those that could not do it now. */
async function dropFrom(kind, path, members) {
    const results = await Promise.allSettled(members.map(async (m) => (path.endsWith('/') ? clientOf(m).removeFolder(kind, path) : clientOf(m).remove(kind, path))));
    return members.filter((_, i) => results[i].status === 'rejected' && results[i].reason.code !== 'NO_SUCH_KIND');
}

/** Store a file. With `sha256`, it is refused if it does not arrive as sent. */
const put = (kind, path, bytes, type, sha256 = null) => store(kind, path, bytes.length, (client) => client.put(kind, path, bytes, type, sha256));
/** Store a large file from this disk. */
const putFile = (kind, path, file, about) => store(kind, path, about.size, (client) => client.putFile(kind, path, file, about));

/** Delete a file, or a folder ending with `/`, wherever it is. One that is away does it when it is back. */
async function remove(kind, path) {
    const members = await holders(kind);
    await alone(`${kind}/${path}`, async () => {
        if (members.length === 1) {
            const client = clientOf(members[0]);
            return path.endsWith('/') ? client.removeFolder(kind, path) : client.remove(kind, path);
        }
        const away = await dropFrom(kind, path, members);
        if (away.length === members.length) throw new FileServerError('The file server is not answering.');
        return Promise.all(away.map((m) => repository().miss(m.server.id, kind, path, 'delete')));
    });
}

/* ------------------------------------------------------------------------------ settings */

/** What each server was given of a group's limit, and what it uses of that. */
const parts = new Map();
const LEAST_PART = 0.1;

/**
 * What each server gets of a limit: all of it when mirrored. When spread, what it uses now and
 * a part of what is left over, by the size of its disk. So adding a server deletes nothing,
 * unless the limit is all but used up: then the new one still gets a little of it.
 *
 * @param {(client: Client) => Promise<number>} usedOn - Bytes the limited files use on one server.
 * @returns {Promise<(member: Object) => number>}
 */
async function shares(kind, maxBytes, usedOn) {
    const writers = writersOf(kind);
    parts.delete(groupOf(kind));
    if (isMirror(kind) || isThinning(kind) || writers.length < 2) return () => maxBytes;
    const used = await Promise.all(writers.map((m) => (async () => usedOn(clientOf(m)))().catch(() => 0)));
    const disks = writers.reduce((n, m) => n + weight(m.server), 0);
    const over = used.reduce((n, u) => n + u, 0);
    const wanted = writers.map((m, i) => {
        const even = maxBytes * (weight(m.server) / disks);
        return Math.max(over > maxBytes ? used[i] * (maxBytes / over) : used[i] + (maxBytes - over) * (weight(m.server) / disks), even * LEAST_PART);
    });
    const sum = wanted.reduce((n, w) => n + w, 0);
    const given = new Map(writers.map((m, i) => [m.server.id, { bytes: Math.max(Math.floor(wanted[i] * (maxBytes / sum)), 1), used: used[i] }]));
    parts.set(groupOf(kind), given);
    return (member) => given.get(member.server.id)?.bytes ?? 1;
}

const NOTHING = { files: 0, bytes: 0, more: false };
const total = (list) => list.reduce((n, r) => ({ files: n.files + (r?.files ?? 0), bytes: n.bytes + (r?.bytes ?? 0), more: n.more || Boolean(r?.more) }), NOTHING);

/** Runs something on each server that takes a kind. One that is away is told when it is next asked. */
async function onEachWriter(kind, work) {
    const members = (await holders(kind)).filter((m) => m.task !== 'leave');
    const results = await Promise.allSettled(members.map(async (m) => work(clientOf(m), m)));
    const bad = results.filter((r) => r.status === 'rejected');
    // With others there, one that is away must not stop anything being stored on them.
    if (bad.length && (bad.length === members.length || bad.some((r) => !tryAnother(r.reason)))) throw bad[0].reason;
    return { answers: results.filter((r) => r.status === 'fulfilled').map((r) => r.value), all: !bad.length };
}

/**
 * Tell the servers what a kind of file is allowed. A lowered limit removes files at once.
 *
 * @returns {Promise<{removed: {files: number, bytes: number}, all: boolean}>} `all` false when one was away.
 */
async function setKind(kind, about) {
    await ready();
    const share = about.maxBytes ? await shares(kind, about.maxBytes, async (client) => (await client.kinds()).find((k) => k.name === kind)?.bytes ?? 0) : null;
    const { answers, all } = await onEachWriter(kind, (client, member) => client.setKind(kind, share ? { ...about, maxBytes: share(member) } : about));
    return { removed: total(answers.map((a) => a?.removed)), all };
}

/** One limit for several kinds, which must be arranged together. */
async function setLimit(name, limit) {
    const [kind] = limit.kinds;
    await ready();
    const share = await shares(kind, limit.maxBytes, async (client) => (await client.kinds()).filter((k) => limit.kinds.includes(k.name)).reduce((n, k) => n + k.bytes, 0));
    const { answers, all } = await onEachWriter(kind, (client, member) => client.setLimit(name, { ...limit, maxBytes: share(member) }));
    return { removed: total(answers.map((a) => a?.removed)), all };
}

/** Bytes and files of one kind or limit, over all its servers. A mirrored file counts once. */
function added(kind, list) {
    const pick = isMirror(kind) ? (field) => Math.max(0, ...list.map((x) => x[field] ?? 0)) : (field) => list.reduce((n, x) => n + (x[field] ?? 0), 0);
    const last = list.map((x) => x.lastRotation).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null;
    return { files: pick('files'), bytes: pick('bytes'), lastRotation: last };
}
/** Asks each server something, and leaves out those that are away unless that is all of them. */
async function askEach(members, ask) {
    const results = await Promise.allSettled(members.map(async (m) => ask(clientOf(m))));
    if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
    return results.map((r) => (r.status === 'fulfilled' ? r.value : null));
}
/** What each really uses, now that it has been asked. */
function noteUse(kind, members, all) {
    members.forEach((m, i) => { const part = parts.get(groupOf(kind))?.get(m.server.id); if (part && all[i]) part.used = all[i].bytes ?? 0; });
}
async function usage(kind) {
    const members = await holders(kind);
    const all = await askEach(members, async (client) => (await client.kinds()).find((k) => k.name === kind));
    noteUse(kind, members, all);
    return added(kind, all.filter(Boolean));
}
/** What a limit's kinds use, and whether every server has it. */
async function limitUse(name, kind) {
    const members = await holders(kind);
    const all = await askEach(members, async (client) => (await client.limits()).find((l) => l.name === name));
    noteUse(kind, members, all);
    return { ...added(kind, all.filter(Boolean)), told: members.every((m, i) => m.task === 'leave' || Boolean(all[i])) };
}

/** Each server a kind is on, to be asked one by one what it removed. */
async function removalsOf(kind) {
    return (await holders(kind)).map((m) => ({ id: m.server.id, server: m.server.removals_server ?? null, after: Number(m.server.removals_after ?? 0), read: (after) => clientOf(m).removals(after) }));
}
async function writeRemovals(id, server, after) {
    const row = known.servers.get(id);
    if (row) Object.assign(row, { removals_server: server, removals_after: after });
    if (id) await repository().update(id, { removals_server: server, removals_after: after });
}

/* --------------------------------------------------------------------- how they are doing */

/** How one server is, asked now. Never fails: one that is down is what this is there to show. */
async function look(server) {
    if (!server.client) return { answering: false, error: 'Its key cannot be read on this computer.' };
    try {
        const s = await server.client.status({ now: true });
        return { answering: true, version: s.version, startedAt: s.startedAt, storage: s.storage, disk: s.disk, backups: s.backups ?? null, manages: s.manages !== false, serverId: s.id };
    } catch (error) { return { answering: false, error: error.message }; }
}

/** Whether a kind survives losing a disk: a backup of every server that has some, or two servers with everything. */
async function safety(kind) {
    const members = await holders(kind);
    if (isMirror(kind) && members.filter((m) => !m.task && isUp(m) && !m.server.missed).length > 1) return { safe: true, mirrored: true, places: [], state: 'running' };
    const each = await Promise.all(members.map(async (m) => {
        const mine = ((await look(m.server)).backups || []).filter((b) => b.kinds.includes(kind));
        return mine.find((b) => b.state === 'running') || mine[0] || { state: 'off' };
    }));
    const worst = each.find((b) => b.state !== 'running') || each[0];
    return { safe: worst.state === 'running', mirrored: false, places: [...new Set(each.map((b) => b.name).filter(Boolean))], state: worst.state };
}

module.exports = {
    FileServerError, ready, isSetUp, isMirror, arrangement, placeOf, find, open, direct, put, putFile, remove, missing,
    setKind, setLimit, usage, limitUse, removalsOf, writeRemovals, look, safety,
    // For the mover, which works on the servers one by one.
    holdersOf, clientOf, isUp, byRoom, alone, tryAnother,
};
