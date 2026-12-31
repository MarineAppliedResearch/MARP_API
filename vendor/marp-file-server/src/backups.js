/**
 * Where backups go, and which files go there.
 *
 * A **location** is a folder on a drive of this computer, chosen by the MARP that manages this
 * server. Every MARP says for itself which of its kinds go to which location, and has a folder of
 * its own there:
 *
 *     <the chosen folder>/MARP backup/<the MARP's name>/
 *
 * @module backups
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { claim, Copies, copyName, LIST, markerOf } from './copies.js';
import { StoreError } from './engine/store.js';
import { drives as drivesHere, folderPath, isWithin, look, soon, space } from './folders.js';
import { isKindName, writeWhole } from './kinds.js';

export const FOLDER = 'MARP backup';
const DRIVES_FOR_MS = 5 * 60_000;

const refuse = (status, code, message, more) => Object.assign(new StoreError(status, code, message), { more });
const read = (path, otherwise) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : otherwise);
const modified = (path) => stat(path).then((s) => s.mtime.toISOString(), () => null);

/** The locations of this server, which its MARPs share. */
export class Locations {
  /** @param {() => Promise<object[]>} [options.drives] see `folders.js`. */
  constructor({ configDir, dataDir, minFreeBytes = 0, drives = drivesHere }) {
    Object.assign(this, { dataDir, minFreeBytes, drives });
    this.path = join(configDir, 'backup-locations.json');
    this.all = read(this.path, []);
  }

  #save() { writeWhole(this.path, this.all); }
  get(id) { return this.all.find((l) => l.id === id) || null; }

  /** Checks a folder, and gives what would be remembered of it. */
  async settle({ folder: text, name }) {
    let folder = folderPath(text);
    // Somebody may well pick the folder an earlier backup made.
    if (basename(folder) === FOLDER) folder = dirname(folder);
    else if (basename(dirname(folder)) === FOLDER) folder = dirname(dirname(folder));
    await look(folder);
    const real = await realpath(folder).catch(() => folder);
    const data = await realpath(this.dataDir).catch(() => this.dataDir);
    if (isWithin(real, data) || isWithin(join(data, 'x'), join(real, FOLDER))) throw refuse(409, 'OWN_FILES', 'The file server keeps its own files there. Choose another folder.');
    if (this.all.some((l) => l.folder.toLowerCase() === folder.toLowerCase())) throw refuse(409, 'ALREADY_THERE', 'Backups go there already.');
    const test = join(folder, `.marp-${randomUUID()}`);
    try { await writeFile(test, ''); await rm(test); } catch (error) { throw refuse(403, 'NOT_WRITABLE', `The file server may not write in ${folder} (${error.code}).`); }
    const drive = (await this.drives()).filter((d) => isWithin(folder, d.path)).sort((a, b) => b.path.length - a.path.length)[0] || null;
    const called = [drive?.name || drive?.path.replace(/\\$/, '') || folder, basename(folder)].filter(Boolean).filter((n, i, all) => all.indexOf(n) === i).join(' · ');
    return { id: randomUUID().slice(0, 8), name: name || called, folder, under: drive ? relative(drive.path, folder) : null, kind: drive?.kind ?? 'disk', sameDisk: (await stat(folder)).dev === (await stat(this.dataDir)).dev, added: new Date().toISOString() };
  }

  add(location) { this.all.push(location); this.#save(); }
  rename(id, name) { this.get(id).name = name; this.#save(); }
  remove(id) { this.all = this.all.filter((l) => l.id !== id); this.#save(); }

  /** A drive that is back under another letter. Never looked for on a network, where asking can hang. */
  async moved(id, dir, isOurs) {
    const location = this.get(id);
    if (!location || location.under === null || !['disk', 'removable'].includes(location.kind)) return false;
    if (!this.known || Date.now() - this.known.at > DRIVES_FOR_MS) this.known = { at: Date.now(), drives: await this.drives().catch(() => []) };
    for (const drive of this.known.drives) {
      if (!['disk', 'removable'].includes(drive.kind)) continue;
      const folder = join(drive.path, location.under);
      if (folder === location.folder || !isOurs(await soon(markerOf(join(folder, FOLDER, dir))))) continue;
      location.folder = folder;
      this.#save();
      return true;
    }
    return false;
  }
}

/** Every backup of one MARP's files. */
export class Backups {
  /**
   * @param {object} options
   * @param {Locations} options.locations
   * @param {{server: string, area: string}} options.owner
   * @param {() => {name: string|null, address: string}} options.marp whose files these are.
   * @param {() => import('./files.js').Files} options.files
   */
  constructor({ locations, configDir, owner, marp, store, kinds, usage, files, retryMs = 60_000, saveMs, say = console.error }) {
    Object.assign(this, { locations, configDir, owner, marp, store, kinds, usage, files, retryMs, saveMs, say });
    this.path = join(configDir, 'backups.json');
    this.settings = read(this.path, {});  // location -> { dir, kinds }
    this.open = new Map();
  }

  start() { for (const id of Object.keys(this.settings)) if (this.locations.get(id)) this.#start(id); else delete this.settings[id]; }

  #save() { writeWhole(this.path, this.settings); }
  #toDelete(id) { return join(this.configDir, `backup-deletions-${id}.jsonl`); }
  #isOurs = (marker) => marker?.server === this.owner.server && marker?.area === this.owner.area;

  #start(id) {
    const { dir, kinds } = this.settings[id];
    const { kind, sameDisk } = this.locations.get(id);
    const cloud = kind === 'google drive';
    const copies = new Copies({
      dir: () => join(this.locations.get(id).folder, FOLDER, dir), owner: this.owner, wanted: kinds, toDeletePath: this.#toDelete(id), find: () => this.locations.moved(id, dir, this.#isOurs),
      store: this.store, kinds: this.kinds, usage: this.usage, files: this.files, retryMs: this.retryMs, say: this.say,
      // What is on its way to Google waits on this computer's own disk, which the files need too.
      // And its list is sent whole each time it grows, so not every second.
      ...(cloud || sameDisk ? { spareBytes: this.locations.minFreeBytes + 5 * 1024 ** 3 } : {}), ...(cloud ? { saveMs: 60_000 } : {}), ...(this.saveMs ? { saveMs: this.saveMs } : {}),
    });
    this.open.set(id, copies);
    copies.start();
  }

  /** Backups in a folder that are somebody else's, or were this server's before it was rebuilt. */
  async #others(folder) {
    const root = join(folder, FOLDER);
    const found = [];
    for (const { name } of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      const marker = await markerOf(join(root, name));
      if (marker) found.push({ dir: name, marker });
    }
    return found;
  }

  /**
   * Which kinds go to a location. Naming one MARP has yet to set up is allowed.
   *
   * @param {string|null} [carryOn] a folder of an earlier backup to take over, or null to begin afresh.
   *   Left out, finding one is refused, so that whoever is asking can choose.
   * @param {() => void} [claimed] called once the folder is this server's.
   */
  async set(location, kinds, carryOn, claimed = () => {}) {
    if (!Array.isArray(kinds) || !kinds.every((k) => typeof k === 'string' && isKindName(k))) throw refuse(400, 'BAD_KIND', 'kinds is a list of kinds of file.');
    const wanted = [...new Set(kinds)];
    const { id, folder } = location;
    const had = this.settings[id];
    if (had) {
      had.kinds = wanted;
      this.#save();
      this.open.get(id).want(wanted).catch((error) => this.say(`Could not look for files to back up: ${error.message}`));
      return;
    }
    const found = await this.#others(folder);
    let dir = found.find((f) => this.#isOurs(f.marker))?.dir;
    if (!dir) {
      if (carryOn === undefined && found.length) throw refuse(409, 'BACKUP_FOUND', 'There is a backup in that folder already.', { found: await Promise.all(found.map(async ({ dir: name, marker }) => ({ dir: name, marp: marker.marp ?? null, address: marker.address ?? null, lastBackedUpAt: await modified(join(folder, FOLDER, name, LIST)) }))) });
      if (carryOn && !found.some((f) => f.dir === carryOn)) throw refuse(404, 'NO_BACKUP', 'There is no such backup there.');
      const { name, address } = this.marp();
      const { hostname, port } = new URL(address);
      const plain = copyName(`${(name || hostname).replace(/[/\\]/g, ' ')}${port ? ` ${port}` : ''}`);
      dir = carryOn;
      for (let n = 1; !dir; n += 1) { const next = n === 1 ? plain : `${plain} ${n}`; if (!existsSync(join(folder, FOLDER, next))) dir = next; }
    }
    const { name, address } = this.marp();
    try { await claim(join(folder, FOLDER, dir), { ...this.owner, marp: name, address }); } catch (error) { throw refuse(403, 'NOT_WRITABLE', `The file server may not write in ${folder} (${error.code}).`); }
    rmSync(this.#toDelete(id), { force: true });
    claimed();
    this.settings[id] = { dir, kinds: wanted };
    this.#save();
    this.#start(id);
  }

  /** Stops backing up to a location. What is there stays there. */
  async drop(id) {
    const copies = this.open.get(id);
    this.open.delete(id);
    delete this.settings[id];
    this.#save();
    await copies?.stop();
    rmSync(this.#toDelete(id), { force: true });
  }

  async restore(id) {
    if (!this.open.has(id)) throw refuse(409, 'NO_BACKUP', 'None of your files are backed up there.');
    await this.open.get(id).restore();
  }

  stored(kind, path) { for (const copies of this.open.values()) copies.stored(kind, path); }
  async deleting(kind, paths) { for (const copies of this.open.values()) await copies.deleting(kind, paths); }
  deleted(kind, paths) { for (const copies of this.open.values()) copies.deleted(kind, paths); }
  /** They went to stay within a limit, and can be made again. */
  async rotated(kind, paths) { for (const copies of this.open.values()) { await copies.deleting(kind, paths, 'drop'); copies.deleted(kind, paths); } }

  /** @param {boolean} all with the folder, which only the MARP that manages this server is told. */
  async status(all) {
    return Promise.all(this.locations.all.map(async (l) => {
      const copies = this.open.get(l.id);
      return {
        id: l.id, name: l.name, kind: l.kind, sameDisk: l.sameDisk, ...(all ? { folder: l.folder, path: copies ? copies.dir : null } : {}),
        ...copies ? copies.status() : { state: 'off', reason: null, kinds: [], files: 0, bytes: 0, waiting: 0, missing: 0, damaged: [], failed: { files: 0, reason: null }, restoring: null, lastBackedUpAt: null, deletedKeptDays: 30 },
        ...copies?.state === 'unavailable' ? { totalBytes: null, freeBytes: null } : await space(l.folder),
      };
    }));
  }

  async stop() { await Promise.all([...this.open.values()].map((c) => c.stop())); }
}

