/**
 * The kinds of file MARP keeps here, such as `map-tiles`, and the limits on them.
 *
 * Only files that can be made again may have a limit, because files go when it is reached. A
 * kind is kept for good unless MARP gives it a limit, or says otherwise, when it adds it.
 *
 * A limit is a kind's own (`maxBytes`), or one shared by several kinds.
 *
 * @module kinds
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = /^[a-z][a-z0-9-]{1,39}$/;

/** `system` is this server's own. */
export const isKindName = (name) => NAME.test(name) && !name.endsWith('-') && name !== 'system';

/** Which files of a kind go first when a limit is reached. */
export const REMOVE_FIRST = ['oldest-stored', 'least-viewed'];
/** Which kind goes first under a shared limit: in the order listed, or whichever file is oldest. */
export const TAKE_FROM = ['listed-order', 'oldest-of-all'];

const read = (path) => new Map(existsSync(path) ? Object.entries(JSON.parse(readFileSync(path, 'utf8'))) : []);
/** Written beside and swapped in, so a crash cannot leave half a file. */
export function writeWhole(path, value, options = {}) {
  writeFileSync(`${path}.new`, JSON.stringify(value, null, 2), options);
  renameSync(`${path}.new`, path);
}

export class Kinds {
  constructor(configDir) {
    this.path = join(configDir, 'kinds.json');
    this.limitsPath = join(configDir, 'limits.json');
    this.all = read(this.path);
    this.limits = read(this.limitsPath);
    for (const about of this.all.values()) {
      // Written before a kind could be kept for good: one with no limit was.
      about.keep ??= (about.maxBytes ?? null) === null;
      about.removeFirst ??= REMOVE_FIRST[0];
      about.secondCopy ??= about.keep;
    }
  }

  get(name) { return this.all.get(name) || null; }

  list() { return [...this.all].map(([name, about]) => ({ name, ...about })); }

  /** The shared limit a kind is under, or null. */
  limitOf(kind) {
    for (const [name, limit] of this.limits) if (limit.kinds.includes(kind)) return { name, ...limit };
    return null;
  }

  /**
   * What a kind would become, or why it may not. Anything left out stays as it is.
   *
   * @param {string} name
   * @param {object} wanted
   * @param {number} files how many it holds now.
   * @returns {object|{refused: string}}
   */
  settle(name, { workersMayWrite, keep, maxBytes, removeFirst, secondCopy }, files) {
    const now = this.get(name);
    if (now?.keep && files && keep === false) return { refused: `${name} holds files that are kept for good, so it stays that way.` };
    const kept = keep ?? now?.keep ?? maxBytes === null;
    if (kept && maxBytes !== null) return { refused: `${name} is kept for good, so it cannot have a size limit.` };
    const shared = this.limitOf(name);
    if (shared && (kept || maxBytes !== null)) return { refused: `${name} is under the shared limit ${shared.name}. Take it out of that first.` };
    return { workersMayWrite, keep: kept, maxBytes, removeFirst: removeFirst ?? now?.removeFirst ?? REMOVE_FIRST[0], secondCopy: secondCopy ?? now?.secondCopy ?? kept };
  }

  set(name, about) {
    this.all.set(name, about);
    writeWhole(this.path, Object.fromEntries(this.all));
  }

  /** What a shared limit would become, or why it may not. */
  settleLimit(name, { kinds, maxBytes, reduceToPercent, takeFrom }) {
    for (const kind of kinds) {
      const about = this.get(kind);
      if (!about) return { refused: `MARP has not set up ${kind}.` };
      if (about.keep) return { refused: `${kind} is kept for good, so it cannot have a size limit.` };
      if (about.maxBytes !== null && about.maxBytes !== undefined) return { refused: `${kind} already has a limit of its own.` };
      const other = this.limitOf(kind);
      if (other && other.name !== name) return { refused: `${kind} is already under the shared limit ${other.name}.` };
    }
    return { kinds, maxBytes, reduceToPercent, takeFrom };
  }

  setLimit(name, limit) {
    if (limit) this.limits.set(name, limit); else this.limits.delete(name);
    writeWhole(this.limitsPath, Object.fromEntries(this.limits));
  }
}
