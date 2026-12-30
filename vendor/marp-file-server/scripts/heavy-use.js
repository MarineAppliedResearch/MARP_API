/**
 * Stores a folder of real files under a shared limit while others keep looking at some of
 * them, and checks that every file is accounted for. Not a test: it takes a minute or more.
 *
 *   node scripts/heavy-use.js <folder> [how many] [limit in MB]
 *
 * The folder is only read. Everything goes into a throwaway server.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { basename, join } from 'node:path';
import { start } from '../src/main.js';
import { fakeMarp, KEY, newFolder, removeFolder, testConfig } from '../test/support/run.js';

const [folder, howMany = 50_000, limitMb = 300] = process.argv.slice(2);
const MB = 1024 * 1024;
const names = [];
const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { if (names.length >= Number(howMany)) return; if (e.isDirectory()) walk(join(dir, e.name)); else names.push(join(dir, e.name)); } };
walk(folder);

const marp = await fakeMarp();
const dataDir = newFolder();
const settings = await testConfig(dataDir, marp.url);
const server = await start({ ...settings, viewGapMs: 1000, engineTuning: { reclaimSeconds: 10 } }, { say: (text) => console.log(`  server: ${text}`) });
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const call = (method, path, body) => new Promise((done, failed) => {
  const began = performance.now();
  http.request({ agent, port: server.port, method, path: `/v1${path}`, headers: { 'x-marp-files-key': KEY, ...(body ? { 'content-length': body.length } : {}) } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done({ status: res.statusCode, body: Buffer.concat(chunks), ms: performance.now() - began }));
  }).on('error', failed).end(body);
});
const ask = async (method, path, value) => JSON.parse((await call(method, path, value && Buffer.from(JSON.stringify(value)))).body);

for (const kind of ['full-frames', 'thumbnails']) await ask('PUT', `/kinds/${kind}`, { workersMayWrite: false, keep: false, removeFirst: 'least-viewed' });
await ask('PUT', '/limits/pictures', { kinds: ['full-frames', 'thumbnails'], maxBytes: limitMb * MB, takeFrom: 'oldest-of-all' });

const kindOf = (i) => (i % 10 ? 'thumbnails' : 'full-frames');
const sizeOf = (dir, wanted = /./) => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => { try { return n + (e.isDirectory() ? sizeOf(join(dir, e.name), wanted) : wanted.test(e.name) ? statSync(join(dir, e.name)).size : 0); } catch { return n; } }, 0);
const began = performance.now();
const stored = [];
const fetched = [];
const isIn = new Set();
let next = 0; let bytes = 0; let most = 0; let wrong = 0; let lost = 0; let busy = true;
const files = join(dataDir, 'files');
const mb = (n) => (n / MB).toFixed(0).padStart(5);
const show = async () => {
  const [limit] = (await ask('GET', '/limits')).limits;
  most = Math.max(most, limit.bytes);
  console.log(`${((performance.now() - began) / 1000).toFixed(0).padStart(4)} s  stored ${String(next).padStart(6)}  using ${mb(limit.bytes)} MB  on disk ${mb(sizeOf(files))} MB, of which pictures ${mb(sizeOf(files, /^marp-.*\.dat$/))}  memory ${mb(process.memoryUsage().rss)} MB`);
};
const timer = setInterval(() => show().catch(() => {}), 5000);

const watched = Array.from({ length: 300 }, (_, i) => i);
await Promise.all([
  ...Array.from({ length: 32 }, async () => {
    while (next < names.length) {
      const i = next++;
      const body = readFileSync(names[i]);
      bytes += body.length;
      const res = await call('PUT', `/files/${kindOf(i)}/${basename(names[i])}`, body);
      if (res.status !== 201) wrong += 1;
      isIn.add(i);
      stored.push(res.ms);
    }
    busy = false;
  }),
  ...Array.from({ length: 8 }, async () => {
    while (busy) {
      const i = watched[Math.floor(Math.random() * watched.length)];
      if (!isIn.has(i)) { await new Promise((d) => setTimeout(d, 20)); continue; }
      const res = await call('GET', `/files/${kindOf(i)}/${basename(names[i])}`);
      if (res.status === 404) lost += 1; else if (!res.body.equals(readFileSync(names[i]))) wrong += 1;
      fetched.push(res.ms);
    }
  }),
]);
clearInterval(timer);
const seconds = (performance.now() - began) / 1000;
const at = (list, part) => list.sort((a, b) => a - b)[Math.floor(list.length * part)].toFixed(1);
await show();
console.log(`Stored ${names.length} files (${mb(bytes).trim()} MB) at ${(names.length / seconds).toFixed(0)} a second. Typical ${at(stored, 0.5)} ms, slowest 1% over ${at(stored, 0.99)} ms.`);
console.log(`Fetched ${fetched.length} meanwhile. Typical ${at(fetched, 0.5)} ms, slowest 1% over ${at(fetched, 0.99)} ms.`);

await new Promise((done) => setTimeout(done, 1500)); // whatever is being removed
let told = 0;
for (let after = 0, more = true; more;) { const page = await ask('GET', `/removals?after=${after}&limit=10000`); told += page.removed.length; after = page.last; more = page.more; if (!page.complete) wrong += 1; }
const have = (await ask('GET', '/kinds')).kinds.reduce((n, k) => n + k.files, 0);
console.log(`Kept ${have} and told MARP of ${told} removed: ${have + told} of ${names.length}. Most ever used ${mb(most).trim()} of ${limitMb} MB. Wrong answers ${wrong}. Pictures people kept looking at that went: ${lost}.`);

const again = performance.now();
await server.stop();
const second = await start({ ...settings, enginePort: settings.enginePort }, { say: () => {} });
console.log(`Restarted with ${second.usage.of('thumbnails').files + second.usage.of('full-frames').files} files in ${((performance.now() - again) / 1000).toFixed(1)} s.`);
await second.stop();
agent.destroy(); marp.close();
await removeFolder(dataDir);
process.exit(wrong || lost || have + told !== names.length ? 1 : 0);
