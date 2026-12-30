/**
 * Works out who is asking.
 *
 * There are no accounts here. A MARP sends the key the two share; everybody else sends what
 * they already use with their MARP, and that MARP is asked whether it is good.
 *
 * @module auth
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { trusting } from './trust.js';

/** Signing out of MARP reaches here within this long. */
export const REMEMBER_MS = 30_000;
const REMEMBER_REFUSED_MS = 2_000;
const MOST_REMEMBERED = 10_000;

/** The permission MARP gives a GPU worker. */
const WORKER_PERMISSION = 'jobs:execute';

const digest = (text) => createHash('sha256').update(text).digest();

export class MarpUnreachable extends Error {}

/**
 * Asks a MARP who a sign-in belongs to. Null when it belongs to nobody.
 *
 * @param {() => {marpUrl: string, certificate?: string|null, allowUntrustedCert?: boolean}} where
 *   read each time, because the certificate is learned after starting.
 */
export function askMarp(where) {
  let made = null;
  const connection = () => {
    const { marpUrl, certificate = null, allowUntrustedCert = false } = where();
    if (made?.marpUrl === marpUrl && made.certificate === certificate) return made;
    made?.agent.destroy();
    const url = new URL('/api/v2/auth/principal', marpUrl);
    const client = url.protocol === 'https:' ? https : http;
    made = { marpUrl, certificate, url, client, agent: new client.Agent({ keepAlive: true, ...trusting(certificate), ...(allowUntrustedCert ? { rejectUnauthorized: false } : {}) }) };
    return made;
  };
  return (credentials) => new Promise((done, failed) => {
    const { url, client, agent } = connection();
    const unreachable = (why) => failed(new MarpUnreachable(`MARP could not be asked (${why}).`));
    const req = client.request(url, { agent, headers: { ...credentials, accept: 'application/json' }, timeout: 10_000 }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        if (res.statusCode === 401) return done(null);
        if (res.statusCode !== 200) return unreachable(`status ${res.statusCode}`);
        const { principal } = JSON.parse(Buffer.concat(chunks).toString());
        if (!principal?.type) return unreachable('an answer it does not understand');
        return done(principal);
      } catch (error) { return unreachable(error.message); }
    });
    req.once('timeout', () => req.destroy(new Error('no answer')));
    req.once('error', (error) => unreachable(error.code || error.message));
    req.end();
  });
}

/**
 * @param {object} options
 * @param {string} options.key the key shared with MARP.
 * @param {(credentials: object) => Promise<object|null>} options.ask see `askMarp`.
 * @returns {(headers: object) => Promise<null|{is: 'marp'|'worker'|'person'|'service', id?: *}>}
 */
export function createAuth({ key, ask, now = Date.now }) {
  const wanted = digest(key);
  const remembered = new Map();

  return async function whoIs(headers) {
    const sent = headers['x-marp-files-key'];
    if (sent !== undefined) return timingSafeEqual(digest(String(sent)), wanted) ? { is: 'marp' } : null;

    const credentials = {};
    if (headers.authorization) credentials.authorization = headers.authorization;
    if (headers.cookie) credentials.cookie = headers.cookie;
    if (!Object.keys(credentials).length) return null;

    // Kept as a fingerprint, so a sign-in is never held in memory.
    const id = digest(JSON.stringify(credentials)).toString('hex');
    const known = remembered.get(id);
    if (known && known.until > now()) return known.answer;

    // One question however many pictures a page asks for at once.
    const answer = ask(credentials).then((principal) => {
      if (!principal) return null;
      if (principal.type === 'user') return { is: 'person' };
      return { is: principal.permissions?.includes(WORKER_PERMISSION) ? 'worker' : 'service', id: principal.id };
    });
    if (remembered.size >= MOST_REMEMBERED) {
      for (const [other, entry] of remembered) if (entry.until <= now()) remembered.delete(other);
      if (remembered.size >= MOST_REMEMBERED) remembered.delete(remembered.keys().next().value);
    }
    const entry = { answer, until: now() + REMEMBER_MS };
    remembered.set(id, entry);
    answer.then(
      (who) => { if (!who) entry.until = Math.min(entry.until, now() + REMEMBER_REFUSED_MS); },
      () => { if (remembered.get(id) === entry) remembered.delete(id); },
    );
    return answer;
  };
}
