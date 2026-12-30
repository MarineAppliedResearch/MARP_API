/**
 * MARP's own file server: the same program as any other, run by MARP itself (MARP#40).
 *
 * This only starts, watches and stops it. When it is used is decided in `standby.js`. It
 * listens to this computer only, keeps its files in `storage/files`, and stops when MARP does.
 *
 * Its port and key are in a file beside its files, not in the database, because they are about
 * this computer. Scripts and other MARP processes here find it by that file.
 *
 * @module service/file-servers/built-in
 */

'use strict';

const { fork } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const setting = (name) => String(process.env[name] || '').trim();
const folder = () => path.resolve(REPO_ROOT, setting('MARP_FILES_BUILT_IN_DIR') || path.join('storage', 'files'));
const placeFile = () => path.join(folder(), 'built-in.json');
const LONGEST_WAIT_MS = 60000;
const PATIENCE_MS = 30000;           // how long a request waits for it to start
const LEAST_FREE_GB = '5';

/** Where its program is, or why it cannot be run. */
function program() {
    if (['no', 'off', 'false'].includes(setting('MARP_FILES_BUILT_IN').toLowerCase())) return { reason: 'It is turned off in .env.' };
    if (!['win32-x64', 'linux-x64'].includes(`${process.platform}-${process.arch}`)) return { reason: 'It does not run on this kind of computer.' };
    try {
        const dir = setting('MARP_FILES_PROGRAM') ? path.resolve(REPO_ROOT, setting('MARP_FILES_PROGRAM')) : path.dirname(require.resolve('marp-file-server/package.json'));
        const file = path.join(dir, 'src', 'part.js');
        return fs.existsSync(file) ? { file } : { reason: 'Its program is not installed.' };
    } catch (error) { return { reason: 'Its program is not installed.' }; }
}

/** Where it is and the key it knows MARP by, or null when it has never run here. */
function connection() {
    if (!program().file) return null;
    try {
        const { port, key } = JSON.parse(fs.readFileSync(placeFile(), 'utf8'));
        return { url: `http://127.0.0.1:${port}`, key };
    } catch (error) { return null; }
}

/** A port and the eight after it that nothing is using, the last ones again when they are free. */
async function sparePorts(last) {
    const free = (port) => new Promise((done) => {
        const server = net.createServer().once('error', () => done(false)).listen(port, '127.0.0.1', () => server.close(() => done(true)));
    });
    for (let first = last || 0, tries = 0; tries < 200; tries += 1) {
        if (first && (await Promise.all(Array.from({ length: 9 }, (_, i) => free(first + i)))).every(Boolean)) return first;
        first = 20000 + crypto.randomInt(900) * 10;
    }
    throw new Error('There are no free ports for it.');
}

let child = null;
let wanted = false;
let state = 'off';                   // off, installing, starting, running, failed
let problem = null;
let wait = 1000;
let retry = null;
let listeners = [];
let expected = false;                // MARP has just started, and is about to start it

function now(next, why = null) {
    state = next;
    problem = why;
    if (next === 'running' || next === 'failed') { const told = listeners; listeners = []; told.forEach((tell) => tell()); }
}

async function launch() {
    now('starting');
    const dir = folder();
    fs.mkdirSync(dir, { recursive: true });
    let last = {};
    try { last = JSON.parse(fs.readFileSync(placeFile(), 'utf8')); } catch (error) { /* the first time */ }
    const port = await sparePorts(last.port);
    const key = last.key || crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(`${placeFile()}.new`, JSON.stringify({ port, key }), { mode: 0o600 });
    fs.renameSync(`${placeFile()}.new`, placeFile());

    // Raw files have always had a second copy here when a folder for it is set.
    const backup = setting('POSITIONAL_BACKUP_DIR') && path.resolve(REPO_ROOT, setting('POSITIONAL_BACKUP_DIR'));
    const copies = backup && fs.existsSync(backup) ? path.join(backup, 'file-server') : '';
    if (copies) fs.mkdirSync(copies, { recursive: true });

    const mine = fork(program().file, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    child = mine;
    for (const stream of [mine.stdout, mine.stderr]) stream.on('data', (text) => { for (const line of String(text).split('\n')) if (line.trim()) console.log(`Built-in file server: ${line.trim()}`); });
    mine.on('message', (message) => {
        if (message.state === 'installing') now('installing');
        if (message.state === 'ready') { wait = 1000; now('running'); }
        if (message.state === 'failed') now('failed', message.message);
    });
    mine.on('error', (error) => now('failed', error.message));
    mine.on('exit', () => {
        if (child !== mine) return;
        child = null;
        if (!wanted) return now('off');
        now('failed', problem || 'It stopped.');
        return again();
    });
    mine.send({
        engineDir: path.join(REPO_ROOT, 'storage', 'file-engine'),
        settings: {
            MARP_URL: `http://127.0.0.1:${setting('PORT') || 3000}`, MARP_FILES_KEY: key, MARP_FILES_NAME: 'This MARP',
            MARP_FILES_DATA: dir, MARP_FILES_PORT: String(port), MARP_FILES_ENGINE_PORT: String(port + 1), MARP_FILES_COPY_DIR: copies,
            MARP_FILES_MIN_FREE_GB: setting('MARP_FILES_MIN_FREE_GB') || LEAST_FREE_GB,
        },
    });
}

/** An earlier one may still be stopping, a download may have failed: each try waits longer. */
function again() {
    clearTimeout(retry);
    retry = setTimeout(() => { if (wanted && !child) launch().catch((error) => { now('failed', error.message); again(); }); }, wait);
    retry.unref();
    wait = Math.min(wait * 2, LONGEST_WAIT_MS);
}

/** Start it, or leave it running. Resolves once it runs, or has failed to for now. */
async function start() {
    const { file, reason } = program();
    if (!file) throw new Error(reason);
    if (!wanted) { wanted = true; wait = 1000; if (!child) await launch().catch((error) => { now('failed', error.message); again(); }); }
    if (state !== 'running' && state !== 'failed') await new Promise((done) => listeners.push(done));
    return state === 'running';
}

async function stop() {
    wanted = false;
    clearTimeout(retry);
    if (!child) return now('off');
    const ended = new Promise((done) => child.once('exit', done));
    if (child.connected) child.disconnect();
    await ended;
    return now('off');
}

/** As MARP starts: requests wait for it, when there are files on it. `false` when it turns out not to be needed. */
function expect(yes = true) {
    expected = yes && connection() !== null;
    if (!yes && !wanted) { const told = listeners; listeners = []; told.forEach((tell) => tell()); }
}

/** Waits a while for one that is starting. In a process that did not start it, there is nothing to wait for. */
async function whenUp() {
    if (state === 'running' || state === 'failed' || (!wanted && !expected)) return;
    await Promise.race([new Promise((done) => listeners.push(done)), new Promise((done) => { setTimeout(done, PATIENCE_MS).unref(); })]);
}

const status = () => ({ state, problem });

module.exports = { program, connection, start, stop, expect, whenUp, status, folder };
