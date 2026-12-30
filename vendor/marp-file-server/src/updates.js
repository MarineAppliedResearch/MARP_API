/**
 * Newer versions of this program, which come from MARP.
 *
 * MARP carries a whole copy of the file server, and says which with every answer to a phone
 * call. When it is newer than what runs here, it is fetched, checked file by file against its
 * sha256, and tried. Nothing comes from anywhere else, and nobody has to sign in here for it.
 *
 * **Only the MARP that manages this server is listened to,** and only over a connection nobody
 * else can have taken part in: what it sends is run.
 *
 * @module updates
 */

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buildFor, sha256File, unpack } from './engine/release.js';
import { request } from './phone.js';
import { failureOf, folderOf, programsDir, tryNext } from './programs.js';

const LOOPBACK = /^(127\.0\.0\.1|\[::1\]|localhost)$/;
const MOST_BYTES = 1024 ** 3;
const PLAIN = /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*$/;
const AGAIN_MS = 10 * 60 * 1000;             // after it could not be fetched

export class Updates {
  /**
   * @param {object} options
   * @param {string} options.root where the program that runs is.
   * @param {{commit: string|null, release: number}} options.own
   * @param {boolean} options.kept whether a keeper started it. Without one nothing could go back.
   * @param {() => void} options.restart ends this version, for the keeper to start the next.
   */
  constructor({ root, dataDir, own, kept, on = true, allowUntrustedCert = false, restart, say = console.log }) {
    Object.assign(this, { root, dataDir, own, kept, on, allowUntrustedCert, restart, say });
    this.now = { state: kept && on ? 'current' : 'by hand', reason: null };
    this.notBefore = 0;
  }

  /** What MARP is told. */
  report() { return { commit: this.own.commit, release: this.own.release, update_state: this.now.state, update_reason: this.now.reason }; }

  /** MARP has this version. */
  offer(record, { commit, release }) {
    if (!this.kept || !this.on || this.work) return;
    if (!/^[0-9a-f]{40}$/.test(commit) || !Number.isSafeInteger(release)) return;
    if (release <= this.own.release) { this.now = { state: 'current', reason: null }; return; }
    const failure = failureOf(this.dataDir, commit);
    if (failure) { this.now = { state: 'failed', reason: failure.reason }; return; }
    if (Date.now() < this.notBefore) return;
    const { protocol, hostname } = new URL(record.url);
    if (!LOOPBACK.test(hostname) && (protocol !== 'https:' || this.allowUntrustedCert)) {
      this.now = { state: 'failed', reason: 'MARP has to be reached by https, with a certificate that is checked' };
      return;
    }
    this.now = { state: 'fetching', reason: null };
    this.work = this.#fetch(record, { commit, release }).then(() => {
      this.now = { state: 'restarting', reason: null };
      this.say(`Changing to version ${commit.slice(0, 9)}, from MARP.`);
      this.restart();
    }, (error) => {
      this.work = null;
      this.notBefore = Date.now() + AGAIN_MS;
      this.now = { state: 'failed', reason: error.message };
      this.say(`Could not fetch version ${commit.slice(0, 9)}: ${error.message}`);
    });
  }

  /** Its engine is unpacked while this version still runs, as that is most of the time it would be away. */
  async #readyEngine(folder) {
    const packed = join(folder, 'vendor', 'seaweedfs');
    const { version, programs } = JSON.parse(readFileSync(join(packed, 'release.json'), 'utf8'));
    const build = programs[`${process.platform}-${process.arch}`];
    const dir = join(programsDir(this.dataDir), 'engine');
    const program = join(dir, `weed-${version}${process.platform === 'win32' ? '.exe' : ''}`);
    if (!build || existsSync(program)) return;
    mkdirSync(dir, { recursive: true });
    await unpack(join(packed, build.packed), `${program}.new`, build);
    chmodSync(`${program}.new`, 0o755);
    renameSync(`${program}.new`, program);
  }

  async #fetch(record, { commit, release }) {
    const ask = (path) => request(record, path, { allowUntrustedCert: this.allowUntrustedCert });
    const listing = await ask('/api/v2/file-servers/program');
    const chunks = [];
    for await (const chunk of listing) chunks.push(chunk);
    if (listing.statusCode !== 200) throw new Error(`MARP answered ${listing.statusCode}`);
    const { files, ...it } = JSON.parse(Buffer.concat(chunks).toString());
    if (it.commit !== commit || it.release !== release || !Array.isArray(files) || !files.length) throw new Error('MARP has another version now');
    if (!files.every((f) => PLAIN.test(f.path) && /^[0-9a-f]{64}$/.test(f.sha256) && f.size >= 0) || !files.some((f) => f.path === 'src/main.js')) throw new Error('its list of files is not right');

    // The engine for the other systems stays where it is.
    const engine = buildFor().packed;
    const wanted = files.filter((f) => !/^vendor\/seaweedfs\/weed-/.test(f.path) || f.path.endsWith(`/${engine}`) || f.path === `vendor/seaweedfs/${engine}`);
    const bytes = wanted.reduce((n, f) => n + f.size, 0);
    const { bavail, bsize } = statfsSync(this.dataDir);
    if (bytes > MOST_BYTES || bytes * 6 > bavail * bsize) throw new Error('there is not enough free disk');

    const work = join(programsDir(this.dataDir), `${commit}.new`);
    const place = folderOf(this.dataDir, commit);
    rmSync(work, { recursive: true, force: true });
    for (const file of wanted) {
      const to = join(work, ...file.path.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      const here = join(this.root, ...file.path.split('/'));
      if (existsSync(here) && await sha256File(here) === file.sha256) { copyFileSync(here, to); continue; }
      const res = await ask(`/api/v2/file-servers/program/${file.sha256}`);
      if (res.statusCode !== 200) { res.resume(); throw new Error(`MARP answered ${res.statusCode} for ${file.path}`); }
      const hash = createHash('sha256');
      await pipeline(res, async function* seen(source) { for await (const chunk of source) { hash.update(chunk); yield chunk; } }, createWriteStream(to));
      if (hash.digest('hex') !== file.sha256) throw new Error(`${file.path} did not arrive as it was sent`);
    }
    writeFileSync(join(work, 'release.json'), JSON.stringify({ commit, release }));
    await this.#readyEngine(work);
    rmSync(place, { recursive: true, force: true });
    renameSync(work, place);
    tryNext(this.dataDir, commit);
  }
}
