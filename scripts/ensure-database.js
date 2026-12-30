#!/usr/bin/env node
'use strict';

/**
 * Runs before `npm start` and `npm run dev`: starts the database first if it is down.
 *
 * An API started without its database answers every request with a 500, and on a
 * development machine the database stops whenever the computer restarts. So
 * `npm start` is the one command, and the database comes up with it.
 *
 * MARP still does not know where its database comes from. `.env` may name a
 * command in DB_START_COMMAND (the workspace tooling writes it); this runs that
 * command when nothing answers on DB_HOST:DB_PORT, and does nothing otherwise.
 * Production sets no such command, so there this is a no-op.
 */

const net = require('net');
const { spawnSync } = require('child_process');

require('dotenv').config();

const host = process.env.DB_HOST || '127.0.0.1';
const port = Number(process.env.DB_PORT || 5432);
const command = (process.env.DB_START_COMMAND || '').trim();

/** Whether something accepts a connection on the database port. */
function answers() {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const done = (ok) => { socket.destroy(); resolve(ok); };
        socket.setTimeout(1000, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

(async () => {
    if (!command || await answers()) return;

    console.log(`Database on ${host}:${port} is not running. Starting it.`);
    spawnSync(command, { shell: true, stdio: 'inherit' });

    // Asked rather than assumed: the command can return before the server is ready.
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        if (await answers()) { console.log('Database is running.'); return; }
        await new Promise((r) => setTimeout(r, 500));
    }
    console.error(`The database did not start on ${host}:${port}. Check DB_START_COMMAND in .env.`);
    process.exit(1);
})();
