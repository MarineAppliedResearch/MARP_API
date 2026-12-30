/**
 * Every file MARP keeps, whichever machine it is on (MARP#40).
 *
 * With a file server set up (MARP_FILES_URL), files are stored there. Without one, they are
 * in this server's own folders, as they always were. Nothing outside this module needs to know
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
    'raw-files': { dir: () => require('./positional-storage.service').storageDir(), about: { workersMayWrite: false, keep: true } },
};

const { FileServerError } = fileServer;
const onFileServer = () => fileServer.isSetUp();

/** A file's place in its old folder. A name can never climb out of it. */
function localPath(kind, name) {
    const dir = path.resolve(KINDS[kind].dir());
    const file = path.resolve(dir, name);
    if (!file.startsWith(dir + path.sep)) throw new Error(`${JSON.stringify(name)} is not a name for a stored file.`);
    return file;
}
const localStat = (kind, name) => fs.promises.stat(localPath(kind, name)).then((s) => (s.isFile() ? s : null), () => null);

/* ------------------------------------------------------------ what the file server is told */

const told = new Map();                      // kind -> the promise of having told it
function tell(kind) {
    if (!told.has(kind)) {
        const work = fileServer.setKind(kind, KINDS[kind].about);
        told.set(kind, work);
        work.catch(() => told.delete(kind));
    }
    return told.get(kind);
}

/** Runs something that needs a kind to be there, telling the file server of it when it is new. */
async function withKind(kind, work) {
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
    if (!onFileServer()) return putLocal(kind, name, (part) => fs.promises.writeFile(part, bytes));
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
    if (!onFileServer()) {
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

/** Send a file on this disk to the file server, leaving it where it is. */
async function copyIn(kind, name, file, { type = 'application/octet-stream', sha256 = null } = {}) {
    const { size } = await fs.promises.stat(file);
    await withKind(kind, async () => {
        if (size <= LARGE_BYTES) return fileServer.put(kind, name, await fs.promises.readFile(file), type, sha256 || await sha256OfFile(file));
        return fileServer.putFile(kind, name, file, { type, size, sha256: sha256 || await sha256OfFile(file) });
    });
}

/* ---------------------------------------------------------------------------- reading */

const NOT_SET_UP = new Set(['NO_SUCH_KIND']);
/** Asks the file server, then the old folder. */
async function first(kind, name, ask, local) {
    if (onFileServer()) {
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

const has = (kind, name) => first(kind, name,
    async () => Boolean(await fileServer.find(kind, name, { bytes: false })),
    () => true).then(Boolean);

/** Which of many files are nowhere. */
async function missing(kind, names) {
    let left = names;
    if (onFileServer()) left = await withKind(kind, () => fileServer.missing(kind, names));
    const gone = [];
    for (const name of left) if (!await localStat(kind, name)) gone.push(name);
    return gone;
}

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
    const direct = mayRedirect && onFileServer() ? await fileServer.directAddress(kind, name) : null;
    const found = await first(kind, name, async () => {
        if (direct) return await fileServer.find(kind, name, { bytes: false }) && { redirect: direct };
        return fileServer.open(kind, name, { headers: req.headers.range ? { range: req.headers.range } : {} });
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

/** Remove a file from wherever it is. One that is not there is not an error. */
async function remove(kind, name) {
    if (onFileServer()) await withKind(kind, () => fileServer.remove(kind, name));
    await fs.promises.rm(localPath(kind, name), { force: true });
}

/** Remove only what is left of a file in its old folder. */
const removeLocal = (kind, name) => fs.promises.rm(localPath(kind, name), { force: true });

/** Where a kind is kept, for the admin page. */
const location = (kind) => (onFileServer() ? 'File server' : path.resolve(KINDS[kind].dir()));

module.exports = {
    KINDS, FileServerError, onFileServer, put, take, copyIn, read, has, missing, send, withFile, remove, removeLocal, location, withKind, localPath,
};
