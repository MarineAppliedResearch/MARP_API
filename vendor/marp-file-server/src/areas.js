/**
 * The MARPs this file server works for, each with an area of its own.
 *
 * An area is everything that belongs to one MARP: its key, its kinds and limits, its files, its
 * unfinished uploads and its backups. Nothing is shared between two of them but the disk,
 * so neither can see, change or count what the other keeps.
 *
 * The first may be named in `.env`, as it always could. Others are added while it runs. **The
 * first one manages the server:** it may add other MARPs and say which are phoned.
 *
 * @module areas
 */

import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { api, refuse } from './api.js';
import { askMarp, createAuth } from './auth.js';
import { Backups, Locations } from './backups.js';
import { Files } from './files.js';
import { Kinds, writeWhole } from './kinds.js';
import { Removals } from './removals.js';
import { Uploads } from './uploads.js';
import { Usage } from './usage.js';

/** The area of the MARP in `.env`, which is where everything was before there could be others. */
export const FIRST = 'first';
const digest = (text) => createHash('sha256').update(String(text)).digest();

/** An address of a MARP, without anything after the port. */
export function marpAddress(text) {
  let url;
  try { url = new URL(text); } catch { throw refuse(400, 'BAD_ADDRESS', 'Give the address of MARP with its port, such as https://192.0.2.10:3000.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw refuse(400, 'BAD_ADDRESS', 'Give only the address and port of MARP, starting with http:// or https://.');
  return url.origin;
}

export class Areas {
  /**
   * @param {object} options
   * @param {import('./engine/store.js').Store} options.store
   * @param {object} options.config see `config.js`.
   * @param {object} options.parts what every area's API also needs: `engine`, `id`, `version`, `startedAt`.
   */
  constructor({ store, configDir, config, parts, say = console.error }) {
    Object.assign(this, { store, configDir, config, parts, say });
    this.path = join(configDir, 'marps.json');
    this.records = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : [];
    this.open = new Map();
    this.localKey = this.#localKey();
    this.locations = new Locations({ configDir, dataDir: config.dataDir, minFreeBytes: config.minFreeBytes, drives: config.drives });
    this.changed = () => {};
  }

  /** For commands run on this computer. Whoever can read it can read every file here anyway. */
  #localKey() {
    const path = join(this.configDir, 'local-key.json');
    if (!existsSync(path)) writeWhole(path, { key: randomBytes(32).toString('hex') }, { mode: 0o600 });
    return JSON.parse(readFileSync(path, 'utf8')).key;
  }

  save() {
    writeWhole(this.path, this.records, { mode: 0o600 });
    this.changed();
  }

  /** Opens every area there is. The one in `.env` is always the first. */
  async start() {
    const { marpUrl, key, dataDir } = this.config;
    let first = this.records.find((r) => r.id === FIRST);
    if (marpUrl) {
      if (!first) { first = { id: FIRST, phoneHome: true, added: new Date().toISOString() }; this.records.unshift(first); }
      if (first.url !== marpUrl.origin) Object.assign(first, { url: marpUrl.origin, certificate: null, credential: null });
      first.key = key || first.key || randomBytes(32).toString('hex');
    } else if (!first && existsSync(join(this.configDir, 'kinds.json'))) throw new Error(`There are files in ${dataDir}, and MARP_URL does not say which MARP they belong to.`);
    this.save();
    for (const record of this.records) await this.#open(record);
  }

  async #open(record) {
    const { config, parts, say } = this;
    const own = record.id === FIRST;
    // The first area is where everything was before there could be others.
    const configDir = own ? this.configDir : join(this.configDir, 'marps', record.id);
    const dataDir = own ? config.dataDir : join(config.dataDir, 'marps', record.id);
    for (const dir of [configDir, dataDir]) mkdirSync(dir, { recursive: true });
    const store = own ? this.store : this.store.forArea(record.id);
    const kinds = new Kinds(configDir);
    const removals = new Removals(join(configDir, 'removals.jsonl'));
    const usage = new Usage({ store, kinds, removals, gone: (kind, paths) => backups.rotated(kind, paths), viewsFile: join(configDir, 'views.jsonl'), viewGapMs: config.viewGapMs, say });
    const backups = new Backups({
      locations: this.locations, configDir, owner: { server: parts.id, area: record.id }, marp: () => ({ name: record.name ?? null, address: record.url }),
      store, kinds, usage, files: () => files, retryMs: config.backupRetryMs, saveMs: config.backupSaveMs, say,
    });
    const files = new Files({ store, usage, backups });
    const uploads = new Uploads({
      dir: join(dataDir, 'uploads'), files, minFreeBytes: config.minFreeBytes, say,
      freeBytes: async () => { const s = await statfs(config.dataDir); return s.bavail * s.bsize; },
    });
    const area = { record, kinds, usage, backups, files, uploads, home: { state: 'not phoned yet', at: null } };
    area.whoIs = createAuth({ key: record.key, ask: askMarp(() => ({ marpUrl: record.url, certificate: record.certificate, allowUntrustedCert: own && config.allowUntrustedCert })) });
    area.routes = api({ ...parts, store, kinds, usage, files, uploads, removals, backups, locations: this.locations, areas: this, area, say, dataDir: config.dataDir, minFreeBytes: config.minFreeBytes });
    await usage.load();
    uploads.load();
    backups.start();
    this.open.set(record.id, area);
    return area;
  }

  /**
   * Whose request this is. A MARP is known by its key. A person or a GPU worker says which
   * MARP in the address (`?marp=`), because their sign-in must be shown to no other.
   *
   * @returns {{area: object|null, local?: boolean}}
   */
  whose(headers, wanted) {
    const key = headers['x-marp-files-key'];
    if (key !== undefined) {
      if (timingSafeEqual(digest(key), digest(this.localKey))) return { area: wanted ? this.get(wanted) : this.manager, local: true };
      return { area: this.byKey(key) };
    }
    return { area: wanted ? this.get(wanted) : this.manager };
  }

  /** The area whose MARP sent this key, or null. */
  byKey(key) {
    const sent = digest(key);
    let found = null;
    for (const area of this.open.values()) if (timingSafeEqual(digest(area.record.key), sent)) found = area;
    return found;
  }

  get(id) { return this.open.get(id) || null; }

  /** The MARP that manages this server: the first it ever worked for, unless it was handed over. */
  get manager() { return this.records[0] ? this.open.get(this.records[0].id) : null; }

  /** What may be said of a MARP. Never its key or credential. */
  describe({ record, home, usage, kinds }) {
    const used = kinds.list().map(({ name }) => usage.of(name));
    return {
      id: record.id, address: record.url, name: record.name ?? null, manages: this.manager?.record === record, phoneHome: record.phoneHome, home,
      files: used.reduce((n, u) => n + u.files, 0), bytes: used.reduce((n, u) => n + u.bytes, 0),
    };
  }

  list() { return this.records.map((r) => this.open.get(r.id)).filter(Boolean).map((a) => this.describe(a)); }

  async add({ url, phoneHome = true }) {
    const address = marpAddress(url);
    const already = this.records.find((r) => r.url === address);
    if (already) throw refuse(409, 'ALREADY_THERE', `This file server already works for ${address}.`);
    const record = { id: randomUUID().slice(0, 8), url: address, phoneHome, key: randomBytes(32).toString('hex'), added: new Date().toISOString() };
    const area = await this.#open(record);
    this.records.push(record);
    this.save();
    return this.describe(area);
  }

  /**
   * Whether it is phoned, where it has moved to, or that its new certificate is to be trusted.
   * It is the same MARP with the same files: a different one is added instead.
   */
  change(id, { phoneHome, url, trustAgain }) {
    const area = this.get(id);
    if (!area) throw refuse(404, 'NOT_FOUND', 'This file server does not work for such a MARP.');
    if (url !== undefined && marpAddress(url) !== area.record.url) {
      if (id === FIRST && this.config.marpUrl) throw refuse(409, 'SET_IN_ENV', 'That address is MARP_URL in the file server\'s .env. Change it there.');
      Object.assign(area.record, { url: marpAddress(url), certificate: null, credential: null });
    }
    if (trustAgain) area.record.certificate = null;
    if (phoneHome !== undefined) area.record.phoneHome = phoneHome;
    area.home = { state: area.record.phoneHome ? 'not phoned yet' : 'off', at: area.home.at };
    this.save();
    return this.describe(area);
  }

  /** Has another MARP manage this server instead. */
  handOver(id) {
    const at = this.records.findIndex((r) => r.id === id);
    if (at < 0) throw refuse(404, 'NOT_FOUND', 'This file server does not work for such a MARP.');
    this.records.unshift(...this.records.splice(at, 1));
    this.save();
    return this.describe(this.get(id));
  }

  /** Stops backing up to a location, for every MARP. */
  async forgetLocation(id) {
    for (const area of this.open.values()) await area.backups.drop(id);
    this.locations.remove(id);
  }

  /** Stops working for a MARP. Not while it has files here: those are somebody's. */
  async remove(id) {
    const area = this.get(id);
    if (!area) throw refuse(404, 'NOT_FOUND', 'This file server does not work for such a MARP.');
    if (area === this.manager) throw refuse(409, 'MANAGES', 'That MARP manages this file server, so it cannot be taken off it.');
    if (id === FIRST && this.config.marpUrl) throw refuse(409, 'SET_IN_ENV', 'That MARP is MARP_URL in the file server\'s .env. Take it out of there.');
    if (this.describe(area).files) throw refuse(409, 'HOLDS_FILES', 'That MARP has files here. They have to go first.');
    this.records = this.records.filter((r) => r.id !== id);
    this.open.delete(id);
    this.save();
    await this.#close(area);
  }

  async #close(area) {
    await area.uploads.close();
    await area.usage.close();
    await area.backups.stop();
    await area.usage.saveViews();
  }

  saveViews() { return Promise.all([...this.open.values()].map((a) => a.usage.saveViews())); }
  close() { return Promise.all([...this.open.values()].map((a) => this.#close(a))); }
  settled() { return Promise.all([...this.open.values()].map((a) => a.uploads.settled())); }
}
