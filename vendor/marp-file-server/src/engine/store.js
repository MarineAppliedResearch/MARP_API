/**
 * Stores and fetches files in the engine, over the S3 interface.
 *
 * Nothing outside this folder knows it is S3.
 *
 * @module engine/store
 */

import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const HOST = '127.0.0.1';
const REGION = 'us-east-1';
const SHA_HEADER = 'x-amz-meta-sha256';

/** Files up to this size are held in memory and stored in one go; larger ones go in parts. */
export const PART_BYTES = 16 * 1024 * 1024;
const PARTS_AT_ONCE = 3;

/** A failure the person calling can act on, with the status to answer. */
export class StoreError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

const hmac = (key, text) => createHmac('sha256', key).update(text).digest();
const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const xmlText = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

export class Store {
  constructor({ port, accessKey, secretKey, agent = new http.Agent({ keepAlive: true, maxSockets: 256 }), prefix = 'marp-' }) {
    Object.assign(this, { port, accessKey, secretKey });
    this.agent = agent;
    this.prefix = prefix;
  }

  /** The same storage, holding the files of one more MARP apart from everybody else's. */
  forArea(area) {
    return new Store({ port: this.port, accessKey: this.accessKey, secretKey: this.secretKey, agent: this.agent, prefix: `area-${area}-` });
  }

  #bucket(kind) { return `${this.prefix}${kind}`; }

  close() { this.agent.destroy(); }

  #sign(method, path, query, headers) {
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
    const day = stamp.slice(0, 8);
    const all = { ...headers, host: `${HOST}:${this.port}`, 'x-amz-date': stamp, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' };
    const names = Object.keys(all).sort();
    const canonical = [method, path, query, names.map((n) => `${n}:${String(all[n]).trim()}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = `${day}/${REGION}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', stamp, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    const signature = createHmac('sha256', hmac(hmac(hmac(hmac(`AWS4${this.secretKey}`, day), REGION), 's3'), 'aws4_request')).update(toSign).digest('hex');
    all.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
    return all;
  }

  /** One request. Resolves with the response still to be read. Header names must be lower case. */
  #request(method, path, { query = {}, headers = {}, body } = {}) {
    const encodedPath = `/${path.split('/').map(encode).join('/')}`;
    const encodedQuery = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(String(query[k]))}`).join('&');
    const options = {
      agent: this.agent, host: HOST, port: this.port, method,
      path: encodedPath + (encodedQuery ? `?${encodedQuery}` : ''),
      headers: this.#sign(method, encodedPath, encodedQuery, { ...headers, ...(body ? { 'content-length': body.length } : {}) }),
    };
    return new Promise((done, failed) => {
      const req = http.request(options, done);
      req.once('error', (error) => failed(new StoreError(503, 'STORAGE_UNAVAILABLE', `Storage is not answering (${error.code || error.message}).`)));
      req.end(body);
    });
  }

  /** One request, with the reply read in full. Any status not in `accept` is an error. */
  async #send(method, path, options = {}, accept = [200, 204]) {
    const res = await this.#request(method, path, options);
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    if (!accept.includes(res.statusCode)) {
      const code = /<Code>(.*?)<\/Code>/.exec(text)?.[1] || res.statusCode;
      throw new StoreError(res.statusCode >= 500 ? 503 : 500, 'STORAGE_ERROR', `Storage refused the request (${code}).`);
    }
    return { status: res.statusCode, headers: res.headers, text };
  }

  /** Resolves once a file can really be stored, which is a few seconds after the port opens. */
  async waitUntilReady({ within = 90_000, signal } = {}) {
    const end = Date.now() + within;
    for (;;) {
      try {
        await this.ensureKind('system');
        await this.#send('PUT', `${this.#bucket('system')}/ready`, { body: Buffer.from('ready') });
        return;
      } catch (error) {
        if (signal?.aborted || Date.now() > end) throw error;
        await sleep(500);
      }
    }
  }

  async ensureKind(kind) {
    await this.#send('PUT', this.#bucket(kind), {}, [200, 409]);
  }

  /**
   * Stores a file. The old one, if there was one, stays until the new one is whole.
   *
   * @param {string} kind
   * @param {string} path
   * @param {AsyncIterable<Buffer>} body
   * @param {object} about
   * @param {number} about.size how many bytes are coming.
   * @param {string|null} about.sha256 what they must add up to. Required above PART_BYTES.
   * @param {string} about.type the content type.
   * @returns {Promise<{size: number, sha256: string}>}
   */
  async put(kind, path, body, { size, sha256, type }) {
    const target = `${this.#bucket(kind)}/${path}`;
    const hash = createHash('sha256');
    let seen = 0;
    const check = () => {
      const actual = hash.digest('hex');
      if (seen !== size) throw new StoreError(400, 'UPLOAD_CUT_SHORT', `Expected ${size} bytes and received ${seen}.`);
      if (sha256 && actual !== sha256) throw new StoreError(400, 'UPLOAD_DAMAGED', 'The file does not match its sha256, so it was not kept.');
      return actual;
    };

    if (size <= PART_BYTES) {
      const chunks = [];
      for await (const chunk of body) { hash.update(chunk); seen += chunk.length; chunks.push(chunk); }
      const actual = check();
      await this.#send('PUT', target, { body: Buffer.concat(chunks), headers: { 'content-type': type, [SHA_HEADER]: actual } });
      return { size, sha256: actual };
    }

    const begun = await this.#send('POST', target, { query: { uploads: '' }, headers: { 'content-type': type, [SHA_HEADER]: sha256 } });
    const uploadId = xmlText(/<UploadId>(.*?)<\/UploadId>/.exec(begun.text)[1]);
    const sending = new Set();
    try {
      const tags = [];
      let failed = null;
      let held = [];
      let heldBytes = 0;
      const sendPart = async (part) => {
        const number = tags.push(null);
        const work = this.#send('PUT', target, { query: { partNumber: number, uploadId }, body: part })
          .then((r) => { tags[number - 1] = r.headers.etag; }, (error) => { failed ??= error; })
          .finally(() => sending.delete(work));
        sending.add(work);
        if (sending.size >= PARTS_AT_ONCE) await Promise.race(sending);
        if (failed) throw failed;
      };
      for await (const chunk of body) {
        hash.update(chunk); seen += chunk.length;
        held.push(chunk); heldBytes += chunk.length;
        if (heldBytes >= PART_BYTES) { const part = Buffer.concat(held); held = []; heldBytes = 0; await sendPart(part); }
      }
      if (heldBytes) await sendPart(Buffer.concat(held));
      await Promise.all(sending);
      if (failed) throw failed;
      const actual = check();
      const list = tags.map((tag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`).join('');
      const end = await this.#send('POST', target, { query: { uploadId }, body: Buffer.from(`<CompleteMultipartUpload>${list}</CompleteMultipartUpload>`) });
      // S3 may answer 200 and then report the failure in the body.
      if (/<Error>/.test(end.text)) throw new StoreError(503, 'STORAGE_ERROR', 'Storage could not finish the file.');
      return { size, sha256: actual };
    } catch (error) {
      await Promise.allSettled(sending);
      await this.#send('DELETE', target, { query: { uploadId } }).catch(() => {});
      throw error;
    }
  }

  /** Fetches a file, or part of one. The caller must read or destroy `stream`. */
  async get(kind, path, { method = 'GET', headers = {} } = {}) {
    const res = await this.#request(method, `${this.#bucket(kind)}/${path}`, { headers });
    if (![200, 206, 304, 416].includes(res.statusCode)) {
      res.resume();
      if (res.statusCode === 404) throw new StoreError(404, 'NOT_FOUND', 'There is no such file.');
      throw new StoreError(503, 'STORAGE_ERROR', `Storage could not fetch the file (${res.statusCode}).`);
    }
    return { status: res.statusCode, headers: res.headers, sha256: res.headers[SHA_HEADER] || null, stream: res };
  }

  async remove(kind, path) {
    await this.#send('DELETE', `${this.#bucket(kind)}/${path}`, {}, [200, 204, 404]);
  }

  /**
   * Deletes up to 1000 files in one request, which is many times quicker than one by one.
   *
   * @returns {Promise<Set<string>>} the paths that could not be deleted.
   */
  async removeMany(kind, paths) {
    const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const body = Buffer.from(`<Delete><Quiet>true</Quiet>${paths.map((p) => `<Object><Key>${xml(p)}</Key></Object>`).join('')}</Delete>`);
    const { text } = await this.#send('POST', this.#bucket(kind), { query: { delete: '' }, body, headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(body).digest('base64') } });
    return new Set([...text.matchAll(/<Error>([\s\S]*?)<\/Error>/g)].map(([, item]) => xmlText(/<Key>(.*?)<\/Key>/.exec(item)?.[1] || '')));
  }

  async list(kind, { after = '', prefix = '', limit = 1000 } = {}) {
    const { text } = await this.#send('GET', this.#bucket(kind), {
      query: { 'list-type': 2, 'max-keys': limit, 'encoding-type': 'url', ...(after ? { 'start-after': after } : {}), ...(prefix ? { prefix } : {}) },
    });
    const files = [...text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, item]) => ({
      path: decodeURIComponent(xmlText(/<Key>(.*?)<\/Key>/.exec(item)[1]).replace(/\+/g, ' ')),
      size: Number(/<Size>(\d+)/.exec(item)[1]),
      modified: /<LastModified>(.*?)</.exec(item)[1],
    }));
    const more = /<IsTruncated>true</.test(text);
    return { files, next: more && files.length ? files.at(-1).path : null };
  }
}
