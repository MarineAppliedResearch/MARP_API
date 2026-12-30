/**
 * Starts the storage engine, keeps it running, and stops it.
 *
 * The engine only ever listens on this computer. One of its internal ports gives write
 * permission to anyone who asks, so that is the protection rather than a detail.
 *
 * @module engine/process
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Log } from '../log.js';

const LOOPBACK = '127.0.0.1';
const PORTS = ['master', 'masterGrpc', 'volume', 'volumeGrpc', 'filer', 'filerGrpc', 's3', 's3Grpc'];
const run = promisify(execFile);

/** Each engine port, counted up from the first. */
export function enginePorts(first) {
  return Object.fromEntries(PORTS.map((name, i) => [name, first + i]));
}

/** The engine's command line. Tested, because a missing line here is a security hole. */
export function engineArgs({ ports, filesDir, s3Config, minFreeBytes, tuning = {} }) {
  return [
    'server',
    `-ip=${LOOPBACK}`,
    `-ip.bind=${LOOPBACK}`,
    `-dir=${filesDir}`,
    '-master.telemetry=false',
    `-master.telemetry.url=http://${LOOPBACK}:1/off`, // so that a changed default still reaches nobody
    `-master.port=${ports.master}`,
    `-master.port.grpc=${ports.masterGrpc}`,
    '-master.volumeSizeLimitMB=1024',
    // It elects a leader even when alone. The default wait makes every restart take 30 seconds.
    '-master.electionTimeout=1s',
    '-master.heartbeatInterval=200ms',
    `-volume.port=${ports.volume}`,
    `-volume.port.grpc=${ports.volumeGrpc}`,
    // Left to itself (0) it counts every part-full volume as a whole gigabyte, and refuses new
    // ones on a disk with room. The free space below is what protects the disk.
    `-volume.max=${tuning.maxVolumes ?? 100_000}`,
    `-volume.minFreeSpace=${Math.max(1, Math.round(minFreeBytes / 1024 ** 3))}GiB`,
    '-filer',
    `-filer.port=${ports.filer}`,
    `-filer.port.grpc=${ports.filerGrpc}`,
    '-s3',
    `-s3.port=${ports.s3}`,
    `-s3.port.grpc=${ports.s3Grpc}`,
    '-s3.port.iceberg=0',
    '-s3.port.lance=0',
    `-s3.config=${s3Config}`,
  ];
}

/** The engine's own passwords, made once and kept with the files they protect. */
export function engineSecrets(configDir) {
  const path = join(configDir, 'engine-keys.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  const secrets = Object.fromEntries(['accessKey', 'secretKey', 'volumeWrite', 'volumeRead', 'filerWrite', 'filerRead']
    .map((name) => [name, randomBytes(name === 'accessKey' ? 10 : 32).toString('hex')]));
  writeFileSync(path, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  return secrets;
}

function writeEngineConfig(configDir, secrets) {
  const signing = (section, key) => `[${section}]\nkey = "${key}"\nexpires_after_seconds = 10\n`;
  writeFileSync(join(configDir, 'security.toml'), [
    '[access]\nui = false\n',
    '[filer.expose_directory_metadata]\nenabled = false\n',
    signing('jwt.signing', secrets.volumeWrite),
    signing('jwt.signing.read', secrets.volumeRead),
    signing('jwt.filer_signing', secrets.filerWrite),
    signing('jwt.filer_signing.read', secrets.filerRead),
  ].join('\n'), { mode: 0o600 });
  // By default each kind of file claims seven volumes at once, which fills a small disk.
  // Its own maintenance would also turn full volumes into a form that cannot give space back.
  writeFileSync(join(configDir, 'master.toml'), `[master.volume_growth]
copy_1 = 1

[master.maintenance]
scripts = """
  lock
  volume.deleteEmpty -quietFor=24h -apply
  s3.clean.uploads -timeAgo=24h
  unlock
"""
`);
  const path = join(configDir, 'engine-s3.json');
  writeFileSync(path, JSON.stringify({
    identities: [{
      name: 'marp-file-server',
      credentials: [{ accessKey: secrets.accessKey, secretKey: secrets.secretKey }],
      actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
    }],
  }), { mode: 0o600 });
  return path;
}

/** A process's command line, or null when it is not running. */
export async function commandLine(pid) {
  try {
    if (process.platform !== 'win32') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ') || null;
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { windowsHide: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function portIsFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(port, LOOPBACK, () => probe.close(() => done(true)));
  });
}

export class Engine {
  /**
   * @param {object} options
   * @param {string} options.program the engine program.
   * @param {string} options.dataDir where files, settings and logs go.
   * @param {number} options.firstPort the first of the eight ports.
   * @param {number} options.minFreeBytes disk space the engine must leave.
   * @param {object} [options.tuning] `maxVolumes` and `reclaimSeconds`, for tests.
   * @param {(signal: AbortSignal) => Promise<void>} options.ready resolves once the engine can store.
   */
  constructor({ program, dataDir, firstPort, minFreeBytes, tuning, ready, say = console.log }) {
    Object.assign(this, { program, dataDir, minFreeBytes, tuning, ready, say });
    this.ports = enginePorts(firstPort);
    this.configDir = join(dataDir, 'config');
    this.filesDir = join(dataDir, 'files');
    this.runFile = join(dataDir, 'running.json');
    mkdirSync(this.configDir, { recursive: true });
    mkdirSync(this.filesDir, { recursive: true });
    this.secrets = engineSecrets(this.configDir);
    this.state = 'stopped';
    this.restarts = 0;
    this.stopping = false;
  }

  async start() {
    await this.#clearLeftover();
    for (const [name, port] of Object.entries(this.ports)) {
      if (!await portIsFree(port)) throw new Error(`Port ${port} (engine ${name}) is in use. Set MARP_FILES_ENGINE_PORT to another number.`);
    }
    this.s3Config = writeEngineConfig(this.configDir, this.secrets);
    this.log = new Log(join(this.dataDir, 'engine.log'));
    await this.#launch();
  }

  /** Stops an engine whose server was killed, and refuses to share a folder with a live one. */
  async #clearLeftover() {
    if (!existsSync(this.runFile)) return;
    let was;
    try { was = JSON.parse(readFileSync(this.runFile, 'utf8')); } catch { rmSync(this.runFile, { force: true }); return; }
    // The number may since have gone to something else, even to another Node program.
    if (was.server !== process.pid && was.script && (await commandLine(was.server) || '').includes(was.script)) {
      throw new Error(`Another file server (process ${was.server}) is using ${this.dataDir}. If it is not, delete ${this.runFile}.`);
    }
    // Matched on its folder too, since the number may since have gone to something else.
    if ((await commandLine(was.engine) || '').includes(`-dir=${this.filesDir}`)) {
      this.say('Stopping a storage engine left running by an earlier start.');
      process.kill(was.engine, 'SIGKILL');
      for (let i = 0; i < 50 && !await portIsFree(this.ports.s3); i += 1) await sleep(200);
    }
    rmSync(this.runFile, { force: true });
  }

  async #launch() {
    this.state = 'starting';
    const args = engineArgs({ ports: this.ports, filesDir: this.filesDir, s3Config: this.s3Config, minFreeBytes: this.minFreeBytes, tuning: this.tuning });
    // It reads security.toml from the folder it runs in.
    const child = spawn(this.program, args, { cwd: this.configDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    child.stdout.pipe(this.log, { end: false });
    child.stderr.pipe(this.log, { end: false });
    const ended = new Promise((done) => {
      child.once('error', (error) => done(error.message));
      child.once('exit', (code, signal) => done(`exit ${code ?? signal}`));
    });
    this.ended = ended;
    if (child.pid) writeFileSync(this.runFile, JSON.stringify({ server: process.pid, script: basename(process.argv[1] || ''), engine: child.pid }));

    const waiting = new AbortController();
    const outcome = await Promise.race([this.ready(waiting.signal).then(() => 'ready'), ended]);
    waiting.abort();
    if (outcome !== 'ready') {
      this.state = 'stopped';
      throw new Error(`The storage engine did not start (${outcome}). See ${join(this.dataDir, 'engine.log')}.`);
    }
    this.state = 'running';
    // It is meant to do this by itself, and in our tests it did not.
    const reclaiming = setInterval(() => this.reclaim().catch((error) => this.say(`Could not take back disk space: ${error.message}`)), (this.tuning?.reclaimSeconds ?? 300) * 1000);
    ended.then(() => clearInterval(reclaiming));
    ended.then((why) => { if (!this.stopping) this.#restart(why); });
  }

  /** Takes back the disk space of deleted files, wherever a tenth or more of a volume is waste. */
  async reclaim() {
    const res = await fetch(`http://${LOOPBACK}:${this.ports.master}/vol/vacuum?garbageThreshold=0.1`);
    await res.arrayBuffer();
    if (!res.ok && res.status !== 409) throw new Error(`status ${res.status}`); // 409: still busy with the last one
  }

  async #restart(why) {
    this.state = 'restarting';
    for (let wait = 1000; !this.stopping; wait = Math.min(wait * 2, 30_000)) {
      this.say(`The storage engine stopped (${why}). Starting it again.`);
      this.restarts += 1;
      try { await this.#launch(); return; } catch (error) { why = error.message; if (!this.stopping) this.state = 'restarting'; }
      await sleep(wait);
    }
  }

  async stop() {
    this.stopping = true;
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      const slow = setTimeout(() => this.child.kill('SIGKILL'), 15_000);
      await this.ended;
      clearTimeout(slow);
    }
    this.state = 'stopped';
    // Without a child the file belongs to whichever server refused this one its folder.
    if (this.child) rmSync(this.runFile, { force: true });
    if (this.log) await new Promise((done) => this.log.end(done));
  }
}
