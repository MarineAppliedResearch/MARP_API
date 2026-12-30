/**
 * Keeps the file servers up to date (MARP#40), so that nobody has to sign in to them for it.
 *
 * MARP carries a whole copy of the file server in `vendor/marp-file-server`. One that runs an
 * older version is told of it as it phones home, fetches it from here and changes to it.
 *
 * - **One at a time,** so that two with the same files are never away together.
 * - **Requests wait** for the few seconds it is away. It says so first, and phones when it is back.
 * - One that cannot run the newer version goes back to its own by itself, and says why.
 *
 * @module service/file-servers/updates
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VENDOR = path.join(__dirname, '..', '..', 'vendor');
const COPY = path.join(VENDOR, 'marp-file-server');
const TURN_MS = 15 * 60 * 1000;      // to fetch, start and be answered, or to have gone back
const AWAY_MS = 60000;               // the longest a request waits for one that is restarting

let program;                         // read once: it is part of MARP
/** The version MARP carries, with its files. Null when there is none. */
function carried() {
    if (program !== undefined) return program;
    try {
        const { commit, release, files } = JSON.parse(fs.readFileSync(`${COPY}.json`, 'utf8'));
        program = release ? { commit, release, files: Object.entries(files).map(([name, sha256]) => ({ path: name, sha256, size: fs.statSync(path.join(COPY, name)).size })) } : null;
    } catch (error) { program = null; }
    return program;
}

/** One of its files, by its sha256. */
function fileOf(sha256) {
    const file = carried()?.files.find((f) => f.sha256 === sha256);
    return file ? path.join(COPY, file.path) : null;
}

let turn = null;                     // whose it is, and until when
/** What a file server is told of when it phones: a newer version, when it is its turn. */
function offerTo(row, { program_release: release, update_state: state }) {
    const newest = carried();
    const mayUpdate = row.state === 'used' && !row.built_in && state && state !== 'by hand' && release !== null;
    const wants = Boolean(newest) && mayUpdate && newest.release > release;
    if (turn && (Date.now() > turn.until || (turn.id === row.id && (!wants || state === 'failed')))) turn = null;
    if (!wants) return null;
    // One that failed goes on being told, as it tries again by itself. It takes nobody's turn.
    if (state === 'failed') return { commit: newest.commit, release: newest.release };
    if (turn && turn.id !== row.id) return null;
    turn ??= { id: row.id, until: Date.now() + TURN_MS };
    return { commit: newest.commit, release: newest.release };
}

const away = new Map();              // id -> what those waiting for it wait for
/** It phoned: about to restart, or back. */
function heard(id, state) {
    if (state === 'restarting') {
        if (away.has(id)) return;
        let back;
        const waiting = new Promise((done) => { back = done; });
        const timer = setTimeout(() => { away.delete(id); back(false); }, AWAY_MS);
        timer.unref();
        away.set(id, { waiting, back: () => { clearTimeout(timer); away.delete(id); back(true); } });
    } else away.get(id)?.back();
}
/** Resolves at once, unless it is restarting. True when it was waited for and is back. */
const whenBack = async (id) => (away.has(id) ? away.get(id).waiting : false);

module.exports = { carried, fileOf, offerTo, heard, whenBack };
