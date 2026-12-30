/** Starts the storage engine, then the file server in front of it. `keeper.js` keeps it running. */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Areas } from './areas.js';
import { ownCertificate } from './certificate.js';
import { readConfig } from './config.js';
import { Engine } from './engine/process.js';
import { engineProgram } from './engine/release.js';
import { Store } from './engine/store.js';
import { Home } from './home.js';
import { CHANGE_VERSION } from './keeper.js';
import { writeWhole } from './kinds.js';
import { Log } from './log.js';
import { releaseOf } from './programs.js';
import { createFileServer } from './server.js';
import { Updates } from './updates.js';

const here = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** This server's own name, made once and kept with its files. */
function serverId(configDir) {
  const path = join(configDir, 'server.json');
  if (!existsSync(path)) writeWhole(path, { id: randomUUID() });
  return JSON.parse(readFileSync(path, 'utf8')).id;
}

/**
 * @param {object} config see `config.js`.
 * @param {{ready: () => void, answered: () => void, change: () => void}|null} [options.keeper] who started it, if a keeper did.
 */
export async function start(config, { say = console.log, keeper = null } = {}) {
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

  // How many are being answered, so that a change of version can wait for a quiet moment.
  let busy = 0;
  server.on('request', (req, res) => { busy += 1; res.once('close', () => { busy -= 1; }); });
  const quiet = async () => { for (let i = 0; i < 300 && busy; i += 1) await sleep(200); };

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
  keeper?.ready();
  const updates = new Updates({
    root: here(''), dataDir: config.dataDir, own: releaseOf(here('')), kept: Boolean(keeper), on: config.updates !== false, allowUntrustedCert: config.allowUntrustedCert, say,
    // MARP is told first, and then keeps its requests until the next version phones it.
    restart: async () => { await home.tell(); await quiet(); keeper.change(); },
  });
  home = new Home({
    updates, answered: () => keeper?.answered(),
    areas, config, about: parts, everyMs: config.phoneEveryMs, say,
    here: { port, secure: Boolean(tls), address: config.address ?? null, certificate: tls ? readFileSync(tls.cert, 'utf8') : null },
  });
  home.start();
  const first = areas.manager;
  return { server, engine, store, areas, home, usage: first?.usage, uploads: first?.uploads, backups: first?.backups, stop, port };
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
    let running = null;
    let ending = false;
    const end = async (code = 0) => {
      if (ending) return;
      ending = true;
      console.log('Stopping.');
      await running?.stop();
      process.exit(code);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => end());
    const kept = process.argv.includes('--kept');
    if (kept && !process.connected) process.exit(0);     // it was let go of before it got this far
    const tell = (state) => { if (process.connected) process.send({ state }); };
    if (kept) process.on('disconnect', () => end());     // however the keeper ended
    running = await start(config, { keeper: kept ? { ready: () => tell('ready'), answered: () => tell('answered'), change: () => end(CHANGE_VERSION) } : null });
    if (ending) { await running.stop(); process.exit(0); }
  } catch (error) {
    console.error(error.message);
    if (process.connected) process.send({ state: 'failed', message: error.message }, () => process.exit(1));
    else process.exit(1);
  }
}
