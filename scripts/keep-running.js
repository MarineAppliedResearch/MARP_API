/**
 * Keeps MARP running, so that nobody has to:
 *
 *   node scripts/keep-running.js [--log]
 *
 * It starts the database when .env says how (DB_START_COMMAND), then MARP, and starts MARP again
 * whenever it ends. `npm run service -- install` has this start with the computer.
 *
 * With `--log`, what MARP says goes to `storage/logs/marp.log`, which starts afresh when it is full.
 */

'use strict';

const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const PID_FILE = path.join(ROOT, 'storage', 'marp.pid.json');
const LONGEST_WAIT_MS = 60000;
const STEADY_MS = 60000;             // one that ran this long did not fail to start

class KeepRunning {
    /**
     * @param {string[]} options.server - What to run with Node: the program, and what it is given.
     * @param {() => boolean} [options.before] - Run each time first. MARP is not started when it fails.
     * @param {(text: string|Buffer) => void} options.write - Where what it prints goes.
     */
    constructor({ server, root = ROOT, before = () => true, write = (text) => process.stdout.write(text), waitMs = 1000 }) {
        Object.assign(this, { server, root, before, write, waitMs });
        this.stopping = false;
        this.child = null;
        this.wake = () => {};
    }

    say(text) { this.write(`${new Date().toISOString()} ${text}\n`); }

    async run() {
        let wait = this.waitMs;
        while (!this.stopping) {
            const began = Date.now();
            const why = this.before() ? await this.once() : 'the database did not start';
            if (this.stopping) return;
            if (Date.now() - began > STEADY_MS) wait = this.waitMs;
            this.say(`MARP is not running (${why}). Starting it again in ${Math.round(wait / 1000)} s.`);
            await new Promise((done) => { this.wake = done; setTimeout(done, wait); });
            wait = Math.min(wait * 2, LONGEST_WAIT_MS);
        }
    }

    once() {
        return new Promise((done) => {
            // It ends when this does, however this ends: see server.js.
            const child = spawn(process.execPath, this.server, { cwd: this.root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, env: { ...process.env, MARP_KEPT: 'yes' } });
            this.child = child;
            for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => this.write(text));
            const ended = (why) => { if (this.child === child) this.child = null; done(why); };
            child.once('error', (error) => ended(error.message));
            child.once('exit', (code, signal) => ended(`exit ${code ?? signal}`));
        });
    }

    async stop() {
        this.stopping = true;
        this.wake();
        const { child } = this;
        if (!child) return;
        const ended = new Promise((done) => { child.once('exit', done); });
        if (child.connected) child.disconnect();
        const slow = setTimeout(() => child.kill('SIGKILL'), 20000);
        await ended;
        clearTimeout(slow);
    }
}

/** What a process was started as, or null when there is none. */
function commandLine(pid) {
    try {
        if (process.platform !== 'win32') return fs.readFileSync(`/proc/${Number(pid)}/cmdline`, 'utf8');
        return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { encoding: 'utf8', windowsHide: true });
    } catch (error) { return null; }
}
/** The process that keeps this MARP running already, or null. */
function another() {
    try {
        const { pid } = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
        return pid !== process.pid && (commandLine(pid) || '').includes('keep-running.js') ? pid : null;
    } catch (error) { return null; }
}

async function main() {
    process.chdir(ROOT);
    fs.mkdirSync(path.join(ROOT, 'storage', 'logs'), { recursive: true });
    let write = (text) => process.stdout.write(text);
    if (process.argv.includes('--log')) {
        const { Log } = await import(pathToFileURL(path.join(ROOT, 'vendor', 'marp-file-server', 'src', 'log.js')).href);
        const log = new Log(path.join(ROOT, 'storage', 'logs', 'marp.log'));
        write = (text) => log.write(text);
    }
    const other = another();
    if (other) { console.log(`MARP is kept running already, by process ${other}.`); return; }
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid }));

    const database = path.join(ROOT, 'scripts', 'ensure-database.js');
    const keep = new KeepRunning({
        server: ['server.js'], write,
        before: () => {
            if (!fs.existsSync(database)) return true;
            const { status, stdout, stderr } = spawnSync(process.execPath, [database], { cwd: ROOT, windowsHide: true, timeout: 120000 });
            for (const text of [stdout, stderr]) if (text && text.length) write(text);
            return status === 0;
        },
    });
    let ending = false;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
        process.on(signal, async () => { if (ending) return; ending = true; await keep.stop(); fs.rmSync(PID_FILE, { force: true }); process.exit(0); });
    }
    await keep.run();
}

module.exports = { KeepRunning, PID_FILE };

if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
