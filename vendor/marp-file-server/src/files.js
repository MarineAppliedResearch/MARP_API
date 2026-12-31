/** Storing and deleting a file, with everything that has to know about it. @module files */

import { StoreError } from './engine/store.js';

export class Files {
  constructor({ store, usage, backups = null }) { Object.assign(this, { store, usage, backups }); }

  async put(kind, path, body, about) {
    const stored = await this.usage.whileStoring(kind, path, () => this.store.put(kind, path, body, about));
    this.backups?.stored(kind, path);
    return stored;
  }

  async remove(kind, path) {
    await this.backups?.deleting(kind, [path]); // first, so a crash between the two loses nothing
    await this.store.remove(kind, path);
    this.usage.forget(kind, path);
    this.backups?.deleted(kind, [path]);
  }

  /** Deletes many. @returns {Promise<number>} how many were there. */
  async removeMany(kind, paths) {
    const there = [...new Set(paths)].filter((path) => this.usage.has(kind, path) !== null);
    for (let i = 0; i < there.length; i += 1000) {
      const some = there.slice(i, i + 1000);
      await this.backups?.deleting(kind, some);
      const left = await this.store.removeMany(kind, some);
      const gone = some.filter((path) => !left.has(path));
      for (const path of gone) this.usage.forget(kind, path);
      this.backups?.deleted(kind, gone);
      if (left.size) throw new StoreError(503, 'STORAGE_ERROR', `Storage would not delete ${left.size} of those files.`);
    }
    return there.length;
  }
}
