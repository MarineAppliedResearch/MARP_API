/**
 * A second copy of the files that are kept for good, in a folder on another disk.
 *
 * The copies are ordinary files in ordinary folders, readable without this server. A list
 * beside them says which file is which. Copying happens behind the scenes, so a slow or
 * missing disk never holds up MARP.
 *
 * A copy goes only when MARP deletes or replaces the file, and then it is set aside for 30
 * days first. Files merely missing from the server are never taken as deleted: that is the
 * very day the copies are for.
 *
 * @module copies
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { access, appendFile, mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StoreError } from './engine/store.js';
import { writeWhole } from './kinds.js';

export const MARKER = 'marp-file-server-copy.json';
export const LIST = 'marp-file-server-copy.jsonl';
const AT_ONCE = 2;
const DAY = 24 * 60 * 60 * 1000;
const SPARE_BYTES = 1024 ** 3;

const keyOf = (kind, path) => `${kind}/${path}`; // a kind has no slash in it
const short = (text) => createHash('sha256').update(text).digest('hex').slice(0, 10);
const there = (path) => access(path).then(() => true, () => false);

/** A path as a file name that is safe on Windows and Linux. */
export function copyName(path) {
  return path.split('/').map((part) => {
    let safe = part.replace(/[%<>:"|?*\\\u0000-\u001f]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).replace(/[. ]$/, (c) => (c === '.' ? '%2e' : '%20'));
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe)) safe = `%${safe.charCodeAt(0).toString(16)}${safe.slice(1)}`;
    return Buffer.byteLength(safe) > 200 ? `${safe.slice(0, 60)}~${short(part)}` : safe;
  }).join('/');
}

/** Reads the list of copies. The last line about a file is the one that counts. */
export function readList(text) {
  const copies = new Map();
  const deleted = [];
  for (const line of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const key = keyOf(entry.kind, entry.path);
    if (entry.aside) { deleted.push(entry); if (!entry.replaced) copies.delete(key); } else copies.set(key, entry);
  }
  return { copies, deleted };
}

export class Copies {
  /**
   * @param {object} options
   * @param {string|null} options.dir the folder. Null turns this off.
   * @param {string|null} options.root the folder that must exist already, when `dir` is inside it.
   * @param {string} options.serverId so that two servers never share a folder.
   */
  constructor({ dir, root = dir, dataDir, configDir, serverId, store, kinds, retryMs = 60_000, keepDeletedDays = 30, say = console.error }) {
    Object.assign(this, { dir, root, dataDir, serverId, store, kinds, retryMs, keepDeletedDays, say });
    this.state = dir ? 'starting' : 'off';
    this.reason = null;
    this.sameDisk = null;
    this.list = new Map();
    this.names = new Set();
    this.queue = new Set();
    this.busy = new Map();
    this.missing = new Set();
    this.damaged = new Set();
    this.lastCopiedAt = null;
    this.toDeletePath = join(configDir, 'copies-to-delete.json');
    this.toDelete = new Set(existsSync(this.toDeletePath) ? JSON.parse(readFileSync(this.toDeletePath, 'utf8')) : []);
    this.writing = Promise.resolve();
  }

  /** Begins, and keeps trying while the disk is away. */
  start() {
    if (this.state === 'off') return;
    this.opening = this.#open().catch((error) => this.#unavailable(error));
  }

  #unavailable(error) {
    if (this.state === 'stopped') return;
    if (this.reason !== error.message) this.say(`Second copies are not being made: ${error.message}`);
    this.state = 'unavailable';
    this.reason = error.message;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.start(), this.retryMs);
    this.retry.unref();
  }

  async #open() {
    // Never made here: when a disk is unplugged, its folder must not reappear on this one.
    if (!await there(this.root)) throw new Error(`there is no folder at ${this.root}`);
    await mkdir(this.dir, { recursive: true });
    const marker = join(this.dir, MARKER);
    if (await there(marker)) {
      const { server } = JSON.parse(await readFile(marker, 'utf8'));
      if (server !== this.serverId) throw new Error(`${this.dir} holds the copies of another file server`);
    } else await writeFile(marker, JSON.stringify({ server: this.serverId, about: 'Second copies of files from a MARP File Server. Do not change anything in this folder.' }, null, 2));
    this.sameDisk = (await stat(this.dir)).dev === (await stat(this.dataDir)).dev;
    const path = join(this.dir, LIST);
    const { copies } = readList(await there(path) ? await readFile(path, 'utf8') : '');
    this.list = copies;
    this.names = new Set([...copies.values()].map((c) => c.file.toLowerCase()));
    await rm(join(this.dir, 'copying'), { recursive: true, force: true });
    await mkdir(join(this.dir, 'copying'), { recursive: true });
    if (this.state === 'stopped') return;
    this.state = 'running';
    this.reason = null;
    for (const key of [...this.toDelete]) { await this.#setAside(key); this.toDelete.delete(key); }
    this.#saveToDelete();
    await this.#forgetOldDeletions();
    clearInterval(this.daily);
    this.daily = setInterval(() => this.#forgetOldDeletions().catch((error) => this.say(`Could not clear old deleted copies: ${error.message}`)), DAY);
    this.daily.unref();
    await this.catchUp();
  }

  /** Finds files with no copy, or an old one, and copies with no file. */
  async catchUp(only = null) {
    if (this.state !== 'running') return;
    const seen = new Set();
    const kinds = this.kinds.list().filter((k) => !only || k.name === only);
    for (const { name, secondCopy } of kinds) {
      for (let after = ''; after !== null;) {
        const page = await this.store.list(name, { after });
        for (const { path, size, modified } of page.files) {
          const key = keyOf(name, path);
          seen.add(key);
          const copy = this.list.get(key);
          if (secondCopy && (!copy || copy.size !== size || copy.stored !== Math.floor(Date.parse(modified) / 1000))) this.queue.add(key);
        }
        after = page.next;
      }
    }
    for (const [key, { kind }] of this.list) if (!seen.has(key) && (!only || kind === only) && !this.queue.has(key) && !this.busy.has(key)) this.missing.add(key);
    this.#pump();
  }

  /** A file was stored or replaced. */
  stored(kind, path) {
    if (this.state === 'off') return;
    const key = keyOf(kind, path);
    this.missing.delete(key);
    this.damaged.delete(key);
    if (!this.kinds.get(kind)?.secondCopy) return;
    this.queue.add(key); // when the disk is away, catchUp finds it instead
    this.#pump();
  }

  /** MARP is deleting a file. */
  async deleting(kind, path) {
    if (this.state === 'off') return;
    const key = keyOf(kind, path);
    this.queue.delete(key);
    this.missing.delete(key);
    this.damaged.delete(key);
    if (this.busy.has(key)) this.busy.get(key).dropped = true;
    if (this.state === 'running') {
      try { await this.#setAside(key); return; } catch (error) { this.#unavailable(error); }
    }
    this.toDelete.add(key);
    this.#saveToDelete();
  }

  #saveToDelete() { if (this.toDelete.size || existsSync(this.toDeletePath)) writeWhole(this.toDeletePath, [...this.toDelete]); }

  #write(entry) {
    this.writing = this.writing.catch(() => {}).then(() => appendFile(join(this.dir, LIST), `${JSON.stringify(entry)}\n`));
    return this.writing;
  }

  /** Moves a copy to the folder of deleted ones, where it stays for a while. */
  async #setAside(key, { replaced = false } = {}) {
    const copy = this.list.get(key);
    if (!copy) return;
    const aside = `deleted/${new Date().toISOString().slice(0, 10)}/${randomUUID().slice(0, 8)}/${copy.file}`;
    if (await there(join(this.dir, copy.file))) {
      await mkdir(dirname(join(this.dir, aside)), { recursive: true });
      await rename(join(this.dir, copy.file), join(this.dir, aside));
      await this.#write({ ...copy, aside, replaced, at: new Date().toISOString() });
    }
    if (!replaced) { this.list.delete(key); this.names.delete(copy.file.toLowerCase()); }
  }

  async #forgetOldDeletions() {
    const root = join(this.dir, 'deleted');
    if (!await there(root)) return;
    for (const day of await readdir(root)) {
      if (/^\d{4}-\d\d-\d\d$/.test(day) && Date.now() - Date.parse(day) > (this.keepDeletedDays + 1) * DAY) await rm(join(root, day), { recursive: true, force: true });
    }
  }

  #pump() {
    if (this.state !== 'running') return;
    for (const key of this.queue) {
      if (this.busy.size >= AT_ONCE) return;
      if (this.busy.has(key)) continue;
      this.queue.delete(key);
      const job = { dropped: false };
      this.busy.set(key, job);
      job.work = this.#copy(key, job).catch((error) => {
        if (this.state !== 'running') return;
        this.queue.add(key);
        if (error instanceof StoreError) return new Promise((done) => { setTimeout(done, 2000).unref(); }); // the engine is restarting
        this.#unavailable(error);
      }).finally(() => { this.busy.delete(key); this.#pump(); });
    }
  }

  async #copy(key, job) {
    const [kind, path] = [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)];
    let file;
    try { file = await this.store.get(kind, path); } catch (error) { if (error.status === 404) return; throw error; }
    job.stream = file.stream;
    const size = Number(file.headers['content-length']);
    const had = this.list.get(key);
    const about = { kind, path, size, sha256: file.sha256, type: file.headers['content-type'], stored: Math.floor(Date.parse(file.headers['last-modified']) / 1000) };
    if (had && had.sha256 === file.sha256 && had.size === size && await there(join(this.dir, had.file))) {
      file.stream.destroy();
      return this.#remember(key, { ...had, ...about });
    }
    const part = join(this.dir, 'copying', randomUUID());
    try {
      const { bavail, bsize } = await statfs(this.dir);
      if (bavail * bsize - size < SPARE_BYTES) throw new Error(`the disk with ${this.dir} is full`);
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(file.stream, async function* check(source) { for await (const chunk of source) { hash.update(chunk); bytes += chunk.length; yield chunk; } }, createWriteStream(part));
      if (bytes !== size) throw new StoreError(503, 'STORAGE_ERROR', 'A file ended early.');
      const sha256 = hash.digest('hex');
      if (file.sha256 && sha256 !== file.sha256) {
        // The good copy, if there is one, must not be replaced by this.
        this.damaged.add(key);
        this.say(`${key} no longer matches its sha256 on this server.`);
        return;
      }
      const handle = await open(part, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      if (job.dropped) return;
      if (had) await this.#setAside(key, { replaced: true });
      const name = await this.#place(part, kind, path, had);
      await this.#remember(key, { ...about, sha256, file: name });
      if (job.dropped) await this.#setAside(key);
    } finally {
      file.stream.destroy();
      await rm(part, { force: true });
    }
  }

  /** Moves a finished copy to its name, or to a plain one where two paths cannot sit side by side. */
  async #place(part, kind, path, had) {
    const plain = `${kind}/${copyName(path)}`;
    const other = `${kind}/~other/${createHash('sha256').update(path).digest('hex')}`;
    const wanted = had?.file ?? (this.names.has(plain.toLowerCase()) ? other : plain);
    for (const name of [wanted, other]) {
      try {
        await mkdir(dirname(join(this.dir, name)), { recursive: true });
        if (name !== had?.file && await there(join(this.dir, name)) && name !== other) continue;
        await rename(part, join(this.dir, name));
        return name;
      } catch (error) { if (name === other || !['EEXIST', 'ENOTDIR', 'EISDIR', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; }
    }
    throw new Error(`could not place a copy of ${kind}/${path}`);
  }

  async #remember(key, copy) {
    const entry = { ...copy, copiedAt: new Date().toISOString() };
    await this.#write(entry);
    this.list.set(key, entry);
    this.names.add(entry.file.toLowerCase());
    this.lastCopiedAt = entry.copiedAt;
  }

  async status() {
    if (this.state === 'off') return { state: 'off' };
    let bytes = 0;
    for (const { size } of this.list.values()) bytes += size;
    const free = this.state === 'running' ? await statfs(this.dir).then((s) => s.bavail * s.bsize, () => null) : null;
    return {
      state: this.state, reason: this.reason, folder: this.dir, sameDisk: this.sameDisk, files: this.list.size, bytes, freeBytes: free,
      waiting: this.queue.size + this.busy.size, missing: this.missing.size, damaged: [...this.damaged].slice(0, 100), lastCopiedAt: this.lastCopiedAt, deletedKeptDays: this.keepDeletedDays,
    };
  }

  async stop() {
    if (this.state === 'off') return;
    this.state = 'stopped';
    clearTimeout(this.retry);
    await this.opening?.catch(() => {});
    clearInterval(this.daily);
    await Promise.allSettled([...this.busy.values()].map((job) => { job.stream?.destroy(); return job.work; }));
    await this.writing.catch(() => {});
  }
}
