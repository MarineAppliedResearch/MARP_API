/**
 * Second copies, by hand:
 *
 *   npm run copies -- check                          reads every copy and compares its sha256
 *   npm run copies -- restore [kind]                 puts back files the server no longer has
 *   npm run copies -- deleted                        lists what was deleted or replaced lately
 *   npm run copies -- restore-deleted kind path      puts back the last deleted or replaced one
 *   npm run copies -- adopt                          gives the folder to this server, after a rebuild
 *
 * For a MARP other than the first, add `--marp <id>`: `npm run marps` lists them.
 *
 * The file server must be running for all but `check` and `deleted`. A file it has is never
 * replaced, except by `restore-deleted`, which names one.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIST, MARKER, readList } from '../src/copies.js';
import { readConfig } from '../src/config.js';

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

export async function run(config, [command, kind, path], say = console.log) {
  const dir = config.copyDir && config.marp ? join(config.copyDir, '_marps', config.marp) : config.copyDir;
  if (!dir) throw new Error('MARP_FILES_COPY_DIR is not set, so there are no second copies.');
  if (!existsSync(join(dir, LIST))) throw new Error(`There are no copies in ${dir}.`);
  const { copies, deleted } = readList(readFileSync(join(dir, LIST), 'utf8'));
  const send = (copy, file) => ask(config, 'PUT', `/files/${copy.kind}/${copy.path.split('/').map(encodeURIComponent).join('/')}`, {
    body: createReadStream(join(dir, file)), headers: { 'content-length': copy.size, 'content-type': copy.type || 'application/octet-stream', 'x-marp-sha256': copy.sha256 },
  });

  if (command === 'check') {
    const bad = [];
    await each([...copies.values()], async (copy) => {
      const file = join(dir, copy.file);
      if (!existsSync(file)) bad.push(`missing  ${copy.kind}/${copy.path}`);
      else if (await sha256Of(file) !== copy.sha256) bad.push(`damaged  ${copy.kind}/${copy.path}`);
    });
    for (const line of bad.sort()) say(line);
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
    await send(last, last.aside);
    say(`${kind}/${path} is back, as it was before ${last.at}.`);
    return { restored: 1 };
  }
  if (command === 'restore') {
    const { kinds } = await ask(config, 'GET', '/kinds');
    const wanted = [...copies.values()].filter((c) => !kind || c.kind === kind);
    const missing = [];
    for (const name of new Set(wanted.map((c) => c.kind))) {
      // On a rebuilt server MARP may not have been back yet to set the kinds up.
      if (!kinds.some((k) => k.name === name)) await ask(config, 'PUT', `/kinds/${name}`, { body: JSON.stringify({ workersMayWrite: false, keep: true }) });
      const mine = wanted.filter((c) => c.kind === name);
      for (let i = 0; i < mine.length; i += 10_000) {
        const some = mine.slice(i, i + 10_000);
        const gone = new Set((await ask(config, 'POST', `/check/${name}`, { body: JSON.stringify({ paths: some.map((c) => c.path) }) })).missing);
        missing.push(...some.filter((c) => gone.has(c.path)));
      }
    }
    let failed = 0;
    await each(missing, async (copy) => { try { await send(copy, copy.file); } catch (error) { failed += 1; say(`${copy.kind}/${copy.path}: ${error.message}`); } });
    say(`${wanted.length} copies looked at. ${missing.length - failed} files put back, ${failed} failed, ${wanted.length - missing.length} were there already.`);
    return { restored: missing.length - failed, failed };
  }
  if (command === 'adopt') {
    const { id } = await ask(config, 'GET', '/status');
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8'));
    writeFileSync(join(dir, MARKER), JSON.stringify({ ...marker, server: config.marp ? `${id} ${config.marp}` : id }, null, 2));
    say('This server uses that folder now. Copying carries on within a minute.');
    return { adopted: true };
  }
  throw new Error('Say check, restore, deleted, restore-deleted or adopt.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (existsSync(env)) process.loadEnvFile(env);
    const words = process.argv.slice(2);
    const at = words.indexOf('--marp');
    const [, marp = null] = at < 0 ? [] : words.splice(at, 2);
    const { bad, failed } = await run({ ...readConfig(), marp }, words);
    if (bad || failed) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
