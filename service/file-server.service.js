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

const http = require('http');
const https = require('https');
const db = require('../model');

const TIMEOUT_MS = 10000;
const DOWN_MS = 10000;               // after no answer, it is not asked again for this long
const SETTINGS_SECONDS = 60;

/** The file server cannot be reached, or could not do what it was asked. */
class FileServerError extends Error {
    constructor(message, { status = null, code = null } = {}) { super(message); this.status = status; this.code = code; }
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
    const { headers = {}, body = null, accept = [404], again = false } = options;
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
            method, agent: agentFor(url), timeout: TIMEOUT_MS,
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

const address = (kind, path) => `/v1/files/${kind}/${path.split('/').map(encodeURIComponent).join('/')}`;

/** A file, or with `bytes` false only when it was stored. Null when it is not there. */
async function find(kind, path, { bytes = true } = {}) {
    const answer = await ask(bytes ? 'GET' : 'HEAD', address(kind, path));
    if (answer.status === 404) return null;
    return { storedAt: Date.parse(answer.headers['last-modified']), bytes: bytes ? answer.body : null };
}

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
async function setKind(kind, { workersMayWrite, maxBytes }) {
    const answer = await ask('PUT', `/v1/kinds/${kind}`, {
        body: Buffer.from(JSON.stringify({ workersMayWrite, maxBytes })), headers: { 'content-type': 'application/json' }, accept: [],
    });
    return JSON.parse(answer.body.toString());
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
        const [row] = await db.sequelize.query('SELECT public_url FROM file_server_settings WHERE id = 1',
            { type: db.Sequelize.QueryTypes.SELECT });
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
    await db.sequelize.query(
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
        return { ...about, answering: true, version: answer.version, startedAt: answer.startedAt, storage: answer.storage, disk: answer.disk };
    } catch (error) {
        return { ...about, answering: false, error: error.message };
    }
}

module.exports = { FileServerError, isSetUp, find, put, setKind, kinds, directAddress, setPublicUrl, status };
