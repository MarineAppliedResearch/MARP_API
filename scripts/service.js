/**
 * Has MARP start with the computer, and again whenever it ends:
 *
 *   npm run service -- install      once. Windows or Linux asks the person here to allow it
 *   npm run service -- restart      after an update. It is back within seconds
 *   npm run service -- status
 *   npm run service -- remove       stops it. Nothing else changes
 *
 * Nobody has to be signed in for it. It runs as whoever installed it, and its log is
 * `storage/logs/marp.log`. The database starts first when .env says how (DB_START_COMMAND).
 *
 * How a program becomes a service is the file server's own code, which MARP carries.
 */

'use strict';

require('dotenv').config({ quiet: true });
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { PID_FILE } = require('./keep-running');

const ROOT = path.join(__dirname, '..');
const port = Number(process.env.PORT) || 3000;
// Two MARPs on one computer have two ports, and are two services.
const service = {
    task: port === 3000 ? 'MARP' : `MARP ${port}`, unit: port === 3000 ? 'marp' : `marp-${port}`,
    folder: ROOT, script: 'scripts/keep-running.js', about: 'MARP.', port, open: true, pidFile: PID_FILE,
};

async function main(command) {
    if (!['install', 'restart', 'remove', 'status'].includes(command)) throw new Error('Say install, restart, status or remove.');
    if (!['win32', 'linux'].includes(process.platform)) throw new Error('This works on Windows and Linux.');
    const { installService, removeService, isService } = await import(pathToFileURL(path.join(ROOT, 'vendor', 'marp-file-server', 'scripts', 'service.js')).href);
    const again = [__filename, command];
    if (command === 'install') { installService({ ...service, again }); console.log(`MARP starts with this computer now, and again whenever it ends. It is on port ${port}.`); }
    if (command === 'remove') { await removeService({ ...service, again }); console.log('MARP no longer starts by itself.'); }
    if (command === 'restart') {
        if (!isService(service)) throw new Error('It is not a service here. Run: npm run service -- install');
        // On Windows it is started again within a minute of ending.
        if (process.platform === 'win32') process.kill(JSON.parse(fs.readFileSync(PID_FILE, 'utf8')).pid);
        else execFileSync('sudo', ['systemctl', 'restart', service.unit], { stdio: 'inherit' });
        console.log('MARP is restarting.');
    }
    if (command === 'status') { const yes = isService(service); console.log(yes ? 'MARP starts with this computer.' : 'MARP does not start with this computer.'); process.exitCode = yes ? 0 : 1; }
}

main(process.argv[2]).catch((error) => { console.error(error.message); process.exitCode = 1; });
