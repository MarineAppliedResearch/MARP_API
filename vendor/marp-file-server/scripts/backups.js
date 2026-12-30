/**
 * Backups, by hand. MARP's admin page does the rest.
 *
 *   npm run backups                                   lists where they go, and how each is
 *   npm run backups -- check                          reads every copy and compares its sha256
 *   npm run backups -- restore                        puts back files the server no longer has
 *   npm run backups -- deleted                        lists what was deleted or replaced lately
 *   npm run backups -- restore-deleted <kind> <path>  puts back the last deleted or replaced one
 *
 * With several locations, add `--in <id>`. For a MARP other than the one that manages this
 * server, add `--marp <id>`: `npm run marps` lists them. The file server must be running.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/config.js';
import { LIST, readList } from '../src/copies.js';

const env = fileURLToPath(new URL('../.env', import.meta.url));

/** One request to the file server. */
function ask({ host, port, tls, dataDir, marp }, method, path, { body = null, headers = {} } = {}) {
  const client = tls ? https : http;
  const { key } = JSON.parse(readFileSync(join(dataDir, 'config', 'local-key.json'), 'utf8'));
  return new Promise((done, failed) => {
    // The key is only ever sent to this computer, so its certificate's name does not matter.
    const req = client.request({ host: ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host, port, method, path: `/v1${path}${marp ? `?marp=${marp}` : ''}`, rejectUnauthorized: false, headers: { 'x-marp-files-key': key, ...headers } }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      if (res.statusCode >= 300) return failed(new Error(JSON.parse(text || '{}').error?.message || `The file server answered ${res.statusCode}.`));
      return done(text ? JSON.parse(text) : null);
    });
    req.once('error', (error) => failed(new Error(`The file server is not answering (${error.code || error.message}).`)));
    if (body?.pipe) { body.once('error', (error) => req.destroy(error)); body.pipe(req); } else req.end(body);
  });
}

const sha256Of = async (path) => { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); };

async function each(list, work, atOnce = 8) {
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => { while (next < list.length) await work(list[next++]); }));
}

const line = (b) => `${b.id}  ${b.name}, in ${b.path || b.folder}\n          ${b.state}${b.reason ? `: ${b.reason}` : ''}. ${b.files} files, ${(b.bytes / 1024 ** 3).toFixed(1)} GB${b.waiting ? `, ${b.waiting} waiting` : ''}${b.missing ? `, ${b.missing} not on the server` : ''}.`;

export async function run(config, [command = 'list', kind, path], say = console.log) {
  const { backups } = await ask(config, 'GET', '/backups');
  if (command === 'list') {
    say(backups.length ? backups.map(line).join('\n') : 'There are none yet. They are chosen on MARP\'s admin page.');
    return { backups };
  }
  const mine = backups.filter((b) => (config.in ? b.id === config.in : b.path));
  if (mine.length !== 1 || !mine[0].path) throw new Error(mine.length > 1 ? 'There are several. Add --in and the id of one.' : 'There is no such backup.');
  const [{ id, path: dir }] = mine;

  if (command === 'restore') {
    let now = await ask(config, 'POST', `/backups/${id}/restore`);
    const of = () => now.backups.find((b) => b.id === id).restoring;
    while (of().going) { await sleep(500); now = await ask(config, 'GET', '/backups'); }
    const { done, failed, reason } = of();
    say(`${done} files put back, ${failed} failed${reason ? ` (${reason})` : ''}.`);
    return { restored: done, failed };
  }

  if (!existsSync(join(dir, LIST))) throw new Error(`There are no copies in ${dir}.`);
  const { copies, deleted } = readList(readFileSync(join(dir, LIST), 'utf8'));
  if (command === 'check') {
    const bad = [];
    await each([...copies.values()], async (copy) => {
      const file = join(dir, copy.file);
      if (!existsSync(file)) bad.push(`missing  ${copy.kind}/${copy.path}`);
      else if (await sha256Of(file) !== copy.sha256) bad.push(`damaged  ${copy.kind}/${copy.path}`);
    });
    for (const text of bad.sort()) say(text);
    say(`${copies.size - bad.length} of ${copies.size} copies are good.`);
    return { good: copies.size - bad.length, bad: bad.length };
  }
  if (command === 'deleted') {
    const still = deleted.filter((d) => existsSync(join(dir, d.aside)));
    for (const d of still) say(`${d.at}  ${d.replaced ? 'replaced' : 'deleted '}  ${d.kind} ${d.path}`);
    if (!still.length) say('Nothing was deleted or replaced lately.');
    return { deleted: still.length };
  }
  if (command === 'restore-deleted') {
    const last = deleted.filter((d) => d.kind === kind && d.path === path && existsSync(join(dir, d.aside))).at(-1);
    if (!last) throw new Error(`No deleted copy of ${kind} ${path} is left.`);
    await ask(config, 'PUT', `/files/${kind}/${path.split('/').map(encodeURIComponent).join('/')}`, {
      body: createReadStream(join(dir, last.aside)), headers: { 'content-length': last.size, 'content-type': last.type || 'application/octet-stream', 'x-marp-sha256': last.sha256 },
    });
    say(`${kind}/${path} is back, as it was before ${last.at}.`);
    return { restored: 1 };
  }
  throw new Error('Say list, check, restore, deleted or restore-deleted.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (existsSync(env)) process.loadEnvFile(env);
    const words = process.argv.slice(2);
    const option = (name) => { const at = words.indexOf(name); return at < 0 ? null : words.splice(at, 2)[1]; };
    const [marp, location] = [option('--marp'), option('--in')];
    const { bad, failed } = await run({ ...readConfig(), marp, in: location }, words);
    if (bad || failed) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
