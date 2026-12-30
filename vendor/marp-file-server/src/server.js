/**
 * The file server's web server. This is the only part the network can reach.
 *
 * What it answers is in `api.js`. This finds the right entry, checks who is asking, and turns
 * failures into replies.
 *
 * @module server
 */

import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { api, filePath, refuse } from './api.js';
import { MarpUnreachable } from './auth.js';
import { docsPages } from './docs.js';
import { StoreError } from './engine/store.js';

export { filePath };

export function reply(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { ...(text ? { 'content-type': 'application/json' } : {}), 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

/** Finds the entry for an address. `{path}` takes everything that is left. */
export function findRoute(routes, method, pathname) {
  const parts = pathname.split('/').slice(1);
  let other = false;
  for (const route of routes) {
    const wanted = route.path.split('/').slice(1);
    const rest = wanted.at(-1) === '{path}';
    if (rest ? parts.length < wanted.length : parts.length !== wanted.length) continue;
    const values = {};
    const fits = wanted.every((part, i) => {
      if (!part.startsWith('{')) return part === parts[i];
      values[part.slice(1, -1)] = part === '{path}' ? parts.slice(i).join('/') : parts[i];
      return parts[i] !== '' || part === '{path}';
    });
    if (!fits) continue;
    if (route.method === method || (method === 'HEAD' && route.head)) return { route, values };
    other = true;
  }
  throw other ? refuse(405, 'NOT_ALLOWED_HERE', 'That address does not take that kind of request.') : refuse(404, 'NOT_FOUND', 'There is nothing at that address.');
}

/**
 * @param {object} options
 * @param {import('./areas.js').Areas} options.areas the MARPs it works for, each with its own files.
 * @param {object} options.parts what the API needs that is the same for all of them.
 * @param {string} options.version
 * @param {{cert: string, key: string}|null} [options.tls]
 */
export function createFileServer({ areas, parts, version, tls = null, say = console.error }) {
  // The same table every area has. Here it finds the entry, and answers what needs no area.
  const table = api({ ...parts, areas, version });
  const docs = docsPages(table, version);

  const may = {
    anyone: async () => null,
    async signedIn(req, { area, local }) {
      if (local) return { is: 'marp', manages: true };
      const who = area && await area.whoIs(req.headers);
      if (!who) throw refuse(401, 'SIGN_IN_NEEDED', 'Sign in to MARP first.');
      return who.is === 'marp' ? { ...who, manages: area === areas.manager } : who;
    },
    async marp(req, whose) {
      const who = await may.signedIn(req, whose);
      if (who.is !== 'marp') throw refuse(403, 'NOT_ALLOWED', 'Only MARP may do that.');
      return who;
    },
    async manager(req, whose) {
      const who = await may.marp(req, whose);
      if (!who.manages) throw refuse(403, 'NOT_ALLOWED', 'Only the MARP that manages this file server may do that.');
      return who;
    },
    /** MARP, and GPU workers for the kinds that allow it. */
    async writer(req, whose, kind) {
      const who = await may.signedIn(req, whose);
      if (who.is === 'marp' || (who.is === 'worker' && whose.area.kinds.get(kind)?.workersMayWrite)) return who;
      throw refuse(403, 'NOT_ALLOWED', 'You may not store or delete these files.');
    },
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://file-server');
    if (req.method === 'GET' && await docs(url.pathname, res)) return;
    const { route: found, values } = findRoute(table, req.method, url.pathname);
    const whose = areas.whose(req.headers, url.searchParams.get('marp'));
    const { area } = whose;
    const who = await may[found.who](req, whose, values.kind);
    if (!area && !found.path.startsWith('/v1/marps') && found.who !== 'anyone') throw refuse(404, 'NO_MARP', 'This file server does not work for such a MARP.');
    const route = area ? area.routes[table.indexOf(found)] : found;
    if (values.kind !== undefined && !route.newKind && !area.kinds.get(values.kind)) throw refuse(404, 'NO_SUCH_KIND', 'MARP has not set up that kind of file.');
    if (values.path !== undefined) values.path = filePath(values.path);
    const answer = await route.run({ ...values, req, res, who, query: url.searchParams, mayWrite: (kind) => may.writer(req, whose, kind) });
    if (!res.headersSent && !res.destroyed) reply(res, answer?.status ?? (answer === undefined ? 204 : 200), answer?.status ? answer.body : answer);
  }

  const listener = (req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      let known = error;
      if (error instanceof MarpUnreachable) known = refuse(503, 'MARP_UNREACHABLE', 'MARP is not answering, so nobody can be checked.');
      else if (!(error instanceof StoreError)) { say(error); known = refuse(500, 'FAILED', 'Something went wrong on the file server.'); }
      // The sender of a refused upload gets a moment to read why, before the rest is cut off.
      if (!req.complete) res.once('finish', () => setTimeout(() => { if (!req.complete) req.destroy(); }, 2000).unref());
      reply(res, known.status, { error: { code: known.code, message: known.message, ...known.more } });
    });
  };

  const options = { requestTimeout: 0, headersTimeout: 30_000 }; // a large upload may take hours
  const server = tls ? https.createServer({ ...options, cert: readFileSync(tls.cert), key: readFileSync(tls.key) }, listener) : http.createServer(options, listener);
  server.timeout = 120_000; // with nothing at all moving, so a dead connection does not last for ever
  return server;
}
