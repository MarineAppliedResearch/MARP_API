/**
 * `npm run speed`: what it costs to go through this server rather than straight to its engine.
 *
 * Uses made-up pictures and a throwaway folder. A measurement, not a test.
 */

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { runServer } from '../test/support/run.js';

const PICTURES = 5000;
const pictures = Array.from({ length: 200 }, () => randomBytes(4000 + Math.floor(Math.random() * 16_000)));
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const s = await runServer();

async function measure(label, atOnce, count, one) {
  const times = [];
  let next = 0;
  const began = performance.now();
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < count) { const i = next; next += 1; const t = performance.now(); await one(i); times.push(performance.now() - t); }
  }));
  const seconds = (performance.now() - began) / 1000;
  times.sort((a, b) => a - b);
  console.log(`${label.padEnd(34)} ${String(Math.round(count / seconds)).padStart(6)} a second   typical ${times[count >> 1].toFixed(1)} ms   slowest 1% ${times[Math.floor(count * 0.99)].toFixed(1)} ms`);
}

const ask = (method, path, headers, body) => new Promise((done, failed) => {
  const req = http.request(s.base + path, { method, agent, headers: { ...headers, ...(body ? { 'content-length': body.length } : {}) } }, (res) => {
    res.on('data', () => {}); res.on('end', () => (res.statusCode < 300 ? done() : failed(new Error(`status ${res.statusCode}`))));
  });
  req.on('error', failed); req.end(body);
});
const path = (i) => `ab/${i % PICTURES}.jpg`;
const direct = async (i) => { for await (const _ of (await s.store.get('pictures', path(i))).stream); };
const through = (i) => ask('GET', `/v1/files/pictures/${path(i)}`, { cookie: 'session=person' });

try {
  await s.call('marp', 'PUT', '/v1/kinds/pictures', { body: '{"workersMayWrite":false}' });
  const key = { 'x-marp-files-key': 'test-key-'.repeat(5) };
  await measure('store, through this server', 32, PICTURES, (i) => ask('PUT', `/v1/files/pictures/${path(i)}`, key, pictures[i % 200]));
  await measure('store, straight to the engine', 32, PICTURES, (i) => s.store.put('pictures', `d/${path(i)}`, [pictures[i % 200]], { size: pictures[i % 200].length, sha256: null, type: 'image/jpeg' }));
  for (let round = 0; round < 2; round += 1) {
    await measure('fetch, straight to the engine', 32, 20_000, direct);
    await measure('fetch, through this server', 32, 20_000, through);
  }
  await measure('a page of 60, through this server', 6, 60, through);
} finally {
  agent.destroy();
  await s.end();
}
