/** One request to a MARP, trusting only the certificate it is known by. @module phone */

import http from 'node:http';
import https from 'node:https';
import { trusting } from './trust.js';

/**
 * @param {object} record the MARP, as `areas.js` keeps it.
 * @param {string} path
 * @param {{method?: string, body?: object, allowUntrustedCert?: boolean}} [options]
 * @returns {Promise<http.IncomingMessage>} its answer, still to be read.
 */
export function request(record, path, { method = 'GET', body, allowUntrustedCert = false } = {}) {
  const url = new URL(path, record.url);
  const text = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const options = {
    method, timeout: 15_000,
    headers: { ...(text ? { 'content-type': 'application/json', 'content-length': text.length } : {}), ...(record.credential ? { authorization: `Bearer ${record.credential}` } : {}) },
    ...(url.protocol === 'https:' ? { ...trusting(record.certificate), ...(allowUntrustedCert ? { rejectUnauthorized: false } : {}), agent: false } : {}),
  };
  return new Promise((done, failed) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, options, done);
    req.once('timeout', () => req.destroy(new Error('it did not answer')));
    req.once('error', failed);
    req.end(text);
  });
}
