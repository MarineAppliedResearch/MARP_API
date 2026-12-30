/**
 * Phoning home: telling each MARP this file server is here, and how it is.
 *
 * It joins a MARP as a GPU worker does, with no code: it says who it is, and is given a
 * credential of its own. An administrator there decides whether to use it. After that it reports
 * every few seconds, as often as MARP asks. Phoning can be turned off for one MARP, which then
 * has to reach this server by itself.
 *
 * @module home
 */

import { statfs } from 'node:fs/promises';
import { hostname } from 'node:os';
import { FIRST } from './areas.js';
import { request } from './phone.js';
import { certificateOf } from './trust.js';

const EVERY_MS = 10_000;
const LONGEST_WAIT_MS = 60_000;

/** One request to a MARP, with its answer. */
async function send(record, path, body, options) {
  const res = await request(record, path, { method: 'POST', body, ...options });
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  let answer = null;
  try { answer = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not ours */ }
  return { status: res.statusCode, body: answer };
}

export class Home {
  /**
   * @param {object} options
   * @param {import('./areas.js').Areas} options.areas
   * @param {object} options.about `id`, `version`, `engine`.
   * @param {import('./updates.js').Updates} [options.updates]
   * @param {() => void} [options.answered] called each time the MARP that manages this server answers.
   * @param {{port: number, secure: boolean, address: string|null, certificate: string|null}} options.here how this server is reached.
   */
  constructor({ areas, config, about, here, updates = null, answered = () => {}, everyMs = EVERY_MS, say = console.error }) {
    Object.assign(this, { areas, config, about, here, updates, answered, everyMs, say });
    this.timers = new Map();
    this.stopped = false;
  }

  start() {
    this.areas.changed = () => this.#look();
    this.#look();
  }

  /** Starts and stops phoning, as the list of MARPs now says. */
  #look() {
    if (this.stopped) return;
    for (const area of this.areas.open.values()) {
      const { id, phoneHome } = area.record;
      if (phoneHome && !this.timers.has(id)) this.#next(area, 0);
      if (!phoneHome && this.timers.has(id)) { clearTimeout(this.timers.get(id)); this.timers.delete(id); area.home = { state: 'off', at: area.home.at }; }
    }
    for (const id of this.timers.keys()) if (!this.areas.get(id)) { clearTimeout(this.timers.get(id)); this.timers.delete(id); }
  }

  #next(area, wait) {
    const timer = setTimeout(async () => {
      const again = await this.#phone(area);
      if (!this.stopped && this.timers.get(area.record.id) === timer) this.#next(area, again);
    }, wait);
    timer.unref();
    this.timers.set(area.record.id, timer);
  }

  /** Phones the MARP that manages this server now, beside its usual time. */
  async tell() { if (this.areas.manager) await this.#phone(this.areas.manager); }

  async #report() {
    const { bsize, blocks, bavail } = await statfs(this.config.dataDir);
    return {
      name: this.config.name || hostname(), version: this.about.version, port: this.here.port, secure: this.here.secure, address: this.here.address, certificate: this.here.certificate,
      disk: { total_bytes: blocks * bsize, free_bytes: bavail * bsize, keep_free_bytes: this.config.minFreeBytes }, storage_state: this.about.engine.state, ...this.updates?.report(),
    };
  }

  /** Phones one MARP. @returns {Promise<number>} how long to wait before the next time. */
  async #phone(area) {
    const { record } = area;
    const said = (state, reason = null) => {
      if (area.home.state !== state && state !== 'joined') this.say(`${record.url}: ${state}${reason ? ` (${reason})` : ''}.`);
      else if (area.home.state !== state) this.say(`${record.url}: joined.`);
      area.home = { state, reason, at: state === 'joined' || state === 'waiting to be used' ? new Date().toISOString() : area.home.at };
    };
    const options = { allowUntrustedCert: record.id === FIRST && this.config.allowUntrustedCert };
    try {
      if (!record.certificate && !options.allowUntrustedCert && record.url.startsWith('https:')) {
        const certificate = await certificateOf(record.url);
        if (certificate) { record.certificate = certificate; this.areas.save(); }
      }
      const report = await this.#report();
      if (!record.credential) {
        const joined = await send(record, '/api/v2/file-servers/join', { server_id: this.about.id, area: record.id, key: record.key, ...report }, options);
        if (joined.status === 404) { said('cannot join', 'that MARP is too old for file servers to join'); return LONGEST_WAIT_MS; }
        if (joined.status !== 201 || !joined.body?.credential) { said('cannot join', joined.body?.error?.message || `it answered ${joined.status}`); return LONGEST_WAIT_MS; }
        record.credential = joined.body.credential;
        record.name = joined.body.marp_name ?? null;
        this.areas.save();
      }
      const answer = await send(record, '/api/v2/file-servers/heartbeat', report, options);
      if (answer.status === 401 || answer.status === 403) {
        // MARP no longer knows this credential: its database was replaced, or it was taken away.
        record.credential = null;
        this.areas.save();
        said('joining again');
        return Math.min(this.everyMs, LONGEST_WAIT_MS);
      }
      if (answer.status === 410) { said('taken off by MARP', 'an administrator removed this file server'); return LONGEST_WAIT_MS; }
      if (answer.status >= 300) { said('cannot phone home', `it answered ${answer.status}`); return LONGEST_WAIT_MS; }
      if (answer.body?.marp_name && answer.body.marp_name !== record.name) { record.name = answer.body.marp_name; this.areas.save(); }
      said(answer.body?.state === 'waiting' ? 'waiting to be used' : 'joined');
      area.failures = 0;
      if (area === this.areas.manager) {
        this.answered();
        if (answer.body?.program) this.updates?.offer(record, answer.body.program);
      }
      return this.everyMs !== EVERY_MS ? this.everyMs : Math.max(2, Number(answer.body?.heartbeat_seconds) || EVERY_MS / 1000) * 1000;
    } catch (error) {
      const changed = /self.signed|unable to verify|certificate/i.test(error.message) && record.certificate;
      said('cannot reach it', changed ? `its certificate is not the one remembered. If it was changed on purpose, run: npm run marps -- trust ${record.id}` : error.code || error.message);
      area.failures = (area.failures || 0) + 1;
      return Math.min(this.everyMs * 2 ** Math.min(area.failures - 1, 3), LONGEST_WAIT_MS);
    }
  }

  stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
