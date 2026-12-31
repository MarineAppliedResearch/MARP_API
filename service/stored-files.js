/**
 * Every file MARP keeps, whichever machine it is on (MARP#40).
 *
 * With a file server, or several, files are stored there. Where there is none at
 * all, they are in this server's own folders. Nothing outside this module needs to know
 * which.
 *
 * **A file not yet copied to the file server is found in its old folder.** So a MARP can start
 * using a file server first and have its files copied after (scripts/copy-files-to-file-server.js),
 * and nothing is missing in between. New files only ever go to the file server.
 *
 * A file server that is down is never taken for a file that is missing: that throws, and only
 * a file that is really not there gives null or false.
 *
 * @fileoverview Store, read, send and remove the files MARP keeps.
 * @module service/stored-files
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');

const fileServer = require('./file-server.service');
const { ARTIFACT_DIRECTORY, DATASET_DIRECTORY } = require('../config/gpu-orchestration');
const { STORAGE_DIR, FULL_FRAME_STORAGE_DIR } = require('../config/thumbnails');

const REPO_ROOT = path.join(__dirname, '..');
const LARGE_BYTES = 16 * 1024 * 1024;       // over this a file goes in as many goes as it takes

/**
 * The kinds of file, where each is on this server's disk, and what the file server is told.
 * Only pictures cut from the video may be removed for space; everything else is kept for good.
 */
const KINDS = {
    thumbnails: { dir: () => STORAGE_DIR, about: { workersMayWrite: false, keep: false, removeFirst: 'least-viewed' } },
    'full-frames': { dir: () => FULL_FRAME_STORAGE_DIR, about: { workersMayWrite: false, keep: false, removeFirst: 'least-viewed' } },
    'species-pictures': { dir: () => path.join(REPO_ROOT, 'storage', 'species-pictures'), about: { workersMayWrite: false, keep: true } },
    // The video as it was when a 60 second substrate record was made (#418): kept for good.
    screenshots: { dir: () => path.join(REPO_ROOT, 'storage', 'screenshots'), about: { workersMayWrite: false, keep: true } },
    'raw-files': { dir: () => require('./positional-storage.service').storageDir(), about: { workersMayWrite: false, keep: true } },
    // Named by their `storage_path`, beneath the model store.
    models: { dir: () => require('./model-artifact.service').storageRoot(), about: { workersMayWrite: false, keep: true } },
    // What GPU jobs sent back, each named by its sha256.
    'gpu-files': { dir: () => ARTIFACT_DIRECTORY, about: { workersMayWrite: false, keep: true } },
    // Packaged datasets, `<sha256>.tar`, and the crops their pages show, `<dataset id>/...`.
    datasets: { dir: () => DATASET_DIRECTORY, about: { workersMayWrite: false, keep: true } },
    'dataset-crops': { dir: () => path.join(DATASET_DIRECTORY, 'pictures'), about: { workersMayWrite: false, keep: true } },
    // The GPU worker's own versions, and a copy of what installing one downloads, each named by its sha256.
    'worker-files': { dir: () => path.join(REPO_ROOT, 'storage', 'worker-files'), about: { workersMayWrite: false, keep: true } },
};

const { FileServerError } = fileServer;
/** As it was last known. A function that is about to store or look for something asks `usesFileServer`. */
const onFileServer = () => fileServer.isSetUp();
const usesFileServer = async () => { await fileServer.ready(); return onFileServer(); };

/** A file's place in its old folder. A name can never climb out of it. */
function localPath(kind, name) {
    const dir = path.resolve(KINDS[kind].dir());
    const file = path.resolve(dir, name);
    if (!file.startsWith(dir + path.sep)) throw new Error(`${JSON.stringify(name)} is not a name for a stored file.`);
    return file;
}
const localStat = (kind, name) => fs.promises.stat(localPath(kind, name)).then((s) => (s.isFile() ? s : null), () => null);

/* ------------------------------------------------------------ what the file server is told */

const TELL_AGAIN_MS = 30000;                 // when one of several was away
const told = new Map();                      // kind -> which servers, and the promise of having told them
function tell(kind) {
    const servers = fileServer.arrangement(kind);
    const last = told.get(kind);
    if (last && last.servers === servers && Date.now() < last.until) return last.work;
    const now = { servers, until: Infinity, work: fileServer.setKind(kind, KINDS[kind].about) };
    told.set(kind, now);
    now.work.then(({ all }) => { if (!all) now.until = Date.now() + TELL_AGAIN_MS; }, () => { if (told.get(kind) === now) told.delete(kind); });
    return now.work;
}

/** Runs something that needs a kind to be there, telling the file server of it when it is new. */
async function withKind(kind, work) {
    await fileServer.ready();
    await tell(kind);
    try {
        return await work();
    } catch (error) {
        if (error.code !== 'NO_SUCH_KIND') throw error;
        told.delete(kind);                   // it has been set up afresh since
        await tell(kind);
        return work();
    }
}

/* ---------------------------------------------------------------------------- storing */

const sha256Of = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
async function sha256OfFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

/** Written beside and renamed, so nobody ever reads half a file. */
async function putLocal(kind, name, write) {
    const file = localPath(kind, name);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const part = `${file}.${process.pid}-${crypto.randomUUID().slice(0, 8)}.part`;
    try {
        await write(part);
        await fs.promises.rename(part, file);
    } catch (error) {
        await fs.promises.rm(part, { force: true });
        throw error;
    }
}

/**
 * Store a file from memory, replacing any of the same name.
 *
 * @throws {FileServerError} When the file server could not take it. Nothing was stored.
 */
async function put(kind, name, bytes, type = 'application/octet-stream') {
    if (!await usesFileServer()) return putLocal(kind, name, (part) => fs.promises.writeFile(part, bytes));
    localPath(kind, name);                   // the same names are refused either way
    await withKind(kind, () => fileServer.put(kind, name, bytes, type, sha256Of(bytes)));
    // A copy left from before the file server must not be what is found if this one goes.
    return fs.promises.rm(localPath(kind, name), { force: true });
}

/**
 * Store a file that is on this disk, which is gone from there afterwards.
 *
 * @param {string} [options.sha256] - When it is already known.
 */
async function take(kind, name, file, { type = 'application/octet-stream', sha256 = null } = {}) {
    if (!await usesFileServer()) {
        const into = localPath(kind, name);
        await fs.promises.mkdir(path.dirname(into), { recursive: true });
        return fs.promises.rename(file, into).catch(async (error) => {
            if (error.code !== 'EXDEV') throw error;            // on another disk
            await putLocal(kind, name, (part) => fs.promises.copyFile(file, part));
            await fs.promises.rm(file, { force: true });
        });
    }
    await copyIn(kind, name, file, { type, sha256 });
    return fs.promises.rm(file, { force: true });
}

/** Store a copy of a file that is on this disk, leaving it where it is. */
async function copyIn(kind, name, file, { type = 'application/octet-stream', sha256 = null } = {}) {
    if (!await usesFileServer()) return putLocal(kind, name, (part) => fs.promises.copyFile(file, part));
    const { size } = await fs.promises.stat(file);
    return withKind(kind, async () => {
        if (size <= LARGE_BYTES) return fileServer.put(kind, name, await fs.promises.readFile(file), type, sha256 || await sha256OfFile(file));
        return fileServer.putFile(kind, name, file, { type, size, sha256: sha256 || await sha256OfFile(file) });
    });
}

/* ---------------------------------------------------------------------------- reading */

const NOT_SET_UP = new Set(['NO_SUCH_KIND']);
/** Asks the file server, then the old folder. */
async function first(kind, name, ask, local) {
    if (await usesFileServer()) {
        let down = null;
        try {
            const found = await ask();
            if (found) return found;
        } catch (error) {
            if (!(error instanceof FileServerError)) throw error;
            if (!NOT_SET_UP.has(error.code)) down = error;
        }
        if (await localStat(kind, name)) return local();
        if (down) throw down;
        return null;
    }
    return await localStat(kind, name) ? local() : null;
}

/** A small file, whole. Null when there is none. */
const read = (kind, name) => first(kind, name,
    async () => (await fileServer.find(kind, name))?.bytes,
    () => fs.promises.readFile(localPath(kind, name)));

/**
 * A file's size, and its sha256 where that is known without reading it. Null when there is none.
 *
 * @returns {Promise<{bytes: number, sha256: string|null}|null>}
 */
const stat = (kind, name) => first(kind, name, async () => {
    const found = await fileServer.open(kind, name, { method: 'HEAD' });
    if (!found) return null;
    found.stream.resume();
    return { bytes: Number(found.headers['content-length']), sha256: found.headers['x-marp-sha256'] || null };
}, async () => ({ bytes: (await localStat(kind, name)).size, sha256: null }));

const has = (kind, name) => stat(kind, name).then(Boolean);

/** Which of many files are nowhere. */
async function missing(kind, names) {
    let left = names;
    if (await usesFileServer()) left = await withKind(kind, () => fileServer.missing(kind, names));
    const gone = [];
    for (const name of left) if (!await localStat(kind, name)) gone.push(name);
    return gone;
}

/** Several ranges at once are answered with the whole file, which is always right. */
const SINGLE_RANGE = /^bytes=\d*-\d*$/;

/**
 * Answer a request with a file, or with the part of it that was asked for.
 *
 * The caller sets its own headers first; content-type is the caller's to say.
 *
 * @param {Object} [options]
 * @param {boolean} [options.mayRedirect] - The asker is a browser, which can be sent to the file server.
 * @returns {Promise<boolean>} False when there is no such file, and nothing was sent.
 * @throws {FileServerError} When the file server is down and the file is not here either.
 */
async function send(req, res, kind, name, { mayRedirect = false } = {}) {
    const found = await first(kind, name, async () => {
        const direct = mayRedirect ? await fileServer.direct(kind, name) : { url: null };
        if (!direct) return null;
        if (direct.url) return { redirect: direct.url };
        return fileServer.open(kind, name, { headers: SINGLE_RANGE.test(req.headers.range || '') ? { range: req.headers.range } : {} });
    }, () => ({ file: localPath(kind, name) }));
    if (!found) return false;
    if (found.redirect) { res.set('Cache-Control', 'no-store').redirect(302, found.redirect); return true; }
    if (found.file) {
        await new Promise((resolve, reject) => { res.sendFile(found.file, (error) => (error && !res.headersSent ? reject(error) : resolve())); });
        return true;
    }
    res.status(found.status);
    for (const header of ['content-length', 'content-range', 'accept-ranges', 'last-modified']) if (found.headers[header]) res.set(header, found.headers[header]);
    if (!res.get('content-type')) res.type(found.headers['content-type'] || 'application/octet-stream');
    // Whoever asked may leave part way through. That is not a failure.
    await pipeline(found.stream, res).catch((error) => { if (!res.destroyed && !res.writableEnded) throw error; });
    return true;
}

/**
 * Something that needs the file to be on this disk, such as ffmpeg. With a file server it is
 * fetched into a temporary folder and gone again afterwards.
 *
 * @param {(file: string) => Promise<*>} work
 * @returns {Promise<*>} What `work` gave, or null when there is no such file.
 */
async function withFile(kind, name, work) {
    const found = await first(kind, name, () => fileServer.open(kind, name), () => ({ file: localPath(kind, name) }));
    if (!found) return null;
    if (found.file) return work(found.file);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'marp-file-'));
    try {
        const file = path.join(dir, path.basename(name));
        await pipeline(found.stream, fs.createWriteStream(file));
        return await work(file);
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
}

/* ---------------------------------------------------------------- a cache for large files */

const CACHE_DIR = () => path.resolve(REPO_ROOT, process.env.FILE_CACHE_DIR || path.join('storage', 'file-cache'));
const cacheMostBytes = () => (Number(process.env.FILE_CACHE_MAX_GB) || 20) * 1024 ** 3;
const IN_USE_MS = 10 * 60 * 1000;            // one used this lately may still be open
const fetching = new Map();

/**
 * A file on this disk for work that reads all over it, such as looking inside a dataset. With a
 * file server it is fetched once and kept in a cache of limited size, the longest unused going first.
 *
 * @returns {Promise<string|null>} Its path, for reading only and only now. Null when there is none.
 */
async function cached(kind, name) {
    if (!await usesFileServer() || await localStat(kind, name)) return await localStat(kind, name) ? localPath(kind, name) : null;
    const file = path.join(CACHE_DIR(), kind, name);
    if (!fetching.has(file)) {
        fetching.set(file, (async () => {
            if (await fs.promises.stat(file).catch(() => null)) return true;
            const found = await fileServer.open(kind, name);
            if (!found) return false;
            const part = `${file}.${crypto.randomUUID().slice(0, 8)}.part`;
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            try {
                await makeRoom(Number(found.headers['content-length']) || 0);
                await pipeline(found.stream, fs.createWriteStream(part));
                await fs.promises.rename(part, file);
            } finally { await fs.promises.rm(part, { force: true }); }
            return true;
        })().finally(() => fetching.delete(file)));
    }
    if (!await fetching.get(file)) return null;
    await fs.promises.utimes(file, new Date(), new Date()).catch(() => {});
    return file;
}

/** Drops the longest unused files until this many more bytes fit. */
async function makeRoom(more) {
    const all = [];
    async function walk(dir) {
        for (const entry of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) await walk(full);
            else { const s = await fs.promises.stat(full).catch(() => null); if (s) all.push({ full, bytes: s.size, at: s.mtimeMs }); }
        }
    }
    await walk(CACHE_DIR());
    let used = all.reduce((n, f) => n + f.bytes, 0);
    for (const { full, bytes, at } of all.sort((a, b) => a.at - b.at)) {
        if (used + more <= cacheMostBytes()) return;
        if (Date.now() - at < IN_USE_MS) continue;
        await fs.promises.rm(full, { force: true }).then(() => { used -= bytes; }, () => {});
    }
}

/** Remove a folder of files, wherever they are. */
async function removeFolder(kind, folder) {
    if (await usesFileServer()) await withKind(kind, () => fileServer.remove(kind, `${folder}/`));
    await fs.promises.rm(localPath(kind, folder), { recursive: true, force: true });
}

/** Remove a file from wherever it is. One that is not there is not an error. */
async function remove(kind, name) {
    if (await usesFileServer()) await withKind(kind, () => fileServer.remove(kind, name));
    await fs.promises.rm(localPath(kind, name), { force: true });
}

/** Remove only what is left of a file in its old folder. */
const removeLocal = (kind, name) => fs.promises.rm(localPath(kind, name), { force: true });

/** Where a kind is kept, for the admin page. */
const location = (kind) => (onFileServer() ? fileServer.placeOf(kind) : path.resolve(KINDS[kind].dir()));

module.exports = {
    KINDS, FileServerError, onFileServer, put, take, copyIn, read, stat, has, missing, send, withFile, cached,
    remove, removeFolder, removeLocal, location, withKind, tell, localPath,
};
