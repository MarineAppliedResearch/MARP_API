/** Keeping MARP running (MARP#40), with stand-ins for MARP. */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { KeepRunning } = require('../scripts/keep-running');

let dir, keep, running, said;
const ran = () => { try { return fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8').trim().split('\n'); } catch (error) { return []; } };
const until = async (what, ok) => { for (let i = 0; i < 400; i += 1) { if (ok()) return; await new Promise((done) => setTimeout(done, 25)); } throw new Error(`Gave up waiting for ${what}: ${said}`); };
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (error) { return false; } };
/** Ends when it is let go of, as server.js does. */
const standIn = (body) => {
    const file = path.join(dir, 'server.js');
    fs.writeFileSync(file, `require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'ran.txt'))}, process.pid + '\\n'); if (!process.connected) process.exit(0); process.once('disconnect', () => process.exit(0)); ${body}`);
    return [file];
};
const start = (options) => { keep = new KeepRunning({ root: dir, waitMs: 20, write: (text) => { said += text; }, ...options }); running = keep.run(); };

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-keep-')); said = ''; });
afterEach(async () => { await keep.stop(); await running; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('it is started again whenever it ends, and what it says is kept', async () => {
    start({ server: standIn("console.log('hello'); setTimeout(() => process.exit(3), 30);") });
    await until('three starts', () => ran().length >= 3);
    expect(said).toMatch(/hello/);
    expect(said).toMatch(/not running \(exit 3\)/);
});

test('it waits for the database, and MARP is not started without it', async () => {
    let up = false;
    start({ server: standIn('setInterval(() => {}, 1000);'), before: () => up });
    await until('a try without it', () => /database did not start/.test(said));
    expect(ran()).toEqual([]);
    up = true;
    await until('MARP', () => ran().length === 1);
});

test('MARP ends when what keeps it running is killed, so that two are never running', async () => {
    const server = standIn('setInterval(() => {}, 1000);');
    const file = path.join(dir, 'keeper.js');
    fs.writeFileSync(file, `const { KeepRunning } = require(${JSON.stringify(require.resolve('../scripts/keep-running'))}); new KeepRunning({ root: ${JSON.stringify(dir)}, server: ${JSON.stringify(server)} }).run();`);
    start({ server: standIn('setInterval(() => {}, 1000);') });
    await until('its own', () => ran().length === 1);
    const other = spawn(process.execPath, [file], { stdio: 'ignore', windowsHide: true });
    await until('the other', () => ran().length === 2);
    const [, pid] = ran();
    other.kill('SIGKILL');
    await until('it to end', () => !alive(pid));
});
