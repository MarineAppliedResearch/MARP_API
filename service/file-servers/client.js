/**
 * One MARP File Server, as MARP talks to it (MARP#40).
 *
 * `service/file-server.service.js` decides which of several to talk to. This only talks.
 *
 * @module service/file-servers/client
 */

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const tls = require('tls');

const TIMEOUT_MS = 10000;
const DOWN_MS = 10000;               // after no answer, it is not asked again for this long
const UPLOAD_TRIES = 5;

/** The file server cannot be reached, or could not do what it was asked. */
class FileServerError extends Error {
    constructor(message, { status = null, code = null, said = null } = {}) { super(message); this.name = 'FileServerError'; this.status = status; this.code = code; this.said = said; }
}

const failure = (error) => new FileServerError(`The file server is not answering (${error.code || error.message}).`);
const address = (kind, path) => `/v1/files/${kind}/${path.split('/').map(encodeURIComponent).join('/')}`;
const pemOf = (raw) => `-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
const bare = (pem) => String(pem).replace(/-----[^-]+-----|\s/g, '');

/** Trust the public authorities, and the one certificate this file server showed when it joined. */
function trusting(certificate) {
    if (!certificate) return {};
    return {
        ca: [...tls.rootCertificates, certificate], allowPartialTrustChain: true,
        // Known by itself, so the name or address it was made for does not matter.
        checkServerIdentity: (host, sent) => (bare(pemOf(sent.raw)) === bare(certificate) ? undefined : tls.checkServerIdentity(host, sent)),
    };
}

class Client {
    /**
     * @param {Object} about
     * @param {string} about.url - Its address and port.
     * @param {string} about.key - What it knows this MARP by.
     * @param {string|null} [about.certificate] - Its own, when no public authority vouches for it.
     * @param {() => Promise<void>} [about.whenUp] - Waited for before each request, for one MARP starts itself.
     */
    constructor({ id = 0, name = 'File server', url, key, certificate = null, allowUntrustedCert = false, whenUp = null }) {
        Object.assign(this, { id, name, url: new URL(url), key, whenUp });
        this.downUntil = 0;
        this.busy = 0;                   // files being read from it now
        this.agent = this.url.protocol === 'https:'
            ? new https.Agent({ keepAlive: true, maxSockets: 64, ...trusting(certificate), ...(allowUntrustedCert ? { rejectUnauthorized: false } : {}) })
            : new http.Agent({ keepAlive: true, maxSockets: 64 });
    }

    get isDown() { return Date.now() < this.downUntil; }

    async #refuseWhenDown() {
        await this.whenUp?.();
        if (this.isDown) throw new FileServerError('The file server is not answering.');
    }

    #failed(error) {
        this.downUntil = Date.now() + DOWN_MS;
        return failure(error);
    }

    #request(url, options, onAnswer) {
        return (url.protocol === 'https:' ? https : http).request(url, { agent: this.agent, ...options, headers: { ...options.headers, 'x-marp-files-key': this.key } }, onAnswer);
    }

    /**
     * One request, with the whole answer read. For small files: a large one should be streamed.
     *
     * @returns {Promise<{status: number, headers: Object, body: Buffer}>}
     * @throws {FileServerError} When it does not answer, or answers that something failed.
     */
    async ask(method, path, options = {}) {
        const { headers = {}, body = null, accept = [404], again = false, timeout = TIMEOUT_MS } = options;
        await this.#refuseWhenDown();
        return new Promise((resolve, reject) => {
            const fail = (error) => reject(this.#failed(error));
            const req = this.#request(new URL(path, this.url), { method, timeout, headers: { ...headers, ...(body ? { 'content-length': body.length } : {}) } }, (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('error', fail);
                res.on('end', () => {
                    const answer = { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
                    if (res.statusCode < 300 || accept.includes(res.statusCode)) return resolve(answer);
                    let said = {};
                    try { said = JSON.parse(answer.body.toString()).error || {}; } catch (e) { /* not ours */ }
                    return reject(new FileServerError(said.message || `The file server answered ${res.statusCode}.`, { status: res.statusCode, code: said.code, said }));
                });
            });
            req.on('timeout', () => req.destroy(new Error('no answer in time')));
            req.on('error', (error) => {
                // It closed an idle connection just as this went out on it. Everything asked here can be asked twice.
                if (!again && req.reusedSocket && error.code === 'ECONNRESET') return resolve(this.ask(method, path, { ...options, again: true }));
                return fail(error);
            });
            req.end(body);
        });
    }

    /** The same, with JSON sent and read. Not finding it is a failure. */
    async askJson(method, path, value, options = {}) {
        const answer = await this.ask(method, path, {
            accept: [], ...options,
            ...(value === undefined ? {} : { body: Buffer.from(JSON.stringify(value)), headers: { 'content-type': 'application/json' } }),
        });
        return answer.body.length ? JSON.parse(answer.body.toString()) : null;
    }

    /** A file, or with `bytes` false only what is known of it. Null when it is not there. */
    async find(kind, path, { bytes = true } = {}) {
        this.busy += 1;
        try {
            const answer = await this.ask(bytes ? 'GET' : 'HEAD', address(kind, path));
            if (answer.status === 404) return null;
            return { storedAt: Date.parse(answer.headers['last-modified']), bytes: bytes ? answer.body : null, size: Number(answer.headers['content-length']), sha256: answer.headers['x-marp-sha256'] || null };
        } finally { this.busy -= 1; }
    }

    /**
     * A file, or part of one, as a stream that must be read or destroyed. Null when it is not there.
     *
     * @param {Object} [options.headers] - Such as `range`.
     * @returns {Promise<{status: number, headers: Object, stream: import('stream').Readable}|null>}
     */
    async open(kind, path, { method = 'GET', headers = {} } = {}, again = false) {
        await this.#refuseWhenDown();
        return new Promise((resolve, reject) => {
            const req = this.#request(new URL(address(kind, path), this.url), { method, headers }, (res) => {
                req.setTimeout(0);           // whoever reads it may be slow; that is not the file server's doing
                if ([200, 206, 304, 416].includes(res.statusCode)) {
                    this.busy += 1;
                    res.once('close', () => { this.busy -= 1; });
                    return resolve({ status: res.statusCode, headers: res.headers, stream: res });
                }
                res.resume();
                if (res.statusCode === 404) return resolve(null);
                return reject(new FileServerError(`The file server answered ${res.statusCode}.`, { status: res.statusCode }));
            });
            req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('no answer in time')));
            req.on('error', (error) => {
                if (!again && req.reusedSocket && error.code === 'ECONNRESET') return resolve(this.open(kind, path, { method, headers }, true));
                return reject(this.#failed(error));
            });
            req.end();
        });
    }

    /** Store a file. With `sha256`, it is refused if it does not arrive as sent. */
    async put(kind, path, bytes, type, sha256 = null) {
        await this.ask('PUT', address(kind, path), {
            body: bytes, headers: { 'content-type': type, ...(sha256 ? { 'x-marp-sha256': sha256 } : {}) }, accept: [],
        });
    }

    /** Store what another file server is sending, without holding it here. */
    async putStream(kind, path, stream, { type, size, sha256 }) {
        await this.#refuseWhenDown();
        await new Promise((resolve, reject) => {
            const req = this.#request(new URL(address(kind, path), this.url), { method: 'PUT', headers: { 'content-type': type, 'content-length': size, 'x-marp-sha256': sha256 } }, (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    if (res.statusCode < 300) return resolve();
                    let said = {};
                    try { said = JSON.parse(Buffer.concat(chunks).toString()).error || {}; } catch (e) { /* not ours */ }
                    stream.destroy();
                    return reject(new FileServerError(said.message || `The file server answered ${res.statusCode}.`, { status: res.statusCode, code: said.code }));
                });
            });
            req.on('error', (error) => { stream.destroy(); reject(this.#failed(error)); });
            stream.on('error', (error) => { req.destroy(); reject(failure(error)); });
            stream.pipe(req);
        });
    }

    /** Send a file from this disk, carrying on from where it got to when the connection breaks. */
    async putFile(kind, path, file, { type = 'application/octet-stream', sha256, size }) {
        const { id } = await this.askJson('POST', '/v1/uploads', { kind, path, size, sha256, type });
        for (let tries = 0; ; tries += 1) {
            const { received, state } = await this.askJson('GET', `/v1/uploads/${id}`);
            if (state !== 'receiving' || received === size) break;
            try {
                await new Promise((resolve, reject) => {
                    const body = fs.createReadStream(file, { start: received });
                    const req = this.#request(new URL(`/v1/uploads/${id}?from=${received}`, this.url), { method: 'PUT', headers: { 'content-length': size - received } }, (res) => {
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
                this.downUntil = 0;
            }
        }
        // It checks the whole file against its sha256 before saying it has it.
        for (;;) {
            const { state, error } = await this.askJson('GET', `/v1/uploads/${id}`);
            if (state === 'stored') return;
            if (state === 'failed') throw new FileServerError(error.message, { status: 400, code: error.code });
            await new Promise((done) => setTimeout(done, 200));
        }
    }

    async remove(kind, path) { await this.ask('DELETE', address(kind, path)); }

    /** Which of many files it does not have. All of them, for a kind it has never heard of. */
    async missing(kind, paths) {
        const out = [];
        try {
            for (let i = 0; i < paths.length; i += 10000) out.push(...(await this.askJson('POST', `/v1/check/${kind}`, { paths: paths.slice(i, i + 10000) }, { timeout: 60000 })).missing);
        } catch (error) {
            if (error.code !== 'NO_SUCH_KIND') throw error;
            return [...paths];
        }
        return out;
    }

    /** Delete a folder of files, ending with `/`. */
    async removeFolder(kind, prefix) {
        let deleted = 0;
        for (;;) {
            const answer = await this.askJson('POST', `/v1/delete/${kind}`, { prefix }, { timeout: 120000 });
            deleted += answer.deleted;
            if (!answer.more) return deleted;
        }
    }

    /** Delete many files at once. */
    removeMany(kind, paths) { return this.askJson('POST', `/v1/delete/${kind}`, { paths }, { timeout: 120000 }); }

    /** The files of a kind after a path, in order. None, for a kind it has never heard of. */
    async list(kind, after = '', limit = 500) {
        try {
            return await this.askJson('GET', `/v1/files/${kind}?limit=${limit}&after=${encodeURIComponent(after)}`, undefined, { timeout: 60000 });
        } catch (error) {
            if (error.code !== 'NO_SUCH_KIND') throw error;
            return { files: [], next: null };
        }
    }

    /** Tell it what a kind of file is allowed. A lowered limit removes files at once. */
    setKind(kind, about) { return this.askJson('PUT', `/v1/kinds/${kind}`, about, { timeout: 40000 }); }
    async kinds() { return (await this.askJson('GET', '/v1/kinds')).kinds; }

    /** One limit for several kinds. It answers within 20 seconds, and carries on removing by itself. */
    setLimit(name, limit) { return this.askJson('PUT', `/v1/limits/${name}`, limit, { timeout: 40000 }); }
    async limits() { return (await this.askJson('GET', '/v1/limits')).limits; }

    /** Which files went to stay within a limit, after number `after`. */
    removals(after) { return this.askJson('GET', `/v1/removals?after=${after}&limit=10000`); }

    /** How it is. With `now`, it is asked even if it did not answer a moment ago. */
    status({ now = false } = {}) {
        if (now) this.downUntil = 0;
        return this.askJson('GET', '/v1/status');
    }

    /** The drives of its computer, or the folders in one. A network drive that is gone takes a while to say so. */
    folders(folder = null) { return this.askJson('GET', `/v1/folders${folder ? `?in=${encodeURIComponent(folder)}` : ''}`, undefined, { timeout: 35000 }); }

    /** The MARPs it works for: all of them when this MARP manages it, or only this one. */
    async marps() { return (await this.askJson('GET', '/v1/marps')).marps; }

    /** Where a browser gets a file from it. */
    directAddress(publicUrl, area, kind, path) {
        const url = new URL(address(kind, path), publicUrl);
        if (area) url.searchParams.set('marp', area);
        return url.href;
    }
}

module.exports = { Client, FileServerError };
