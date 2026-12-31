/**
 * Sends the files in MARP's old folders to its file servers, by itself (MARP#40).
 *
 * - **Pictures and map tiles move**, to any file server. They can be made again, and what is
 *   still in the old folders would not count towards their size limit.
 * - **Originals are copied**, as soon as a file server besides MARP's own keeps them, and their
 *   old folders are left as they are. MARP's own is on the same disk, where they are found
 *   already, so there it would only take the space twice.
 *
 * What a file server has already is left alone, so it can stop anywhere and be run again. It
 * looks once each time MARP starts, which also finds a model put in its folder by hand.
 *
 * @module service/file-servers/older-files
 */

'use strict';

const fs = require('fs');
const path = require('path');
const fileServer = require('../file-server.service');
const storedFiles = require('../stored-files');
const { groupOf } = require('./groups');

// What cannot be made again goes first.
const KINDS = ['models', 'raw-files', 'species-pictures', 'screenshots', 'datasets', 'gpu-files', 'dataset-crops', 'worker-files', 'thumbnails', 'full-frames', 'map-tiles'];
const LARGE = new Set(['datasets', 'models']);           // these are gigabytes, a few at a time
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.tar': 'application/x-tar' };
const AGAIN_MS = 5 * 60 * 1000;                          // after one could not take them

const typeOf = (name) => TYPES[path.extname(name).toLowerCase()];
const isOriginal = (kind) => Boolean(storedFiles.KINDS[kind]?.about.keep);
const dirOf = (kind) => (kind === 'map-tiles' ? require('../map-tile-storage/on-disk').storageDir() : storedFiles.KINDS[kind].dir());

/** Every whole file under a folder, by its path from there. */
async function filesIn(dir) {
    const out = [];
    async function walk(at) {
        for (const entry of await fs.promises.readdir(at, { withFileTypes: true }).catch(() => [])) {
            const full = path.join(at, entry.name);
            if (entry.isDirectory()) await walk(full);
            // What is half written, or half removed, is not a file yet or any more.
            else if (!/\.(part|partial|evicting)$/.test(entry.name)) out.push(path.relative(dir, full).split(path.sep).join('/'));
        }
    }
    await walk(dir);
    return out;
}

/** The model store holds other things too, so only what a model's row names is sent. */
async function modelFiles(dir) {
    const { weightsName } = require('../model-artifact.service');
    const rows = await require('../../model').ml_models.findAll({ attributes: ['storage_path'], raw: true });
    const names = [...new Set(rows.map((row) => weightsName(row)).filter(Boolean))];
    const here = await Promise.all(names.map((name) => fs.promises.stat(path.join(dir, name)).then((s) => s.isFile(), () => false)));
    return names.filter((_, i) => here[i]);
}

/** The files of a kind in its old folder. */
async function namesOf(kind) {
    const dir = dirOf(kind);
    if (kind === 'models') return modelFiles(dir);
    const names = await filesIn(dir);
    // The crops are kept beneath the archives, and are a kind of their own.
    if (kind === 'datasets') return names.filter((name) => /^[0-9a-f]{64}\.tar$/.test(name));
    return isOriginal(kind) ? names : names.filter(typeOf);
}

/** Oldest first, so that for a kind with a limit they are still the first to go. */
async function byAge(dir, names) {
    const age = new Map();
    for (const name of names) age.set(name, (await fs.promises.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0);
    return names.sort((a, b) => age.get(a) - age.get(b));
}

/**
 * Copy what the file servers do not have of a kind. Nothing here is deleted.
 *
 * @returns {Promise<{here: number, copied: number, bytes: number, left: number}>}
 */
async function copyKind(kind, { atOnce = 4, say = () => {} } = {}) {
    const dir = dirOf(kind);
    const names = await namesOf(kind);
    const lacking = () => storedFiles.withKind(kind, () => fileServer.missing(kind, names));
    let list = names.length ? await lacking() : [];
    if (!isOriginal(kind)) list = await byAge(dir, list);
    let next = 0; let bytes = 0; let copied = 0; let gone = 0;
    say(0, list.length);
    await Promise.all(Array.from({ length: LARGE.has(kind) ? Math.min(atOnce, 3) : atOnce }, async () => {
        while (next < list.length) {
            const name = list[next++];
            const file = path.join(dir, name);
            const stat = await fs.promises.stat(file).catch(() => null);
            // Removed since it was listed, or stored anew, which must not be written over.
            if (!stat || await fileServer.find(kind, name, { bytes: false })) { gone += 1; continue; }
            await storedFiles.copyIn(kind, name, file, { type: typeOf(name) });
            copied += 1; bytes += stat.size;
            say(copied + gone, list.length);
        }
    }));
    return { here: names.length, copied, bytes, left: list.length ? (await lacking()).length : 0 };
}

/** Move a kind that can be made again. A file leaves its folder once its sha256 matches there. */
async function moveKind(kind, { say = () => {} } = {}) {
    const dir = dirOf(kind);
    const names = await byAge(dir, await namesOf(kind));
    if (!names.length) return 0;
    const mapTiles = kind === 'map-tiles' ? require('../map-tile-cache.service') : null;
    if (mapTiles) await mapTiles.tell(); else await require('../review-imagery-storage.service').tellLimit();
    const send = async (name, file) => {
        if (!mapTiles) { await storedFiles.take(kind, name, file, { type: typeOf(name) }); return; }
        const bytes = await fs.promises.readFile(file);
        await fileServer.put(kind, name, bytes, typeOf(name), require('crypto').createHash('sha256').update(bytes).digest('hex'));
        await fs.promises.rm(file, { force: true });
    };
    let next = 0; let done = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < names.length) {
            const name = names[next++];
            const file = path.join(dir, name);
            // One made again since is newer than the old file, which then only goes.
            if (await fileServer.find(kind, name, { bytes: false })) await fs.promises.rm(file, { force: true });
            else await send(name, file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
            say(done += 1, names.length);
        }
    }));
    return done;
}

const sent = new Set();              // the kinds done since MARP started
const progress = new Map();          // group -> how far it is
let working = null;
let notBefore = 0;

/** Send what has not been sent. One run at a time, and a no-op once all is done. */
function send() {
    if (Date.now() < notBefore) return working ?? Promise.resolve();
    working ??= (async () => {
        const { groups } = await fileServer.ready();
        for (const kind of KINDS) {
            if (sent.has(kind)) continue;
            const group = groupOf(kind);
            const keepers = (groups.get(group)?.members ?? []).filter((m) => m.task !== 'leave');
            const original = isOriginal(kind);
            if (!keepers.some((m) => !original || !m.server.built_in)) continue;
            const say = (done, of) => { if (of) progress.set(group, { done, of }); };
            try {
                if (original) {
                    const { copied, left } = await copyKind(kind, { say });
                    if (copied) console.log(`${copied} ${kind} copied from their folder to the file server.`);
                    if (left) throw new Error(`${left} of ${kind} did not get there.`);
                } else {
                    const moved = await moveKind(kind, { say });
                    if (moved) console.log(`${moved} ${kind} moved from their folder to the file server.`);
                }
                sent.add(kind);
            } finally { progress.delete(group); }
        }
    })().catch((error) => { notBefore = Date.now() + AGAIN_MS; throw error; }).finally(() => { working = null; });
    return working;
}

/** How far a group of files is, or null when none are being sent. */
const progressOf = (group) => progress.get(group) ?? null;

module.exports = { send, copyKind, progressOf, KINDS };
