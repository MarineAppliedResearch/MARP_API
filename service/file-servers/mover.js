/**
 * Puts files where they belong, in the background (MARP#40).
 *
 * - **What a server missed.** Files stored or deleted while it was away are copied to it or
 *   deleted from it, in the order it happened.
 * - **What an administrator changed.** A server new to a mirror is filled (`fill`). One taken off
 *   hands its files over (`leave`). When a mirror becomes spread, each keeps its part (`thin`).
 *
 * Every step can be done twice, and where it got to is written down, so stopping MARP loses
 * nothing. A file is only ever deleted from one server once another has been seen to have it.
 *
 * It also asks a server how it is when that server does not phone home.
 *
 * @module service/file-servers/mover
 */

'use strict';

const fileServer = require('../file-server.service');
const { GROUPS } = require('./groups');
const { FileServerError } = require('./client');
const repository = () => require('../../repository/file-server.repository');

const EVERY_MS = 5000;
const SILENT_MS = 45000;             // after no word for this long, it is asked
const PAGE = 500;
const AT_ONCE = 6;

let timer = null;
let working = null;
let stopping = false;

/** One file from one server to another, checked by its sha256 on arrival. */
async function copy(from, to, kind, path) {
    const file = await from.open(kind, path);
    if (!file) return false;
    const about = { type: file.headers['content-type'] || 'application/octet-stream', size: Number(file.headers['content-length']), sha256: file.headers['x-marp-sha256'] };
    if (!about.sha256) { file.stream.destroy(); throw new FileServerError(`${kind}/${path} has no sha256, so it cannot be copied safely.`, { status: 500 }); }
    await to.putStream(kind, path, file.stream, about);
    return true;
}

async function each(list, work) {
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (next < list.length && !stopping) await work(list[next++]); }));
}

/** What is kept, and any limit, has to be known there first. A server that is new has heard of neither. */
async function tellKinds(group) {
    if (group === 'map-tiles') { await require('../map-tile-cache.service').tell(); return; }
    for (const kind of GROUPS[group].kinds) await require('../stored-files').tell(kind);
    if (group === 'review-pictures') await require('../review-imagery-storage.service').tellLimit();
}

/* ----------------------------------------------------------------- what a server missed */

async function settle(server) {
    const client = fileServer.clientOf({ server });
    for (;;) {
        const rows = await repository().missed(server.id);
        if (!rows.length) return;
        for (const { number, kind, path, action } of rows) {
            if (stopping) return;
            await fileServer.alone(`${kind}/${path}`, async () => {
                const members = fileServer.holdersOf(kind);
                const mine = members.find((m) => m.server.id === server.id);
                const others = members.filter((m) => m.server.id !== server.id);
                if (action === 'delete') {
                    try { await (path.endsWith('/') ? client.removeFolder(kind, path) : client.remove(kind, path)); } catch (error) { if (error.code !== 'NO_SUCH_KIND') throw error; }
                } else {
                    let source = null;
                    for (const other of others) if (await fileServer.clientOf(other).find(kind, path, { bytes: false }).catch((error) => { if (error.code === 'NO_SUCH_KIND') return null; throw error; })) { source = fileServer.clientOf(other); break; }
                    // Nobody else has it any more, so this one's is all there is, and it stays.
                    if (source && mine && mine.task !== 'leave' && fileServer.isMirror(kind)) await copy(source, client, kind, path);
                    else if (source) await client.remove(kind, path);
                }
                await repository().caughtUp(server.id, kind, path, number);
            });
        }
    }
}

/* --------------------------------------------------------- what an administrator changed */

/** The page of a list a task is at: which of the group's kinds, and after which path. */
const placeOf = (group, at) => {
    const [kind, ...rest] = (at || '').split('\n');
    const index = GROUPS[group].kinds.indexOf(kind);
    return index < 0 ? { index: 0, after: '', from: 0 } : { index, after: rest.slice(1).join('\n'), from: Number(rest[0]) || 0 };
};

/** Bring a server in a mirror everything any of the others has. */
async function fill(group, member, others) {
    const to = fileServer.clientOf(member);
    let { index, after, from } = placeOf(group, member.taskAt);
    let done = member.taskDone;
    for (const { kinds } = GROUPS[group]; index < kinds.length; index += 1, from = 0, after = '') {
        const kind = kinds[index];
        for (; from < others.length; from += 1, after = '') {
            const source = fileServer.clientOf(others[from]);
            for (;;) {
                const { files, next } = await source.list(kind, after, PAGE);
                const lacking = await to.missing(kind, files.map((f) => f.path));
                await each(lacking, (path) => fileServer.alone(`${kind}/${path}`, () => copy(source, to, kind, path)));
                if (stopping) return false;
                done += files.length;
                if (files.length) await repository().progress(group, member.server.id, 'fill', [kind, from, files.at(-1).path].join('\n'), done);
                if (!next) break;
                after = next;
            }
        }
    }
    return true;
}

/** Hand every file of a group over to the others, and delete it here once one of them has it. */
async function leave(group, member) {
    const from = fileServer.clientOf(member);
    let done = member.taskDone;
    for (const kind of GROUPS[group].kinds) {
        const others = fileServer.holdersOf(kind).filter((m) => m.server.id !== member.server.id && m.task !== 'leave');
        const mirror = fileServer.isMirror(kind);
        for (;;) {
            // What was there is gone from the list, so this is always the start of it.
            const { files } = await from.list(kind, '', PAGE);
            if (!files.length) break;
            await each(files, ({ path }) => fileServer.alone(`${kind}/${path}`, async () => {
                const mine = await from.find(kind, path, { bytes: false });
                if (!mine) return;
                const has = await Promise.all(others.map((m) => fileServer.clientOf(m).find(kind, path, { bytes: false })));
                const lacking = others.filter((_, i) => !has[i]);
                if (mirror) for (const other of lacking) await copy(from, fileServer.clientOf(other), kind, path);
                else if (lacking.length === others.length) await handOver(from, kind, path, others);
                await from.remove(kind, path);
            }));
            if (stopping) return false;
            done += files.length;
            await repository().progress(group, member.server.id, 'leave', null, done);
        }
    }
    return true;
}

async function handOver(from, kind, path, others) {
    let last = null;
    for (const other of fileServer.byRoom(kind, others)) {
        try { await copy(from, fileServer.clientOf(other), kind, path); return; } catch (error) {
            if (!fileServer.tryAnother(error)) throw error;
            last = error;
        }
    }
    throw last;
}

/** Which of several servers keeps a file that all of them have. The same answer every time. */
function keeper(path, ids) {
    let n = 0;
    for (let i = 0; i < path.length; i += 1) n = (n * 31 + path.charCodeAt(i)) % 1000003;
    return ids[n % ids.length];
}

/** Delete here what the server that is to keep it also has. */
async function thin(group, member) {
    const here = fileServer.clientOf(member);
    let { index, after } = placeOf(group, member.taskAt);
    let done = member.taskDone;
    for (const { kinds } = GROUPS[group]; index < kinds.length; index += 1, after = '') {
        const kind = kinds[index];
        const members = fileServer.holdersOf(kind).filter((m) => m.task !== 'leave');
        const ids = members.map((m) => m.server.id).sort((a, b) => a - b);
        for (;;) {
            const { files, next } = await here.list(kind, after, PAGE);
            for (const other of members.filter((m) => m !== member && m.server.id !== member.server.id)) {
                const theirs = files.filter(({ path }) => keeper(path, ids) === other.server.id);
                const client = fileServer.clientOf(other);
                const lacking = new Set(await client.missing(kind, theirs.map((f) => f.path)));
                const both = theirs.filter((f) => !lacking.has(f.path));
                if (both.length) await here.removeMany(kind, both.map((f) => f.path));
            }
            if (stopping) return false;
            done += files.length;
            if (files.length) await repository().progress(group, member.server.id, 'thin', [kind, 0, files.at(-1).path].join('\n'), done);
            if (!next) break;
            after = next;
        }
    }
    return true;
}

/* ----------------------------------------------------------------------------- the loop */

/** Ask a server how it is, when it has not said. */
async function look(server) {
    const seen = server.last_seen_at ? new Date(server.last_seen_at).getTime() : 0;
    if (!server.id || !server.client || Date.now() - seen < SILENT_MS) return;
    const now = await fileServer.look(server);
    if (!now.answering) return;
    const status = await server.client.status();
    await repository().update(server.id, {
        version: now.version, storage_state: now.storage?.state, disk_total_bytes: now.disk?.totalBytes, disk_free_bytes: now.disk?.freeBytes, disk_keep_free_bytes: now.disk?.keepFreeBytes,
        server_uid: status.id, area: status.area,
    }, { seen: true });
}

/** Everything there is to do now. Says what went wrong once, and tries again next time. */
const said = new Map();
async function trying(name, work) {
    try { await work(); said.delete(name); } catch (error) {
        if (said.get(name) !== error.message) console.error(`${name}: ${error.message}`);
        said.set(name, error.message);
    }
}

/** How full each server's part of a limit is, which decides where new files go. */
let usedAt = 0;
async function lookAtUse(groups) {
    if (Date.now() - usedAt < 60000) return;
    usedAt = Date.now();
    if (groups.get('map-tiles').members.length > 1) await fileServer.usage('map-tiles');
    if (groups.get('review-pictures').members.length > 1) await fileServer.limitUse('review-pictures', 'thumbnails');
}

async function pass() {
    await trying('MARP\'s own file server', () => require('./standby').settle());
    const { servers, groups } = await fileServer.ready();
    const used = [...servers.values()].filter((s) => s.state === 'used');
    for (const server of used) await trying(`Asking ${server.name} how it is`, () => look(server));
    await trying('Asking what the pictures use', () => lookAtUse(groups));
    for (const server of used) if (server.missed && server.client && !server.client.isDown) await trying(`Bringing ${server.name} up to date`, () => settle(server));
    for (const group of groups.values()) {
        for (const member of group.members) {
            if (!member.task || stopping || group.members.some((m) => !fileServer.isUp(m) || m.server.missed)) continue;
            await trying(`${GROUPS[group.name].label} on ${member.server.name}`, async () => {
                await tellKinds(group.name);
                const others = group.members.filter((m) => m !== member);
                const done = member.task === 'fill' ? await fill(group.name, member, others) : member.task === 'leave' ? await leave(group.name, member) : await thin(group.name, member);
                if (done) await repository().finish(group.name, member.server.id, member.task);
            });
            await fileServer.ready(true);
        }
    }
    if (used.some((s) => s.missed)) await fileServer.ready(true);
    // Once, when it is MARP's own that keeps them now. It goes on beside the next passes.
    if (!tookIn && used.length === 1 && used[0].built_in) {
        tookIn = true;
        trying('Moving pictures out of their old folders', () => require('./take-in').takeIn().catch((error) => { tookIn = false; throw error; }));
    }
}
let tookIn = false;

/** One pass now, or the one that is under way. */
function run() {
    working ??= pass().catch((error) => trying('File servers', () => { throw error; })).finally(() => { working = null; });
    return working;
}

function start() {
    stopping = false;
    require('./built-in').expect();
    run();
    clearInterval(timer);
    timer = setInterval(run, EVERY_MS);
    timer.unref();
}
async function stop() {
    stopping = true;
    clearInterval(timer);
    await working;
}

module.exports = { start, stop, run };
