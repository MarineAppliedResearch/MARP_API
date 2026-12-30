/** A log file that starts afresh when it is full, keeping the one before it. @module log */

import { closeSync, fstatSync, openSync, renameSync, writeSync } from 'node:fs';
import { Writable } from 'node:stream';

export class Log extends Writable {
  constructor(path, mostBytes = 20 * 1024 * 1024) {
    super();
    Object.assign(this, { path, mostBytes });
    this.#open();
  }

  #open() { this.fd = openSync(this.path, 'a'); this.bytes = fstatSync(this.fd).size; }

  _write(chunk, encoding, done) {
    try {
      if (this.bytes && this.bytes + chunk.length > this.mostBytes) {
        closeSync(this.fd);
        try { renameSync(this.path, `${this.path}.old`); } finally { this.#open(); }
      }
      writeSync(this.fd, chunk);
      this.bytes += chunk.length;
    } catch { /* a full disk must not stop the server for the sake of its log */ }
    done();
  }

  _final(done) { closeSync(this.fd); done(); }

  say(text) { this.write(`${new Date().toISOString()} ${text}\n`); }
}
