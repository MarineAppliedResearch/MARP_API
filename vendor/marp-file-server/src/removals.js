/**
 * Which files were removed to stay within a limit, numbered in order, so MARP can ask for
 * everything since it last asked and make those files again when they are wanted.
 *
 * @module removals
 */

import { appendFile } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const line = (entry) => `${JSON.stringify(entry)}\n`;

export class Removals {
  /** @param {number} [most] how many are remembered. Past it, MARP is told its list has a gap. */
  constructor(path, most = 200_000) {
    this.path = path;
    this.most = most;
    this.entries = [];
    this.next = 1;
    if (existsSync(path)) {
      for (const text of readFileSync(path, 'utf8').split('\n')) {
        try { this.entries.push(JSON.parse(text)); } catch { /* a line cut short by a crash */ }
      }
      if (this.entries.length) this.next = this.entries.at(-1)[0] + 1;
    }
    this.writing = Promise.resolve();
  }

  add(files) {
    const at = Date.now();
    const added = files.map(({ name, path }) => [this.next++, at, name, path]);
    this.entries.push(...added);
    this.writing = this.writing.catch(() => {}).then(async () => {
      if (this.entries.length > this.most * 1.25) {
        this.entries = this.entries.slice(-this.most);
        writeFileSync(`${this.path}.new`, this.entries.map(line).join(''));
        renameSync(`${this.path}.new`, this.path);
      } else await appendFile(this.path, added.map(line).join(''));
    });
    return this.writing;
  }

  /** Everything after number `after`, a page at a time. `complete` is false when some were forgotten. */
  since(after, limit) {
    const first = this.entries[0]?.[0] ?? this.next;
    const from = Math.max(0, after + 1 - first);
    const removed = this.entries.slice(from, from + limit).map(([number, at, kind, path]) => ({ number, at: new Date(at).toISOString(), kind, path }));
    return { removed, last: removed.at(-1)?.number ?? Math.min(after, this.next - 1), more: from + removed.length < this.entries.length, complete: after + 1 >= first && after < this.next };
  }
}
