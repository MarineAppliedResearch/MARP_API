/**
 * What each kind of file uses, and removing files when a limit is reached.
 *
 * Files are remembered with the first to go at the front. Storing a file moves it to the back,
 * and so does looking at it, for a kind whose least viewed files go first.
 *
 * @module usage
 */

import { appendFile } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/** A full kind is brought down to this much of its limit, so it is not removing one file for every new one. */
export const REDUCE_TO = 0.9;
/** Removed together, in one request to storage for each kind. */
const AT_ONCE = 500;
/** Storing waits once a limit is passed by this much, so that removing can keep up. */
const MOST_OVER = 1.02;

export class Usage {
  /**
   * @param {object} options
   * @param {import('./removals.js').Removals} [options.removals] told what is about to go.
   * @param {(kind: string, paths: string[]) => Promise<void>} [options.gone] told what went.
   * @param {string} [options.viewsFile] where views are remembered between starts.
   * @param {number} [options.viewGapMs] a file looked at again within this long is not moved again.
   */
  constructor({ store, kinds, removals = null, gone = async () => {}, viewsFile = null, viewGapMs = 60_000, say = console.error }) {
    Object.assign(this, { store, kinds, removals, gone, viewsFile, viewGapMs, say });
    this.all = new Map();
    this.limits = new Map();
    this.unsaved = [];
  }

  /** Counts what is already stored. Needed once, before anything is served. */
  async load() {
    const views = this.#readViews();
    const still = [];
    for (const { name, removeFirst } of this.kinds.list()) {
      const found = [];
      for (let after = ''; after !== null;) {
        const page = await this.store.list(name, { after });
        for (const { path, size, modified } of page.files) {
          let at = Date.parse(modified) || 0;
          const viewed = removeFirst === 'least-viewed' ? views.get(`${name}/${path}`) : undefined;
          if (viewed > at) { at = viewed; still.push([name, path, at]); }
          found.push([path, { size, at }]);
        }
        after = page.next;
      }
      found.sort((a, b) => a[1].at - b[1].at);
      const kind = this.#kind(name);
      for (const [path, file] of found) { kind.files.set(path, file); kind.bytes += file.size; }
    }
    if (this.viewsFile && views.size) {
      writeFileSync(`${this.viewsFile}.new`, still.map((v) => `${JSON.stringify(v)}\n`).join(''));
      renameSync(`${this.viewsFile}.new`, this.viewsFile);
    }
    for (const { name } of this.kinds.list()) this.#rotateSoon(name);
  }

  #readViews() {
    const views = new Map();
    if (!this.viewsFile || !existsSync(this.viewsFile)) return views;
    for (const line of readFileSync(this.viewsFile, 'utf8').split('\n')) {
      try { const [kind, path, at] = JSON.parse(line); views.set(`${kind}/${path}`, at); } catch { /* a line cut short by a crash */ }
    }
    return views;
  }

  /** Writes down what has been looked at since the last time. */
  async saveViews() {
    if (!this.viewsFile || !this.unsaved.length) return;
    const lines = this.unsaved.map((v) => `${JSON.stringify(v)}\n`).join('');
    this.unsaved = [];
    await appendFile(this.viewsFile, lines);
  }

  #kind(name) {
    if (!this.all.has(name)) this.all.set(name, { files: new Map(), bytes: 0, storing: new Map(), removing: new Map() });
    return this.all.get(name);
  }

  has(name, path) { return this.#kind(name).files.get(path)?.size ?? null; }

  /** The paths of a kind that begin with `prefix`, up to `most`. */
  under(name, prefix, most) {
    const found = [];
    for (const path of this.#kind(name).files.keys()) if (path.startsWith(prefix)) { found.push(path); if (found.length === most) break; }
    return found;
  }

  of(name) {
    const { files, bytes } = this.#kind(name);
    const limit = this.#limit(name);
    return { files: files.size, bytes, lastRotation: (limit && this.limits.get(limit.key)?.last) || null };
  }

  /** Somebody fetched a file. */
  viewed(name, path) {
    if (this.kinds.get(name)?.removeFirst !== 'least-viewed') return;
    const { files } = this.#kind(name);
    const file = files.get(path);
    const now = Date.now();
    if (!file || now - file.at < this.viewGapMs) return;
    file.at = now;
    files.delete(path);
    files.set(path, file);
    this.unsaved.push([name, path, now]);
  }

  /** Runs `work`, which stores a file, keeping it apart from a removal of the same path. */
  async whileStoring(name, path, work) {
    const kind = this.#kind(name);
    kind.storing.set(path, (kind.storing.get(path) || 0) + 1);
    try {
      await kind.removing.get(path);
      await this.#room(name);
      const stored = await work();
      this.forget(name, path); // so that it goes back in as the newest
      kind.files.set(path, { size: stored.size, at: Date.now() });
      kind.bytes += stored.size;
      return stored;
    } finally {
      const left = kind.storing.get(path) - 1;
      if (left) kind.storing.set(path, left); else kind.storing.delete(path);
      this.#rotateSoon(name);
    }
  }

  forget(name, path) {
    const kind = this.#kind(name);
    kind.bytes -= kind.files.get(path)?.size || 0;
    kind.files.delete(path);
  }

  /** The limit a kind is under, its own or shared, or null. */
  #limit(name) {
    const about = this.kinds.get(name);
    if (!about || about.keep) return null;
    const shared = this.kinds.limitOf?.(name);
    if (shared) return { key: `shared ${shared.name}`, kinds: shared.kinds, maxBytes: shared.maxBytes, target: shared.maxBytes * shared.reduceToPercent / 100, takeFrom: shared.takeFrom };
    if ((about.maxBytes ?? null) === null) return null;
    return { key: `own ${name}`, kinds: [name], maxBytes: about.maxBytes, target: about.maxBytes * REDUCE_TO, takeFrom: 'listed-order' };
  }

  /** The largest file a kind could ever hold. */
  mostBytes(name) { return this.#limit(name)?.maxBytes ?? Infinity; }

  /** Waits while a limit is well past, for as long as removing gets anywhere. */
  async #room(name) {
    for (;;) {
      const limit = this.#limit(name);
      if (!limit || this.#used(limit) <= limit.maxBytes * MOST_OVER) return;
      const before = this.#used(limit);
      const state = this.limits.get(limit.key);
      await (state?.batch ?? this.rotate(name)).catch(() => {});
      if (this.#used(limit) >= before) return; // nothing can go just now, and refusing the file would help nobody
    }
  }

  #used({ kinds }) { return kinds.reduce((n, kind) => n + this.#kind(kind).bytes, 0); }

  #rotateSoon(name) {
    const limit = this.#limit(name);
    if (!limit || this.closed || this.#used(limit) <= limit.maxBytes || this.limits.get(limit.key)?.rotating) return;
    this.rotate(name).catch((error) => this.say(`Could not remove old ${name}: ${error.message}`)); // tried again at the next file
  }

  /** Removes files until a kind is within its limit. One run at a time for each limit. */
  rotate(name) {
    const limit = this.#limit(name);
    if (!limit) return Promise.resolve({ files: 0, bytes: 0 });
    if (!this.limits.has(limit.key)) this.limits.set(limit.key, { rotating: null, batch: null, last: null, removed: null });
    const state = this.limits.get(limit.key);
    state.rotating ??= this.#rotate(name, state).finally(() => { state.rotating = null; });
    return state.rotating;
  }

  /** The same, but answers after `ms` with how far it has got. It carries on by itself. */
  async rotateFor(name, ms) {
    const limit = this.#limit(name);
    if (!limit) return { files: 0, bytes: 0, more: false };
    const work = this.rotate(name);
    let timer;
    const finished = await Promise.race([work.then(() => true), new Promise((done) => { timer = setTimeout(done, ms, false); })]).finally(() => clearTimeout(timer));
    return { ...(finished ? await work : this.limits.get(limit.key).removed), more: !finished };
  }

  /** Files in the order they should go. */
  * #firstToGo({ kinds, takeFrom }) {
    if (takeFrom === 'listed-order') {
      for (const name of kinds) for (const [path, file] of this.#kind(name).files) yield { name, path, ...file };
      return;
    }
    const heads = kinds.map((name) => ({ name, files: this.#kind(name).files.entries() })).map((h) => ({ ...h, next: h.files.next() }));
    for (;;) {
      const open = heads.filter((h) => !h.next.done);
      if (!open.length) return;
      const first = open.reduce((a, b) => (b.next.value[1].at < a.next.value[1].at ? b : a));
      yield { name: first.name, path: first.next.value[0], ...first.next.value[1] };
      first.next = first.files.next();
    }
  }

  async #rotate(name, state) {
    const removed = { files: 0, bytes: 0 };
    state.removed = removed;
    let limit = this.#limit(name);
    if (this.#used(limit) <= limit.maxBytes) return removed;
    // Read afresh each time, since MARP may change it part way through.
    while (!this.closed && (limit = this.#limit(name)) && this.#used(limit) > limit.target) {
      const batch = [];
      let expected = this.#used(limit);
      for (const file of this.#firstToGo(limit)) {
        if (batch.length === AT_ONCE || expected <= limit.target) break;
        if (this.#kind(file.name).storing.has(file.path)) continue;
        batch.push(file);
        expected -= file.size;
      }
      if (!batch.length) break;
      state.batch = this.#removeBatch(batch, removed);
      try { await state.batch; } finally { state.batch = null; }
    }
    state.last = { at: new Date().toISOString(), ...removed };
    return removed;
  }

  async #removeBatch(batch, removed) {
    // Written down first: MARP thinking a file gone makes it again, and the other way round shows a gap.
    await this.removals?.add(batch);
    await Promise.all([...new Set(batch.map((f) => f.name))].map(async (name) => {
      const kind = this.#kind(name);
      const mine = batch.filter((f) => f.name === name);
      const work = this.store.removeMany(name, mine.map((f) => f.path));
      const done = work.then(() => {}, () => {});
      for (const { path } of mine) kind.removing.set(path, done);
      let left;
      try { left = await work; } finally { for (const { path } of mine) kind.removing.delete(path); }
      for (const { path, size } of mine) {
        if (left.has(path)) continue;
        this.forget(name, path);
        removed.files += 1; removed.bytes += size;
      }
      await this.gone(name, mine.map((f) => f.path).filter((path) => !left.has(path)));
      if (left.size) throw new Error(`storage would not delete ${left.size} files`);
    }));
  }

  /** Stops removing, and waits for what is under way. */
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.limits.values()].map((l) => l.rotating));
  }
}
