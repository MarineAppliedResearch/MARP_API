/**
 * Large uploads that can carry on after a broken connection, or after either side restarts.
 *
 * What has arrived is held in a plain file beside the store. Only when all of it is here and
 * matches its sha256 does it become a stored file, so nobody ever fetches half of one.
 *
 * @module uploads
 */

import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { StoreError } from './engine/store.js';
import { writeWhole } from './kinds.js';

const DAY = 24 * 60 * 60 * 1000;
const UNFINISHED_KEPT = 7 * DAY;
const FINISHED_KEPT = DAY;
const refuse = (status, code, message, more) => Object.assign(new StoreError(status, code, message), { more });

export class Uploads {
  /**
   * @param {object} options
   * @param {string} options.dir
   * @param {import('./files.js').Files} options.files
   * @param {() => Promise<number>} options.freeBytes
   * @param {number} options.minFreeBytes
   */
  constructor({ dir, files, freeBytes, minFreeBytes, retryMs = 15_000, say = console.error }) {
    Object.assign(this, { dir, files, freeBytes, minFreeBytes, retryMs, say });
    this.all = new Map();
    this.closed = false;
    mkdirSync(dir, { recursive: true });
  }

  #part(id) { return join(this.dir, `${id}.part`); }

  #save(u) {
    u.touched = Date.now();
    const { writer, storing, retry, received, ...kept } = u;
    writeWhole(join(this.dir, `${u.id}.json`), kept);
  }

  /** Picks up what an earlier run left. */
  load() {
    for (const name of readdirSync(this.dir).filter((n) => n.endsWith('.json'))) {
      let u;
      try { u = JSON.parse(readFileSync(join(this.dir, name), 'utf8')); } catch { continue; }
      const part = this.#part(u.id);
      u.received = u.state === 'stored' ? u.size : existsSync(part) ? statSync(part).size : 0;
      this.all.set(u.id, u);
      if (u.state === 'storing' || (u.state === 'receiving' && u.received === u.size)) this.#store(u);
    }
    this.tidy();
    this.timer = setInterval(() => this.tidy(), 60 * 60 * 1000);
    this.timer.unref();
  }

  /** Forgets uploads nobody came back to. */
  tidy(now = Date.now()) {
    for (const u of this.all.values()) {
      if (u.writer || u.state === 'storing') continue;
      if (now - u.touched > (u.state === 'receiving' ? UNFINISHED_KEPT : FINISHED_KEPT)) this.giveUp(u).catch((error) => this.say(`Could not tidy an upload: ${error.message}`));
    }
  }

  /** Starts an upload, or finds the same one already under way. */
  async begin({ kind, path, size, sha256, type }, owner) {
    for (const u of this.all.values()) {
      if (u.state !== 'failed' && u.state !== 'stored' && u.owner === owner && u.kind === kind && u.path === path && u.size === size && u.sha256 === sha256) return u;
    }
    await this.#room(size * 2);
    const u = { id: randomUUID(), kind, path, size, sha256, type, owner, state: 'receiving', begun: new Date().toISOString(), received: 0 };
    this.all.set(u.id, u);
    this.#save(u);
    if (!size) { await (await open(this.#part(u.id), 'w')).close(); this.#store(u); }
    return u;
  }

  /** It is held once while it arrives and again while it is stored, and others are doing the same. */
  async #room(more) {
    let promised = more;
    for (const u of this.all.values()) if (u.state === 'receiving' || u.state === 'storing') promised += (u.size - u.received) + u.size;
    if (await this.freeBytes() - promised < this.minFreeBytes) throw refuse(507, 'DISK_FULL', 'The file server is too full to take that file.');
  }

  /** @param {string|null} owner null for MARP, which may see all of them. */
  find(id, owner) {
    const u = this.all.get(id);
    if (!u || (owner !== null && u.owner !== owner)) throw refuse(404, 'NOT_FOUND', 'There is no such upload.');
    return u;
  }

  /** Takes in more of a file. Keeps whatever arrived, however it ended. */
  async receive(u, from, body) {
    // The last connection may be dead without this side knowing yet. The new one takes over.
    while (u.writer) { u.writer.body.destroy(); await u.writer.done; }
    if (u.state !== 'receiving') return;
    if (from !== u.received) throw refuse(409, 'WRONG_PLACE', `This upload carries on from ${u.received}.`, { received: u.received });
    let finished;
    u.writer = { body, done: new Promise((done) => { finished = done; }) };
    let out;
    try {
      out = await open(this.#part(u.id), 'a');
      try {
        for await (const chunk of body) {
          if (u.received + chunk.length > u.size) throw refuse(400, 'TOO_LONG', 'More arrived than the file was said to hold.');
          await out.appendFile(chunk);
          u.received += chunk.length;
        }
      } catch (error) {
        if (error instanceof StoreError || error.code === 'ENOSPC') throw error;
        throw refuse(400, 'UPLOAD_CUT_SHORT', 'The connection broke. Ask how much arrived, and carry on from there.');
      }
    } finally {
      if (out) { u.received = (await out.stat()).size; await out.close(); }
      this.#save(u);
      u.writer = null;
      finished();
    }
    if (u.received === u.size) this.#store(u);
  }

  #store(u) {
    u.state = 'storing';
    this.#save(u);
    u.storing = (async () => {
      try {
        await this.files.put(u.kind, u.path, createReadStream(this.#part(u.id), { highWaterMark: 1024 * 1024 }), { size: u.size, sha256: u.sha256, type: u.type });
        u.state = 'stored';
      } catch (error) {
        if (this.closed) return; // picked up at the next start
        if (error.status !== 400) { // the storage engine is away: nothing is wrong with the file
          this.say(`Could not store an upload yet: ${error.message}`);
          u.retry = setTimeout(() => this.#store(u), this.retryMs);
          u.retry.unref();
          return;
        }
        u.state = 'failed';
        u.error = { code: error.code, message: error.message };
      }
      this.#save(u);
      await rm(this.#part(u.id), { force: true });
    })();
    u.storing.catch((error) => this.say(`Could not finish an upload: ${error.message}`));
  }

  async giveUp(u) {
    if (u.writer) { u.writer.body.destroy(); await u.writer.done; }
    if (u.state === 'storing') throw refuse(409, 'BEING_STORED', 'All of it has arrived and it is being stored.');
    this.all.delete(u.id);
    await rm(this.#part(u.id), { force: true });
    await rm(join(this.dir, `${u.id}.json`), { force: true });
  }

  describe({ id, kind, path, size, sha256, received, state, error }) {
    return { id, kind, path, size, sha256, received, state, ...(error ? { error } : {}) };
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const u of this.all.values()) { clearTimeout(u.retry); if (u.writer) { u.writer.body.destroy(); await u.writer.done; } }
  }

  /** Waits for anything being stored to end. */
  async settled() { await Promise.allSettled([...this.all.values()].map((u) => u.storing)); }
}
