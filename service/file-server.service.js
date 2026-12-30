/**
 * MARP's side of the MARP File Server (MARP#40).
 *
 * MARP decides what is kept there and for how long; the file server keeps it. Set up by
 * MARP_FILES_URL and MARP_FILES_KEY. Without them MARP keeps files itself, as it always has.
 *
 * @fileoverview Talk to the MARP File Server.
 * @module service/file-server
 */

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
// Only when a setting is read, so a script that stores files needs no database.
const database = () => require('../model');

const TIMEOUT_MS = 10000;
const DOWN_MS = 10000;               // after no answer, it is not asked again for this long
const SETTINGS_SECONDS = 60;

/** The file server cannot be reached, or could not do what it was asked. */
class FileServerError extends Error {
    constructor(message, { status = null, code = null } = {}) { super(message); this.name = 'FileServerError'; this.status = status; this.code = code; }
}

/** Where it is and the key it knows MARP by, or null when none is set up. */
function connection() {
    const url = String(process.env.MARP_FILES_URL || '').trim();
    const key = String(process.env.MARP_FILES_KEY || '').trim();
    return url && key ? { url: new URL(url), key } : null;
}
const isSetUp = () => connection() !== null;

const agents = new Map();
function agentFor(url) {
    const untrusted = process.env.MARP_FILES_ALLOW_UNTRUSTED_CERT === 'yes';
    const name = `${url.protocol}${untrusted}`;
    if (!agents.has(name)) {
        agents.set(name, url.protocol === 'https:'
            ? new https.Agent({ keepAlive: true, maxSockets: 64, rejectUnauthorized: !untrusted })
            : new http.Agent({ keepAlive: true, maxSockets: 64 }));
    }
    return agents.get(name);
}

let downUntil = 0;

/**
 * One request, with the whole answer read. For small files: a large one should be streamed.
 *
 * @returns {Promise<{status: number, headers: Object, body: Buffer}>}
 * @throws {FileServerError} When it does not answer, or answers that something failed.
 */
function ask(method, path, options = {}) {
    const { headers = {}, body = null, accept = [404], again = false, timeout = TIMEOUT_MS } = options;
    const to = connection();
    if (!to) return Promise.reject(new FileServerError('No file server is set up.'));
    if (Date.now() < downUntil) return Promise.reject(new FileServerError('The file server is not answering.'));
    return new Promise((resolve, reject) => {
        const fail = (error) => {
            downUntil = Date.now() + DOWN_MS;
            reject(new FileServerError(`The file server is not answering (${error.code || error.message}).`));
        };
        const url = new URL(path, to.url);
        const req = (url.protocol === 'https:' ? https : http).request(url, {
            method, agent: agentFor(url), timeout,
            headers: { ...headers, 'x-marp-files-key': to.key, ...(body ? { 'content-length': body.length } : {}) },
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('error', fail);
            res.on('end', () => {
                const answer = { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
                if (res.statusCode < 300 || accept.includes(res.statusCode)) return resolve(answer);
                let said = {};
                try { said = JSON.parse(answer.body.toString()).error || {}; } catch (e) { /* not ours */ }
                return reject(new FileServerError(said.message || `The file server answered ${res.statusCode}.`, { status: res.statusCode, code: said.code }));
            });
        });
        req.on('timeout', () => req.destroy(new Error('no answer in time')));
        req.on('error', (error) => {
            // It closed an idle connection just as this went out on it. Everything asked here can be asked twice.
            if (!again && req.reusedSocket && error.code === 'ECONNRESET') return resolve(ask(method, path, { ...options, again: true }));
            return fail(error);
        });
        req.end(body);
    });
}

/** The same, with JSON sent and read. Not finding it is a failure. */
async function askJson(method, path, value, options = {}) {
    const answer = await ask(method, path, {
        accept: [], ...options,
        ...(value === undefined ? {} : { body: Buffer.from(JSON.stringify(value)), headers: { 'content-type': 'application/json' } }),
    });
    return answer.body.length ? JSON.parse(answer.body.toString()) : null;
}

const address = (kind, path) => `/v1/files/${kind}/${path.split('/').map(encodeURIComponent).join('/')}`;

/** A file, or with `bytes` false only when it was stored. Null when it is not there. */
async function find(kind, path, { bytes = true } = {}) {
    const answer = await ask(bytes ? 'GET' : 'HEAD', address(kind, path));
    if (answer.status === 404) return null;
    return { storedAt: Date.parse(answer.headers['last-modified']), bytes: bytes ? answer.body : null };
}

const failure = (error) => new FileServerError(`The file server is not answering (${error.code || error.message}).`);

/**
 * A file, or part of one, as a stream that must be read or destroyed. Null when it is not there.
 *
 * @param {Object} [options.headers] - Such as `range`.
 * @returns {Promise<{status: number, headers: Object, stream: import('stream').Readable}|null>}
 */
function open(kind, path, { method = 'GET', headers = {} } = {}, again = false) {
    const to = connection();
    if (!to) return Promise.reject(new FileServerError('No file server is set up.'));
    if (Date.now() < downUntil) return Promise.reject(new FileServerError('The file server is not answering.'));
    return new Promise((resolve, reject) => {
        const url = new URL(address(kind, path), to.url);
        const req = (url.protocol === 'https:' ? https : http).request(url, { method, agent: agentFor(url), headers: { ...headers, 'x-marp-files-key': to.key } }, (res) => {
            req.setTimeout(0);           // whoever reads it may be slow; that is not the file server's doing
            if ([200, 206, 304, 416].includes(res.statusCode)) return resolve({ status: res.statusCode, headers: res.headers, stream: res });
            res.resume();
            if (res.statusCode === 404) return resolve(null);
            return reject(new FileServerError(`The file server answered ${res.statusCode}.`, { status: res.statusCode }));
        });
        req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('no answer in time')));
        req.on('error', (error) => {
            if (!again && req.reusedSocket && error.code === 'ECONNRESET') return resolve(open(kind, path, { method, headers }, true));
            downUntil = Date.now() + DOWN_MS;
            return reject(failure(error));
        });
        req.end();
    });
}

const UPLOAD_TRIES = 5;

/** Send a file from this disk, carrying on from where it got to when the connection breaks. */
async function putFile(kind, path, file, { type = 'application/octet-stream', sha256, size }) {
    const { id } = await askJson('POST', '/v1/uploads', { kind, path, size, sha256, type });
    for (let tries = 0; ; tries += 1) {
        const { received, state } = await askJson('GET', `/v1/uploads/${id}`);
        if (state !== 'receiving' || received === size) break;
        try {
            await new Promise((resolve, reject) => {
                const to = connection();
                const url = new URL(`/v1/uploads/${id}?from=${received}`, to.url);
                const body = fs.createReadStream(file, { start: received });
                const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'PUT', headers: { 'x-marp-files-key': to.key, 'content-length': size - received } }, (res) => {
                    res.resume();
                    res.on('end', () => (res.statusCode < 300 ? resolve() : reject(new Error(`it answered ${res.statusCode}`))));
                });
                req.on('error', reject);
                body.on('error', (error) => { req.destroy(); reject(error); });
                body.pipe(req);
            });
        } catch (error) {
            if (tries + 1 >= UPLOAD_TRIES) throw failure(error);
            await new Promise((done) => setTimeout(done, 1000 * 2 ** tries));
            downUntil = 0;
        }
    }
    // It checks the whole file against its sha256 before saying it has it.
    for (;;) {
        const { state, error } = await askJson('GET', `/v1/uploads/${id}`);
        if (state === 'stored') return;
        if (state === 'failed') throw new FileServerError(error.message, { status: 400, code: error.code });
        await new Promise((done) => setTimeout(done, 200));
    }
}

const remove = async (kind, path) => { await ask('DELETE', address(kind, path)); };

/** Which of many files it does not have. */
async function missing(kind, paths) {
    const out = [];
    for (let i = 0; i < paths.length; i += 10000) out.push(...(await askJson('POST', `/v1/check/${kind}`, { paths: paths.slice(i, i + 10000) }, { timeout: 60000 })).missing);
    return out;
}

/** Delete a folder of files, ending with `/`. */
async function removeFolder(kind, prefix) {
    let deleted = 0;
    for (;;) {
        const answer = await askJson('POST', `/v1/delete/${kind}`, { prefix }, { timeout: 120000 });
        deleted += answer.deleted;
        if (!answer.more) return deleted;
    }
}

/** One limit for several kinds. It answers within 20 seconds, and carries on removing by itself. */
const setLimit = (name, limit) => askJson('PUT', `/v1/limits/${name}`, limit, { timeout: 40000 });
const limits = async () => (await askJson('GET', '/v1/limits')).limits;

/** Which files went to stay within a limit, after number `after`. */
const removals = (after) => askJson('GET', `/v1/removals?after=${after}&limit=10000`);

/** Store a file. With `sha256`, it is refused if it does not arrive as sent. */
async function put(kind, path, bytes, type, sha256 = null) {
    await ask('PUT', address(kind, path), {
        body: bytes, headers: { 'content-type': type, ...(sha256 ? { 'x-marp-sha256': sha256 } : {}) }, accept: [],
    });
}

/**
 * Tell it what a kind of file is allowed. A lowered limit removes files at once.
 *
 * @returns {Promise<{files: number, bytes: number, removed: {files: number, bytes: number}}>}
 */
function setKind(kind, about) {
    return askJson('PUT', `/v1/kinds/${kind}`, about, { timeout: 40000 });
}

async function kinds() {
    return JSON.parse((await ask('GET', '/v1/kinds', { accept: [] })).body.toString()).kinds;
}

/* ---------------------------------------------------------------- what the admin page sets */

let settings = null;                 // { publicUrl, readAt }
async function readSettings(fresh = false) {
    if (!fresh && settings && Date.now() - settings.readAt < SETTINGS_SECONDS * 1000) return settings;
    let publicUrl = null;
    try {
        const [row] = await database().sequelize.query('SELECT public_url FROM file_server_settings WHERE id = 1',
            { type: database().Sequelize.QueryTypes.SELECT });
        publicUrl = (row && row.public_url) || null;
    } catch (e) { /* the migration has not run: MARP passes files on */ }
    settings = { publicUrl, readAt: Date.now() };
    return settings;
}

/** Where a browser can get a file from the file server itself, or null when MARP passes files on. */
async function directAddress(kind, path) {
    if (!isSetUp()) return null;
    const { publicUrl } = await readSettings();
    return publicUrl ? new URL(address(kind, path), publicUrl).href : null;
}

/**
 * Say where browsers can reach the file server, or null for MARP to pass files on.
 *
 * @throws {TypeError} For something that is not a web address.
 */
async function setPublicUrl(value, userId) {
    let publicUrl = null;
    if (value) {
        let url;
        try { url = new URL(value); } catch (e) { throw new TypeError('That is not a web address.'); }
        // Signing in crosses to it, so it must be private on the way.
        if (url.protocol !== 'https:') throw new TypeError('The address must start with https://');
        if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new TypeError('Give only the address and port, such as https://files.example.org:3100');
        publicUrl = url.origin;
    }
    await database().sequelize.query(
        'UPDATE file_server_settings SET public_url = :publicUrl, changed_by_user_id = :userId, changed_at = NOW() WHERE id = 1',
        { replacements: { publicUrl, userId: userId ?? null } });
    await readSettings(true);
}

/** What the admin page shows. Never fails, because a file server that is down is what it is there to show. */
async function status() {
    const to = connection();
    const { publicUrl } = await readSettings(true);
    if (!to) return { setUp: false, answering: false, publicUrl };
    const about = { setUp: true, address: to.url.origin, publicUrl };
    try {
        downUntil = 0;               // somebody is looking: ask now
        const answer = JSON.parse((await ask('GET', '/v1/status', { accept: [] })).body.toString());
        return { ...about, answering: true, version: answer.version, startedAt: answer.startedAt, storage: answer.storage, disk: answer.disk, secondCopy: answer.secondCopy };
    } catch (error) {
        return { ...about, answering: false, error: error.message };
    }
}

module.exports = {
    FileServerError, isSetUp, find, open, put, putFile, remove, removeFolder, missing,
    setKind, setLimit, limits, removals, kinds, directAddress, setPublicUrl, status,
};
