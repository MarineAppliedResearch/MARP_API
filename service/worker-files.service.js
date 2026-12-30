/**
 * The worker, hosted by MARP: its versions, and a copy of everything an install downloads (MARP#40).
 *
 * **A computer that can reach MARP can get a worker.** The installer and updates always come from
 * here. PyTorch, Chromium, Python and the packages come from their usual sites, and from here when
 * one of those cannot be reached.
 *
 * A version arrives as its files and a `release.json`, written by the worker's own build, that names
 * each of them by SHA-256. The large files are not sent with it: MARP reads the list and fetches them
 * itself, in the background, and keeps one only when it is exactly what the list says.
 *
 * Every file is stored under its SHA-256, so versions share what they have in common.
 *
 * @fileoverview Keep and serve worker versions and what they need.
 * @author Isaac Travers
 * @module service/worker-files
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const db = require('../model');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const storedFiles = require('./stored-files');

const KIND = 'worker-files';
/** Where MARP serves them. The installers and the updater are given addresses beneath it. */
const SERVE_PATH = '/worker-files';

const SHA256 = /^[0-9a-f]{64}$/;
/** What a version or a platform may be called, and a file: each becomes part of an address. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+!-]{0,254}$/;

/** The largest file taken in either way. PyTorch is the largest there is, at 2.8 GB. */
const MOST_BYTES = 8 * 1024 ** 3;
const MOST_FILES = 2000;
const AT_ONCE = 3;
const TRIES = 3;
/** The longest one file may take. A slow connection fetching PyTorch needs hours, not minutes. */
const FETCH_MS = 6 * 60 * 60 * 1000;

const refuse = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);

/* ------------------------------------------------------------------------------ taking files in */

/**
 * Writes a stream to a temporary file and stores it, if it is what it should be.
 *
 * @param {import('stream').Readable} stream - The bytes.
 * @param {string} sha256 - What they must hash to.
 * @param {number} [size] - How many there must be, where that is known.
 * @param {(bytes: number) => void} [arrived] - Told how many bytes there are so far.
 * @returns {Promise<number>} How many bytes were stored.
 * @throws {ApiError} When they are something else. Nothing is kept.
 */
async function keep(stream, sha256, size = null, arrived = null) {
    const file = path.join(os.tmpdir(), `marp-worker-file-${crypto.randomUUID()}.part`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const measure = new Transform({
        transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > (size ?? MOST_BYTES)) return done(refuse('The file is larger than it should be.'));
            hash.update(chunk);
            if (arrived) arrived(bytes);
            return done(null, chunk);
        },
    });
    try {
        await pipeline(stream, measure, fs.createWriteStream(file));
        const actual = hash.digest('hex');
        if (actual !== sha256 || (size !== null && bytes !== size)) {
            throw refuse(`The bytes received hash to ${actual}, not ${sha256}. Nothing was kept.`);
        }
        await storedFiles.take(KIND, sha256, file, { sha256 });
        return bytes;
    } finally {
        await fs.promises.rm(file, { force: true });
    }
}

/**
 * Takes in one of a version's own files, before the version that names it.
 *
 * @param {string} sha256 - From its `release.json`.
 * @param {import('stream').Readable} stream - The request.
 * @returns {Promise<{sha256: string, stored: boolean}>} `stored` is false when it was here already.
 */
async function receive(sha256, stream) {
    if (!SHA256.test(sha256)) throw refuse('A file is named by its SHA-256.');
    if (await storedFiles.has(KIND, sha256)) { stream.resume(); return { sha256, stored: false }; }
    await keep(stream, sha256);
    return { sha256, stored: true };
}

/** One of a version's files, checked. Nothing in a description is taken on trust: workers run these. */
function checkedFile(about, what) {
    const sound = about && FILE_NAME.test(about.name) && SHA256.test(about.sha256)
        && Number.isSafeInteger(about.size_bytes) && about.size_bytes > 0 && about.size_bytes <= MOST_BYTES;
    if (!sound) throw refuse(`${what} is not described properly: it needs a plain name, a size_bytes and a sha256.`);
    return { name: about.name, size_bytes: about.size_bytes, sha256: about.sha256 };
}

function checkedManifest(said) {
    const about = said || {};
    for (const field of ['version', 'platform', 'architecture']) {
        if (typeof about[field] !== 'string' || !PLAIN_NAME.test(about[field])) throw refuse(`release.json has no usable ${field}.`);
    }
    if (!about.package && !about.installer) throw refuse('release.json names neither a package nor an installer.');
    const runtimes = about.compute_runtimes;
    if (about.package && !(Array.isArray(runtimes) && runtimes.length && runtimes.every((one) => typeof one === 'string' && PLAIN_NAME.test(one) && one.length <= 32))) {
        throw refuse('release.json does not say which runtimes its package serves.');
    }
    const downloads = about.downloads ?? [];
    if (!Array.isArray(downloads) || downloads.length > MOST_FILES) throw refuse('release.json has no usable list of downloads.');
    return {
        version: about.version, platform: about.platform, architecture: about.architecture,
        compute_runtimes: runtimes || [],
        worker_commit: typeof about.worker_commit === 'string' ? about.worker_commit.slice(0, 64) : null,
        package: about.package ? checkedFile(about.package, 'The package') : null,
        installer: about.installer ? checkedFile(about.installer, 'The installer') : null,
        downloads: downloads.map((one, at) => {
            let url = null;
            try { url = new URL(one.url); } catch { /* refused below */ }
            if (!url || url.protocol !== 'https:') throw refuse(`downloads[${at}] has no https address.`);
            return { ...checkedFile(one, `downloads[${at}]`), url: url.href };
        }),
    };
}

const plain = (row) => row.get({ plain: true });
const NEWEST_FIRST = [['added_at', 'DESC'], ['id', 'DESC']];

/**
 * Adds a version, once the files that are its own are here.
 *
 * The same version may be given again until workers are offered it. After that it may not be
 * changed: a worker that has it would never take the difference.
 *
 * @param {Object} said - The `release.json`.
 * @param {number|null} userId - Who is adding it.
 * @returns {Promise<Object>} The version as recorded.
 */
async function addVersion(said, userId) {
    const manifest = checkedManifest(said);
    const { version, platform, architecture } = manifest;
    for (const own of [manifest.package, manifest.installer]) {
        if (!own) continue;
        const held = await storedFiles.stat(KIND, own.sha256);
        if (!held) throw refuse(`${own.name} has not been sent to MARP yet.`);
        if (held.bytes !== own.size_bytes) throw refuse(`${own.name} is ${held.bytes} bytes here, not ${own.size_bytes}.`);
    }
    const where = { version, platform, architecture };
    const before = await db.worker_versions.findOne({ where });
    if (before && before.manifest.package?.sha256 !== manifest.package?.sha256 && await db.worker_releases.count({ where })) {
        throw new ApiError(409, ERROR_CODES.CONFLICT, `Workers are already offered version ${version}, so it cannot be changed. Give the new one another number.`);
    }
    const row = before || db.worker_versions.build(where);
    await row.set({ manifest, added_at: new Date(), added_by_user_id: userId || null }).save();
    served = null;
    return plain(row);
}

/* ----------------------------------------------------------------------------- finding versions */

/**
 * The newest version of each platform, newest first.
 *
 * @returns {Promise<Array<Object>>}
 */
async function newestVersions() {
    const rows = (await db.worker_versions.findAll({ order: NEWEST_FIRST })).map(plain);
    return rows.filter((row, at) => rows.findIndex((one) => one.platform === row.platform && one.architecture === row.architecture) === at);
}

/** A version that has a package to update from, by its number, or the newest there is. */
async function withPackage(version = null) {
    const rows = await db.worker_versions.findAll({ where: version ? { version } : {}, order: NEWEST_FIRST });
    return rows.map(plain).find((row) => row.manifest.package) || null;
}

/** Where a worker is told to fetch a file: beneath whatever address it reaches MARP at. */
const addressOf = (file) => `${SERVE_PATH}/${file.sha256}/${encodeURIComponent(file.name)}`;

/* ---------------------------------------------------------------------------------- serving them */

// What may be fetched without signing in: update packages and the public files an install needs.
// Never an installer, which can carry a code that joins a worker to MARP. Read once and again
// whenever a version is added, so a request costs no query.
let served = null;                        // { files: Map(sha256 -> name), readAt }
const SERVED_MS = 60 * 1000;              // another process may have added one
async function publicFiles() {
    if (!served || Date.now() - served.readAt > SERVED_MS) {
        const files = new Map();
        for (const { manifest } of await db.worker_versions.findAll({ attributes: ['manifest'], raw: true })) {
            for (const file of [manifest.package, ...manifest.downloads]) if (file) files.set(file.sha256, file.name);
        }
        served = { files, readAt: Date.now() };
    }
    return served.files;
}

/**
 * Sends one of the files an install or an update needs, or part of one.
 *
 * MARP always passes these on itself. An installer has no MARP sign-in, so it could not fetch
 * one from the file server.
 *
 * @returns {Promise<boolean>} False when there is no such file to give.
 */
async function sendPublic(req, res, sha256) {
    if (!SHA256.test(sha256) || !(await publicFiles()).has(sha256)) return false;
    // Named by what is in it, so it never changes.
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('application/octet-stream');
    return storedFiles.send(req, res, KIND, sha256);
}

/** The newest installer for each platform, as `{platform, version, name, size_bytes, sha256}`. */
async function installers() {
    const rows = (await db.worker_versions.findAll({ order: NEWEST_FIRST })).map(plain).filter((row) => row.manifest.installer);
    return rows.filter((row, at) => rows.findIndex((one) => one.platform === row.platform) === at)
        .map(({ platform, version, manifest }) => ({ platform, version, ...manifest.installer }));
}

/** Sends the newest installer for a platform to somebody signed in. */
async function sendInstaller(req, res, platform) {
    const installer = (await installers()).find((one) => one.platform === platform);
    if (!installer) return false;
    res.set('Cache-Control', 'no-store');
    res.attachment(installer.name);
    res.type('application/octet-stream');
    return storedFiles.send(req, res, KIND, installer.sha256);
}

/* ------------------------------------------------------------- a copy of what an install downloads */

let collecting = null;                    // the promise of a collection under way
let again = false;                        // a version was added while it was going
let failures = [];                        // what the last one could not get: { name, error }
let round = null;                         // the promise of the pass it is on
let stopping = null;                      // the AbortController of that pass
let cancelled = false;                    // somebody stopped the last one
const arriving = new Map();               // sha256 -> { name, size_bytes, received }, the files on their way

/** Every download the newest versions need, once each. */
async function needed() {
    const files = new Map();
    for (const { manifest } of await newestVersions()) for (const one of manifest.downloads) files.set(one.sha256, one);
    return [...files.values()];
}

async function fetchOne(file, stopped) {
    const { name, size_bytes } = file;
    try {
        for (let tried = 1; ; tried += 1) {
            const now = { name, size_bytes, received: 0 };
            arriving.set(file.sha256, now);
            try {
                const answer = await fetch(file.url, { signal: AbortSignal.any([stopped, AbortSignal.timeout(FETCH_MS)]) });
                if (!answer.ok) throw new Error(`it answered ${answer.status}`);
                await keep(Readable.fromWeb(answer.body), file.sha256, size_bytes, (bytes) => { now.received = bytes; });
                return;
            } catch (error) {
                if (tried >= TRIES || stopped.aborted) throw error;
                await new Promise((done) => setTimeout(done, 2000 * tried));
                stopped.throwIfAborted();
            }
        }
    } finally { arriving.delete(file.sha256); }
}

/**
 * Fetches whatever the newest versions need and MARP does not have. One at a time: asked again
 * while it is going, it looks once more when it is done, since what is needed may have changed.
 *
 * @returns {Promise<{had: number, fetched: number, failed: Array<{name: string, error: string}>}>}
 */
function collect() {
    if (collecting) again = true;
    else {
        const once = async () => {
            stopping = new AbortController();
            const stopped = stopping.signal;
            cancelled = false;
            const files = await needed();
            const missing = new Set(files.length ? await storedFiles.missing(KIND, files.map((one) => one.sha256)) : []);
            const left = files.filter((one) => missing.has(one.sha256));
            const failed = [];
            await Promise.all(Array.from({ length: AT_ONCE }, async () => {
                for (let file = left.shift(); file && !stopped.aborted; file = left.shift()) {
                    try { await fetchOne(file, stopped); } catch (error) {
                        // One that was stopped did not go wrong.
                        if (!stopped.aborted) failed.push({ name: file.name, error: error.cause?.message || error.message });
                    }
                }
            }));
            cancelled = stopped.aborted;
            failures = failed;
            return { had: files.length - missing.size, fetched: missing.size - failed.length - left.length, failed };
        };
        collecting = (async () => {
            let done;
            do { again = false; round = once(); done = await round; } while (again);
            return done;
        })().finally(() => { collecting = null; });
    }
    return collecting;
}

/**
 * Stops fetching. Whole files are kept; the ones part way through are not. Asking for them again
 * with `collect` carries on with what is still missing.
 *
 * @returns {Promise<void>} Once nothing is being fetched.
 */
async function stopCollecting() {
    if (!collecting) return;
    again = false;
    stopping?.abort();
    // Not `collecting`: somebody may have asked for it again already.
    await round?.catch(() => {});
}

/**
 * How much of what an install needs MARP has a copy of, and what is on its way.
 *
 * `cancelled` says somebody stopped it. That lasts until MARP restarts, which fetches what is missing.
 *
 * @returns {Promise<{files: number, bytes: number, have: number, have_bytes: number, collecting: boolean, cancelled: boolean,
 *     arriving: Array<{name: string, size_bytes: number, received: number}>, failed: Array}>}
 */
async function copies() {
    const files = await needed();
    const missing = new Set(files.length ? await storedFiles.missing(KIND, files.map((one) => one.sha256)) : []);
    const have = files.filter((one) => !missing.has(one.sha256));
    const bytes = (list) => list.reduce((sum, one) => sum + one.size_bytes, 0);
    return { files: files.length, bytes: bytes(files), have: have.length, have_bytes: bytes(have),
        collecting: collecting !== null, cancelled: !collecting && cancelled,
        // One that has just been stored is counted above already.
        arriving: [...arriving].filter(([sha256]) => missing.has(sha256)).map(([, one]) => ({ ...one })), failed: collecting ? [] : failures };
}

module.exports = {
    KIND, SERVE_PATH, PLAIN_NAME, receive, addVersion, newestVersions, withPackage, addressOf, sendPublic, installers, sendInstaller, collect, stopCollecting, copies,
};
