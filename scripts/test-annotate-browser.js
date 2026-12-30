/**
 * Run the annotation workstation's browser tests (#418) against a server of their own.
 *
 *   npm run test:browser:annotate
 *   npm run test:browser:annotate -- -g "map"
 *
 * The same four steps as the Mosaic's `test-on-testing-database.js`, for the dashboard's
 * annotation screens rather than the Mosaic app:
 *
 * 1. Provisions the testing database, or finds it (`scripts/testing-database.js`).
 * 2. Starts the API on a port the operating system hands out, on that database.
 * 3. Runs the root Playwright config's `annotate` project against it.
 * 4. Stops the server, whatever happened.
 *
 * **It needs the video server.** The video page plays a real recording, as a biologist's
 * does, through MARP's own sign-in to Jellyfin (`.env`). Without it the tests fail, not skip.
 *
 * The tests seed their own project, dive, line, positions and sign-in on the testing
 * database, and remove them afterwards. They never touch the development database.
 *
 * @fileoverview One command: provision if needed, serve, run the annotate browser tests, stop.
 * @module scripts/test-annotate-browser
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const net = require('net');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { provision, announce, readStamp } = require('./testing-database');

const ROOT = path.join(__dirname, '..');
/** The server's own output: kept, printed only when something fails. Git-ignored. */
const API_LOG = path.join(ROOT, '.marp', 'local', 'annotate-browser-api.log');

/** A port nothing holds, from the operating system: a fixed one can grade somebody else's server. */
function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.on('error', reject);
        probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
    });
}

/** Wait until the server answers, or say why not. */
async function waitForApi(base, stillRunning) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        if (!stillRunning()) throw new Error('the API exited before it began listening.');
        const answered = await new Promise((resolve) => {
            const request = http.get(`${base}/`, (response) => { response.resume(); resolve(true); });
            request.on('error', () => resolve(false));
            request.setTimeout(2000, () => { request.destroy(); resolve(false); });
        });
        if (answered) return;
        await new Promise((wait) => setTimeout(wait, 250));
    }
    throw new Error(`the API did not answer on ${base} within 60 s.`);
}

function printLogTail() {
    if (!fs.existsSync(API_LOG)) return;
    const lines = fs.readFileSync(API_LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-40);
    if (lines.length) console.log(`\n--- the API's last ${lines.length} lines (${path.relative(ROOT, API_LOG)}) ---\n${lines.join('\n')}`);
}

async function main() {
    const passthrough = process.argv.slice(2).filter((a) => a !== '--');
    const outcome = await provision({ reset: false });
    announce(outcome);
    const stamp = outcome.stamp || readStamp();
    if (!stamp || !stamp.database) { console.error('No testing database is recorded. Run: node scripts/testing-database.js'); process.exit(1); }

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    fs.mkdirSync(path.dirname(API_LOG), { recursive: true });
    const logFile = fs.openSync(API_LOG, 'w');
    console.log(`\n==> API on ${base}   (this run's own, stopped when it finishes)`);

    // Plain http on 127.0.0.1 is a secure context, so the video decoder works without TLS.
    const env = { ...process.env, PORT: String(port), DB_NAME: stamp.database, THUMBNAIL_STORAGE_DIR: stamp.thumbnails, DB_LOGGING: 'false',
        // One stable video-server device for every run, rather than one per random port.
        JELLYFIN_DEVICE_TAG: 'annotate-browser-tests' };
    delete env.HTTPS_KEY_PATH; delete env.HTTPS_CERT_PATH;
    const api = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', logFile, logFile] });
    let exited = false;
    api.on('close', () => { exited = true; });
    const stopApi = () => { if (!exited) api.kill(); };
    process.on('exit', stopApi);
    process.on('SIGINT', () => { stopApi(); process.exit(130); });

    let code = 1;
    try {
        await waitForApi(base, () => !exited);
        const playwright = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
        code = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [playwright, 'test', '--project=annotate', ...passthrough], {
                cwd: ROOT, stdio: 'inherit',
                // The testing database by name, so a test that writes cannot reach the development one.
                env: { ...process.env, MARP_API_BASE: base, MARP_TESTING_DB_NAME: stamp.database },
            });
            child.on('error', reject);
            child.on('close', (c) => resolve(c === null ? 1 : c));
        });
    } catch (error) {
        console.error(`\n${error.message}`);
    } finally {
        stopApi();
    }
    if (code !== 0) printLogTail();
    process.exit(code);
}

main().catch((error) => { console.error(error); process.exit(1); });
