/** `npm start`: starts the storage engine, then the file server in front of it. */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Areas } from './areas.js';
import { ownCertificate } from './certificate.js';
import { readConfig } from './config.js';
import { Engine } from './engine/process.js';
import { engineProgram } from './engine/release.js';
import { Store } from './engine/store.js';
import { Home } from './home.js';
import { writeWhole } from './kinds.js';
import { Log } from './log.js';
import { createFileServer } from './server.js';

const here = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** This server's own name, made once and kept with its files. */
function serverId(configDir) {
  const path = join(configDir, 'server.json');
  if (!existsSync(path)) writeWhole(path, { id: randomUUID() });
  return JSON.parse(readFileSync(path, 'utf8')).id;
}

export async function start(config, { say = console.log } = {}) {
  const program = await engineProgram(config.engineDir ?? here('engine'), say);

  let store;
  const engine = new Engine({
    program, say, dataDir: config.dataDir, firstPort: config.enginePort, minFreeBytes: config.minFreeBytes, tuning: config.engineTuning,
    ready: (signal) => store.waitUntilReady({ signal }),
  });
  store = new Store({ port: engine.ports.s3, ...engine.secrets });

  const { configDir } = engine;
  const id = serverId(configDir);
  const { version } = JSON.parse(readFileSync(here('package.json'), 'utf8'));
  const tls = config.tls === 'own' ? ownCertificate(configDir) : config.tls;
  const parts = { engine, id, version, startedAt: new Date().toISOString() };
  const areas = new Areas({ store, configDir, config, parts, say });
  const server = createFileServer({ areas, parts, version, tls, say });

  let saving;
  let home;
  const stop = async () => {
    clearInterval(saving);
    home?.stop();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    await areas.close();
    store.close();
    await engine.stop();
    await areas.settled();
  };
  try {
    await engine.start();
    await areas.start();
    saving = setInterval(() => areas.saveViews().catch((error) => say(`Could not save what was viewed: ${error.message}`)), 60_000);
    await new Promise((done, failed) => { server.once('error', failed); server.listen(config.port, config.host, done); });
  } catch (error) {
    await stop();
    throw error;
  }
  const { address, port } = server.address();
  say(`MARP File Server is ready at ${tls ? 'https' : 'http'}://${address}:${port}`);
  home = new Home({
    areas, config, about: parts, everyMs: config.phoneEveryMs, say,
    here: { port, secure: Boolean(tls), address: config.address ?? null, certificate: tls ? readFileSync(tls.cert, 'utf8') : null },
  });
  home.start();
  const first = areas.manager;
  return { server, engine, store, areas, home, usage: first?.usage, uploads: first?.uploads, copies: first?.copies, stop, port };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (existsSync(here('.env'))) process.loadEnvFile(here('.env'));
    // As a service there is no window to print in.
    const config = readConfig();
    if (process.argv.includes('--log')) {
      mkdirSync(config.dataDir, { recursive: true });
      const log = new Log(join(config.dataDir, 'server.log'));
      for (const name of ['log', 'error']) console[name] = (...text) => log.say(text.map((t) => (t instanceof Error ? t.stack : String(t))).join(' '));
    }
    const running = await start(config);
    let ending = false;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
      process.on(signal, async () => { if (ending) return; ending = true; console.log('Stopping.'); await running.stop(); process.exit(0); });
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
