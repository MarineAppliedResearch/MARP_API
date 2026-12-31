/**
 * One MARP's files, copied to one backup location.
 *
 * The copies are ordinary files in ordinary folders, readable without this server. A list
 * beside them says which file is which. Everything happens behind the scenes, so a slow or
 * missing drive never holds up MARP.
 *
 * A copy goes only when MARP deletes or replaces the file, and then it is set aside for 30
 * days first. Files merely missing from the server are never taken as deleted: that is the
 * very day the copies are for. Files removed to stay within a limit can be made again, so
 * their copies go with them.
 *
 * @module copies
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { access, appendFile, mkdir, open, readdir, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StoreError } from './engine/store.js';

export const MARKER = 'marp-backup.json';
export const LIST = 'marp-backup.jsonl';
const AT_ONCE = 4;
const DAY = 24 * 60 * 60 * 1000;
const SPARE_BYTES = 1024 ** 3;
/** How often a file that would not copy is tried again, counted in looks at the drive. */
const TRY_FAILED_EVERY = 60;

const keyOf = (kind, path) => `${kind}/${path}`; // a kind has no slash in it
const partsOf = (key) => [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)];
const short = (text) => createHash('sha256').update(text).digest('hex').slice(0, 10);
const there = (path) => access(path).then(() => true, () => false);
const full = (message) => Object.assign(new Error(message), { code: 'ENOSPC' });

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
  let lines = 0;
  for (const line of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    lines += 1;
    const key = keyOf(entry.kind, entry.path);
    if (entry.gone) copies.delete(key);
    else if (entry.aside) { deleted.push(entry); if (!entry.replaced) copies.delete(key); } else copies.set(key, entry);
  }
  return { copies, deleted, lines };
}

/** Who a folder of copies belongs to, or null when there is none there. */
export async function markerOf(dir) {
  try { return JSON.parse(await readFile(join(dir, MARKER), 'utf8')); } catch { return null; }
}

/** Makes a folder of copies, or gives one that is there to another owner. */
export async function claim(dir, owner) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, MARKER), JSON.stringify({ ...owner, about: 'A backup made by a MARP File Server. Do not change anything in this folder.' }, null, 2));
}

export class Copies {
  /**
   * @param {object} options
   * @param {() => string} options.dir the folder of copies. A drive may come back under another letter.
   * @param {{server: string, area: string}} options.owner
   * @param {string[]} options.wanted the kinds to copy.
   * @param {string} options.toDeletePath where deletions are remembered until they are done.
   * @param {() => Promise<boolean>} [options.find] looks for the folder on the other drives.
   * @param {() => import('./files.js').Files} options.files where restored files go.
   * @param {number} [options.saveMs] how long lines for the list are gathered before they are written.
   */
  constructor({ dir, owner, wanted, toDeletePath, find = async () => false, store, kinds, usage, files, retryMs = 60_000, saveMs = 1000, spareBytes = SPARE_BYTES, keepDeletedDays = 30, say = console.error }) {
    Object.assign(this, { place: dir, owner, wanted: new Set(wanted), toDeletePath, find, store, kinds, usage, files, retryMs, saveMs, spareBytes, keepDeletedDays, say });
    this.state = 'starting';
    this.reason = null;
    this.list = new Map();
    this.bytes = 0;
    this.names = new Set();
    this.queue = new Set();
    this.busy = new Map();
    this.missing = new Set();
    this.damaged = new Map();           // key -> the sha256 it should have
    this.failed = new Map();            // key -> why it would not copy
    this.restoring = null;
    this.lastCopiedAt = null;
    this.lines = [];
    this.toDelete = new Map();          // key -> 'aside' or 'drop'
    if (existsSync(toDeletePath)) for (const line of readFileSync(toDeletePath, 'utf8').split('\n')) try { const [key, how] = JSON.parse(line); this.toDelete.set(key, how); } catch { /* a line cut short by a crash */ }
    this.ready = new Set(this.toDelete.keys()); // those that have gone from the server
    this.writing = Promise.resolve();
    this.remembering = Promise.resolve();
    this.looks = 0;
  }

  get dir() { return this.place(); }
  get #open() { return this.state === 'running' || this.state === 'full'; }

  /** Begins, and keeps trying while the drive is away. */
  start() {
    this.looking = this.#begin().catch((error) => this.#unavailable(error)).finally(() => this.#lookAgain());
  }

  #lookAgain() {
    clearTimeout(this.timer);
    if (this.state === 'stopped') return;
    this.timer = setTimeout(() => {
      this.looking = this.#look().catch((error) => this.#unavailable(error)).finally(() => this.#lookAgain());
    }, this.retryMs);
    this.timer.unref();
  }

  /** Whether the drive is still there, and has room again. */
  async #look() {
    if (!this.#open) return this.#begin();
    await this.#mustBeOurs();
    this.looks += 1;
    if (this.state === 'full' && await this.#free() - this.needs >= this.spareBytes) { this.state = 'running'; this.reason = null; }
    if (this.looks % TRY_FAILED_EVERY === 0) { for (const key of this.failed.keys()) this.queue.add(key); this.failed.clear(); }
    if (Date.now() - this.tidied > DAY) await this.#forgetOldDeletions();
    this.#pump();
    return undefined;
  }

  #unavailable(error) {
    if (this.state === 'stopped') return;
    if (this.reason !== error.message) this.say(`Not backing up: ${error.message}`);
    this.state = 'unavailable';
    this.reason = error.message;
  }

  #full(size) {
    if (this.state !== 'running') return;
    this.needs = size;
    this.state = 'full';
    this.reason = `the drive with ${this.dir} is full`;
    this.say(`Not backing up: ${this.reason}`);
  }

  async #free() { const { bavail, bsize } = await statfs(this.dir); return bavail * bsize; }

  /** Never made here: when a drive is unplugged, its folder must not appear on this one. */
  async #mustBeOurs() {
    const marker = await markerOf(this.dir);
    if (!marker) throw new Error(`${this.dir} is not there`);
    if (marker.server !== this.owner.server || marker.area !== this.owner.area) throw new Error(`${this.dir} is used by another file server now`);
  }

  async #begin() {
    if (!await markerOf(this.dir)) await this.find();
    await this.#mustBeOurs();
    await this.#save();                                    // what was not written when it went away
    const path = join(this.dir, LIST);
    const { copies, deleted, lines } = readList(await there(path) ? await readFile(path, 'utf8') : '');
    if (lines > 1000 + 2 * (copies.size + deleted.length)) {
      const kept = deleted.filter((d) => Date.now() - Date.parse(d.at) < (this.keepDeletedDays + 2) * DAY);
      // A replaced one must come before the copy that took its place.
      await writeFile(`${path}.new`, [...kept, ...copies.values()].map((e) => `${JSON.stringify(e)}\n`).join(''));
      await rename(`${path}.new`, path);
    }
    this.list = copies;
    this.bytes = 0;
    for (const { size } of copies.values()) this.bytes += size;
    this.names = new Set([...copies.values()].map((c) => c.file.toLowerCase()));
    await rm(join(this.dir, 'copying'), { recursive: true, force: true });
    await mkdir(join(this.dir, 'copying'), { recursive: true });
    await this.#forgetOldDeletions();
    if (this.state === 'stopped') return;
    this.state = 'running';
    this.reason = null;
    this.failed.clear();
    this.#sweep();
    await this.catchUp();
  }

  /** The kinds to copy from now on. Copies already made of the others stay, but are not kept up. */
  want(kinds) {
    this.wanted = new Set(kinds);
    for (const key of this.queue) if (!this.wanted.has(partsOf(key)[0])) this.queue.delete(key);
    for (const key of this.failed.keys()) if (!this.wanted.has(partsOf(key)[0])) this.failed.delete(key);
    return this.catchUp();
  }

  /** Finds files with no copy, or an old one, and copies with no file. */
  async catchUp() {
    if (!this.#open) return;
    for (const name of this.wanted) {
      if (!this.kinds.get(name)) continue;
      for (let after = ''; after !== null;) {
        const page = await this.store.list(name, { after });
        for (const { path, size, modified } of page.files) {
          const copy = this.list.get(keyOf(name, path));
          if (!copy || copy.size !== size || copy.stored !== Math.floor(Date.parse(modified) / 1000)) this.queue.add(keyOf(name, path));
        }
        after = page.next;
      }
      this.#pump();
    }
    this.missing.clear();
    for (const [key, { file }] of this.list) {
      if (this.usage.has(...partsOf(key)) !== null || this.toDelete.has(key)) continue;
      // Set aside just before a crash, and so not written down: there is nothing to put back.
      if (await there(join(this.dir, file))) this.missing.add(key); else this.#drop(key);
    }
  }

  /** A file was stored or replaced. */
  stored(kind, path) {
    const key = keyOf(kind, path);
    this.missing.delete(key);
    this.damaged.delete(key);
    this.failed.delete(key);
    this.toDelete.delete(key);
    if (!this.wanted.has(kind)) return;
    this.queue.add(key); // when the drive is away, catchUp finds it instead
    this.#pump();
  }

  /**
   * MARP is about to delete files, or they went to stay within a limit. Written down first, so a
   * crash loses nothing. `deleted` then does it on the drive, when it can be.
   *
   * @param {'aside'|'drop'} [how]
   */
  async deleting(kind, paths, how = 'aside') {
    const keys = [];
    for (const path of paths) {
      const key = keyOf(kind, path);
      this.queue.delete(key);
      this.missing.delete(key);
      this.damaged.delete(key);
      this.failed.delete(key);
      if (this.busy.has(key)) this.busy.get(key).dropped = true;
      else if (this.#open && !this.list.has(key)) continue;
      this.toDelete.set(key, how);
      keys.push(key);
    }
    if (!keys.length) return;
    this.remembering = this.remembering.catch(() => {}).then(() => appendFile(this.toDeletePath, keys.map((key) => `${JSON.stringify([key, how])}\n`).join('')));
    await this.remembering;
  }

  /** They have gone from the server. */
  deleted(kind, paths) {
    for (const path of paths) if (this.toDelete.has(keyOf(kind, path))) this.ready.add(keyOf(kind, path));
    this.#sweep();
  }

  /** Does what was deleted, one at a time. */
  #sweep() {
    if (this.sweeping || !this.#open) return;
    this.sweeping = (async () => {
      while (this.ready.size && this.#open) {
        const [key] = this.ready;
        const how = this.toDelete.get(key);
        await this.busy.get(key)?.work;
        // It has been stored again since, perhaps before a restart.
        if (this.toDelete.has(key) && this.usage.has(...partsOf(key)) === null) {
          if (how === 'drop') { const copy = this.list.get(key); if (copy) { await rm(join(this.dir, copy.file), { force: true }); this.#drop(key); } } else await this.#setAside(key);
        }
        this.toDelete.delete(key);
        this.ready.delete(key);
      }
      if (this.toDelete.size) return;
      await this.#save();
      this.remembering = this.remembering.catch(() => {}).then(() => (this.toDelete.size ? null : rm(this.toDeletePath, { force: true })));
      await this.remembering;
    })().catch((error) => this.#unavailable(error)).finally(() => { this.sweeping = null; });
  }

  #write(entry) {
    this.lines.push(`${JSON.stringify(entry)}\n`);
    this.saving ??= setTimeout(() => this.#save().catch((error) => this.#unavailable(error)), this.saveMs);
  }

  /** Nothing more to copy for now, so the list need not wait: a copy that is not in it cannot be restored. */
  #saveSoon() {
    if (!this.saving) return;
    clearTimeout(this.saving);
    this.saving = setTimeout(() => this.#save().catch((error) => this.#unavailable(error)), Math.min(this.saveMs, 1000));
  }

  /** Adds the lines that are waiting to the list. If it cannot, they wait for the next time. */
  #save() {
    clearTimeout(this.saving);
    this.saving = null;
    this.writing = this.writing.catch(() => {}).then(async () => {
      if (!this.lines.length) return;
      const lines = this.lines;
      this.lines = [];
      this.adding = true;
      try { await appendFile(join(this.dir, LIST), lines.join('')); } catch (error) { this.lines = [...lines, ...this.lines]; throw error; } finally { this.adding = false; }
    });
    return this.writing;
  }

  #forget(key) {
    const copy = this.list.get(key);
    if (!copy) return;
    this.list.delete(key);
    this.names.delete(copy.file.toLowerCase());
    this.bytes -= copy.size;
  }

  #drop(key) {
    const [kind, path] = partsOf(key);
    this.#forget(key);
    this.#write({ kind, path, gone: true });
  }

  /** Moves a copy to the folder of deleted ones, where it stays for a while. */
  async #setAside(key, { replaced = false } = {}) {
    const copy = this.list.get(key);
    if (!copy) return;
    const day = `deleted/${new Date().toISOString().slice(0, 10)}`;
    let aside = `${day}/${copy.file}`;
    if (await there(join(this.dir, copy.file))) {
      if (await there(join(this.dir, aside))) aside = `${day}/~${randomUUID().slice(0, 8)}/${copy.file}`;
      await mkdir(dirname(join(this.dir, aside)), { recursive: true });
      await rename(join(this.dir, copy.file), join(this.dir, aside));
      this.#write({ ...copy, aside, replaced, at: new Date().toISOString() });
    } else if (!replaced) this.#write({ kind: copy.kind, path: copy.path, gone: true });
    if (!replaced) this.#forget(key);
  }

  async #forgetOldDeletions() {
    this.tidied = Date.now();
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
      job.work = this.#copy(key, job).catch((error) => this.#couldNot(key, job, error)).finally(() => { this.busy.delete(key); this.#pump(); if (!this.busy.size) this.#saveSoon(); });
    }
  }

  async #couldNot(key, job, error) {
    if (!this.#open || job.dropped) return;
    // The storage engine is restarting.
    if (error instanceof StoreError) { this.queue.add(key); await new Promise((done) => { setTimeout(done, 2000).unref(); }); return; }
    if (error.code === 'ENOSPC') { this.queue.add(key); this.#full(job.size || 0); return; }
    try { await this.#mustBeOurs(); } catch (gone) { this.queue.add(key); this.#unavailable(gone); return; }
    // The drive is well, so it is this file: too large for how the drive is formatted, perhaps.
    this.failed.set(key, error.message);
    this.say(`${key} could not be backed up: ${error.message}`);
  }

  async #copy(key, job) {
    const [kind, path] = partsOf(key);
    let file;
    try { file = await this.store.get(kind, path); } catch (error) { if (error.status === 404) return; throw error; }
    job.stream = file.stream;
    const size = Number(file.headers['content-length']);
    job.size = size;
    const had = this.list.get(key);
    const about = { kind, path, size, sha256: file.sha256, type: file.headers['content-type'], stored: Math.floor(Date.parse(file.headers['last-modified']) / 1000), ...(this.kinds.get(kind)?.keep === false ? { keep: false } : {}) };
    if (had && had.sha256 === file.sha256 && had.size === size && await there(join(this.dir, had.file))) {
      file.stream.destroy();
      this.#remember(key, { ...had, ...about });
      return;
    }
    const part = join(this.dir, 'copying', randomUUID());
    try {
      if (await this.#free() - size < this.spareBytes) throw full('full');
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(file.stream, async function* check(source) { for await (const chunk of source) { hash.update(chunk); bytes += chunk.length; yield chunk; } }, createWriteStream(part));
      if (bytes !== size) throw new StoreError(503, 'STORAGE_ERROR', 'A file ended early.');
      const sha256 = hash.digest('hex');
      if (file.sha256 && sha256 !== file.sha256) {
        // The good copy, if there is one, must not be replaced by this.
        this.damaged.set(key, file.sha256);
        this.say(`${key} no longer matches its sha256 on this server.`);
        return;
      }
      const handle = await open(part, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      if (job.dropped) return;
      if (had) await this.#setAside(key, { replaced: true });
      const name = await this.#place(part, kind, path, had);
      this.#remember(key, { ...about, sha256, file: name });
    } finally {
      file.stream.destroy();
      await rm(part, { force: true }).catch(() => {});
    }
  }

  /** Moves a finished copy to its name, or to a plain one where two paths cannot sit side by side. */
  async #place(part, kind, path, had) {
    const plain = `${kind}/${copyName(path)}`;
    const other = `${kind}/~other/${createHash('sha256').update(path).digest('hex')}`;
    const wanted = had?.file ?? (this.names.has(plain.toLowerCase()) ? other : plain);
    // Taken before anything is waited for: `Dive.out` and `dive.out` may well be copied together.
    this.names.add(wanted.toLowerCase());
    for (const name of [wanted, other]) {
      try {
        await mkdir(dirname(join(this.dir, name)), { recursive: true });
        // Nothing in the list has this name, so one that is there was not finished before a crash.
        await rename(part, join(this.dir, name));
        return name;
      } catch (error) { if (name === wanted && !had) this.names.delete(name.toLowerCase()); if (name === other || !['EEXIST', 'ENOTDIR', 'EISDIR', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; }
    }
    throw new Error(`could not place a copy of ${kind}/${path}`);
  }

  #remember(key, copy) {
    const entry = { ...copy, copiedAt: new Date().toISOString() };
    this.bytes += entry.size - (this.list.get(key)?.size || 0);
    this.list.set(key, entry);
    this.names.add(entry.file.toLowerCase());
    this.lastCopiedAt = entry.copiedAt;
    this.#write(entry);
  }

  /**
   * Puts back files the server has lost, and those it holds that are damaged. A good file is never
   * replaced. Carries on by itself: `status` says how it is getting on.
   */
  async restore() {
    if (!this.#open) throw new StoreError(409, 'NOT_CONNECTED', `Nothing can be restored: ${this.reason || 'it is still starting'}.`);
    if (this.restoring?.going) return;
    await this.catchUp();
    const keys = [...this.missing, ...[...this.damaged].filter(([key, sha256]) => this.list.get(key)?.sha256 === sha256).map(([key]) => key)];
    const now = this.restoring = { going: true, of: keys.length, done: 0, failed: 0, reason: null };
    const lanes = Array.from({ length: AT_ONCE }, async () => {
      while (keys.length && this.#open) {
        const key = keys.shift();
        try { await this.#putBack(key); now.done += 1; } catch (error) { now.failed += 1; now.reason = `${key}: ${error.message}`; this.say(`Could not restore ${now.reason}`); }
      }
    });
    this.puttingBack = Promise.all(lanes).then(() => { now.failed += keys.length; now.going = false; });
  }

  async #putBack(key) {
    const copy = this.list.get(key);
    if (!copy || (this.usage.has(copy.kind, copy.path) !== null && !this.damaged.has(key))) return;
    if (!this.kinds.get(copy.kind)) {
      // On a rebuilt server MARP may not have been back yet to set the kinds up.
      await this.store.ensureKind(copy.kind);
      this.kinds.set(copy.kind, this.kinds.settle(copy.kind, { workersMayWrite: false, keep: copy.keep !== false, maxBytes: null }, 0));
    }
    // It is refused on arrival if it does not match, so a damaged copy never gets in.
    await this.files().put(copy.kind, copy.path, createReadStream(join(this.dir, copy.file)), { size: copy.size, sha256: copy.sha256, type: copy.type || 'application/octet-stream' });
  }

  status() {
    const { done, of, failed, going, reason } = this.restoring || {};
    return {
      state: this.state === 'stopped' ? 'unavailable' : this.state, reason: this.reason, kinds: [...this.wanted], files: this.list.size, bytes: this.bytes,
      // Not done until the list says so: a copy that is not in it cannot be restored.
      waiting: this.queue.size + this.busy.size || (this.lines.length || this.adding ? 1 : 0), missing: this.missing.size, damaged: [...this.damaged.keys()].slice(0, 100),
      failed: { files: this.failed.size, reason: this.failed.size ? [...this.failed].at(-1).join(': ') : null },
      restoring: this.restoring ? { going, of, done, failed, reason } : null, lastBackedUpAt: this.lastCopiedAt, deletedKeptDays: this.keepDeletedDays,
    };
  }

  async stop() {
    const was = this.#open;
    this.state = 'stopped';
    clearTimeout(this.timer);
    await this.looking?.catch(() => {});
    clearTimeout(this.timer);
    await Promise.allSettled([...this.busy.values()].map((job) => { job.stream?.destroy(); return job.work; }));
    await Promise.allSettled([this.sweeping, this.puttingBack, this.remembering]);
    if (was) await this.#save().catch(() => {});
    clearTimeout(this.saving);
  }
}
