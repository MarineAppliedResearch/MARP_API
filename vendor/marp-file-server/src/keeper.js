/**
 * Keeps the file server running, so that nobody has to:
 *
 *   node src/keeper.js [--log]
 *
 * It starts the file server, starts it again whenever it ends, and changes to a newer version when
 * one has come from MARP. **A new version is on trial** until it has started and MARP has
 * answered it. If it does not get that far, the one before it runs again.
 *
 * **To stop it, make a file called `stop` in the data folder.** Everything is then finished first.
 * Windows has no other way to ask a program to end, only ways to cut it off.
 *
 * It does as little as possible, because it is the one part that an update does not replace.
 *
 * @module keeper
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.js';
import { commandLine } from './engine/process.js';
import { writeWhole } from './kinds.js';
import { Log } from './log.js';
import { choose, goBack, keep, programsDir } from './programs.js';

/** What the file server ends with to be started again at once, as a newer version. */
export const CHANGE_VERSION = 75;

const LONGEST_WAIT_MS = 60_000;

export class Keeper {
  /**
   * @param {object} options
   * @param {string} options.root where the program was installed.
   * @param {number} [options.startMs] how long a new version has to start. It may have to unpack its engine.
   * @param {number} [options.answerMs] how long it then has to be answered by MARP.
   */
  constructor({ root, dataDir, args = [], env = process.env, say = console.log, startMs = 180_000, answerMs = 600_000, waitMs = 1000, steadyMs = 60_000 }) {
    Object.assign(this, { root, dataDir, args, env, say, startMs, answerMs, waitMs, steadyMs });
    this.stopping = false;
    this.child = null;
  }

  async run() {
    let wait = this.waitMs;
    while (!this.stopping) {
      const program = choose(this);
      const began = Date.now();
      const { code, proven, reason } = await this.#once(program);
      if (this.stopping) break;
      if (program.trying && !proven) {
        this.say(`Version ${program.commit.slice(0, 9)} did not work (${reason}). Going back to the one before it.`);
        goBack(this.dataDir, reason);
        continue;
      }
      if (code === CHANGE_VERSION) continue;
      if (Date.now() - began > this.steadyMs) wait = this.waitMs;
      this.say(`The file server ended (${reason}). Starting it again in ${Math.round(wait / 1000)} s.`);
      this.pause = new AbortController();
      await sleep(wait, null, { signal: this.pause.signal }).catch(() => {});
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    }
  }

  /** Runs one program until it ends. */
  #once(program) {
    return new Promise((done) => {
      const own = program.folder === this.root;
      const child = spawn(process.execPath, [join(program.folder, 'src', 'main.js'), '--kept', ...this.args], {
        cwd: this.root, stdio: ['ignore', 'inherit', 'pipe', 'ipc'], windowsHide: true,
        // Its engine is unpacked where every version finds it, and not into a folder that goes.
        env: { ...this.env, ...(own ? {} : { MARP_FILES_ENGINE_DIR: join(programsDir(this.dataDir), 'engine') }) },
      });
      this.child = child;
      let proven = false;
      let reason = null;
      let timer = null;
      const within = (ms, why) => { clearTimeout(timer); timer = setTimeout(() => { reason = why; this.#end(child); }, ms); };
      if (program.trying) within(this.startMs, 'it did not start in time');
      let last = '';
      child.stderr.on('data', (text) => { last = `${last}${text}`.slice(-2000); if (!this.args.includes('--log')) process.stderr.write(text); });
      child.on('message', ({ state, message }) => {
        if (state === 'failed') reason = message;
        if (!program.trying || proven) return;
        if (state === 'ready') within(this.answerMs, 'it started, but MARP did not answer it');
        if (state === 'answered') { proven = true; clearTimeout(timer); keep(this.dataDir); this.say(`Version ${program.commit.slice(0, 9)} works.`); }
      });
      const ended = (code, why) => {
        clearTimeout(timer);
        if (this.child === child) this.child = null;
        done({ code, proven, reason: reason ?? (last.trim().split('\n').find((l) => /Error/.test(l)) || why) });
      };
      child.once('error', (error) => ended(null, error.message));
      // Not `close`, which never comes once it has been let go of. Its last words may still be on the way.
      child.once('exit', (code, signal) => setTimeout(() => ended(code, `exit ${code ?? signal}`), 100));
    });
  }

  /** It stops by itself when this lets go of it. It is given time for that. */
  #end(child) {
    if (child.connected) child.disconnect();
    setTimeout(() => child.kill('SIGKILL'), 80_000).unref();
  }

  async stop() {
    this.stopping = true;
    this.pause?.abort();
    const { child } = this;
    if (!child) return;
    const ended = new Promise((done) => child.once('exit', done));
    this.#end(child);
    await ended;
  }
}

/** Whether a keeper is looking after this data folder already. */
async function another(file) {
  if (!existsSync(file)) return null;
  try {
    const { pid } = JSON.parse(readFileSync(file, 'utf8'));
    return pid !== process.pid && (await commandLine(pid) || '').includes('keeper.js') ? pid : null;
  } catch { return null; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
  try {
    process.chdir(root);                     // which is where a data folder like ./data is meant from
    if (existsSync('.env')) process.loadEnvFile('.env');
    const { dataDir } = readConfig();
    mkdirSync(dataDir, { recursive: true });
    const args = process.argv.includes('--log') ? ['--log'] : [];
    if (args.length) {
      const log = new Log(join(dataDir, 'keeper.log'));
      for (const name of ['log', 'error']) console[name] = (...text) => log.say(text.map((t) => (t instanceof Error ? t.stack : String(t))).join(' '));
    }
    const file = join(dataDir, 'keeper.json');
    const other = await another(file);
    if (other) { console.log(`The file server is looked after already, by process ${other}.`); process.exit(0); }
    writeWhole(file, { pid: process.pid });

    const keeper = new Keeper({ root, dataDir, args });
    const asked = join(dataDir, 'stop');
    rmSync(asked, { force: true });
    let ending = false;
    const end = async () => {
      if (ending) return;
      ending = true;
      await keeper.stop();
      for (const done of [file, asked]) rmSync(done, { force: true });
      process.exit(0);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, end);
    setInterval(() => { if (existsSync(asked)) end(); }, 1000);
    await keeper.run();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
