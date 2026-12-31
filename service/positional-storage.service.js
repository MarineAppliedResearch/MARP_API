/**
 * Where uploaded raw ROV files are kept (#405, R3).
 *
 * MARP never removes a raw file: it is the original, and cannot be made again.
 *
 * With a file server they are kept there (MARP#40), and it backs them up to the drives chosen on the
 * admin page. Without one there are two places here:
 * - **This server**: POSITIONAL_STORAGE_DIR (default storage/positional, relative to the repository).
 * - **Backup**: a second copy, in POSITIONAL_BACKUP_DIR. With none set, uploads still work and say
 *   the backup was not made.
 *
 * @fileoverview Storage and backup for raw positional files.
 * @module service/positional-storage.service
 */

'use strict';

const fs = require('fs');
const path = require('path');
const fileServer = require('./file-server.service');
const storedFiles = require('./stored-files');

const REPO_ROOT = path.join(__dirname, '..');
const KIND = 'raw-files';

const dirFrom = (setting, fallback) => {
    const s = String(setting || '').trim() || fallback;
    if (!s) return null;
    return path.isAbsolute(s) ? s : path.join(REPO_ROOT, s);
};
const storageDir = () => dirFrom(process.env.POSITIONAL_STORAGE_DIR, 'storage/positional');
const backupDir = () => dirFrom(process.env.POSITIONAL_BACKUP_DIR, null);

/** A file name safe on any disk, keeping it recognisable. */
const safeName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);

/** Whether there are two copies: on a second disk, or on two file servers. A biologist is told when there are not. */
async function secondCopy() {
    const { safe, state } = await fileServer.safety(KIND);
    if (safe) return { backedUp: true, backupProblem: null };
    return { backedUp: false, backupProblem: ['unavailable', 'full', 'starting'].includes(state)
        ? 'This file has no second copy yet: the backup drive is not ready. It is copied when the drive is.'
        : 'This file was not backed up: the backup location has not been set up yet. Ask the MARP administrator.' };
}

/** The key a file is stored under: its project, its id and its name. */
const keyFor = (projectId, rawFileId, name) => `project-${projectId}/${rawFileId}-${safeName(name)}`;

/**
 * Keep one uploaded file, with a second copy.
 *
 * @returns {Promise<{storageKey: string, backedUp: boolean, backupProblem: ?string}>}
 */
async function keep(projectId, rawFileId, name, buffer) {
    const storageKey = keyFor(projectId, rawFileId, name);
    await storedFiles.put(KIND, storageKey, buffer);
    if (storedFiles.onFileServer()) return { storageKey, ...await secondCopy() };
    const backup = backupDir();
    // Said to a biologist: the setting's name is for the administrator, on the admin page.
    if (!backup) return { storageKey, backedUp: false, backupProblem: 'This file was not backed up: the backup location has not been set up yet. Ask the MARP administrator.' };
    try {
        const copy = path.join(backup, storageKey);
        await fs.promises.mkdir(path.dirname(copy), { recursive: true });
        await fs.promises.writeFile(copy, buffer);
        return { storageKey, backedUp: true, backupProblem: null };
    } catch (error) {
        return { storageKey, backedUp: false, backupProblem: `The backup copy could not be written: ${error.message}` };
    }
}

/** Whether a file is really there. */
const has = async (storageKey) => (storageKey ? storedFiles.has(KIND, storageKey) : false);

/** A kept file's contents, or null when it is not there. */
async function read(storageKey) {
    return storageKey ? storedFiles.read(KIND, storageKey) : null;
}

/** Where files are kept, for the admin page. */
async function locations() {
    await fileServer.ready();
    if (!storedFiles.onFileServer()) return { storageLocation: storageDir(), backupLocation: backupDir() };
    const { safe, mirrored, places } = await fileServer.safety(KIND);
    return { storageLocation: fileServer.placeOf(KIND), backupLocation: mirrored ? 'On another file server' : safe ? places.join(', ') : null };
}

module.exports = { keep, has, read, locations, keyFor, storageDir, backupDir };
