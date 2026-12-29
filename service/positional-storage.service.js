/**
 * Where uploaded raw ROV files are kept (#405, R3).
 *
 * Two places, behind one interface so a MARP file server can replace either later. MARP never
 * removes a raw file from either: it is the original, and cannot be made again.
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

const REPO_ROOT = path.join(__dirname, '..');

const dirFrom = (setting, fallback) => {
    const s = String(setting || '').trim() || fallback;
    if (!s) return null;
    return path.isAbsolute(s) ? s : path.join(REPO_ROOT, s);
};
const storageDir = () => dirFrom(process.env.POSITIONAL_STORAGE_DIR, 'storage/positional');
const backupDir = () => dirFrom(process.env.POSITIONAL_BACKUP_DIR, null);

/** A file name safe on any disk, keeping it recognisable. */
const safeName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);

/** The key a file is stored under: its project, its id and its name. */
const keyFor = (projectId, rawFileId, name) => `project-${projectId}/${rawFileId}-${safeName(name)}`;

/**
 * Keep one uploaded file: on this server, and a copy in the backup location.
 *
 * @returns {Promise<{storageKey: string, backedUp: boolean, backupProblem: ?string}>}
 */
async function keep(projectId, rawFileId, name, buffer) {
    const storageKey = keyFor(projectId, rawFileId, name);
    const file = path.join(storageDir(), storageKey);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buffer);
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
const has = (storageKey) => (storageKey ? fs.promises.access(path.join(storageDir(), storageKey)).then(() => true, () => false) : Promise.resolve(false));

/** A kept file's contents, or null when it is not there. */
async function read(storageKey) {
    if (!storageKey) return null;
    try { return await fs.promises.readFile(path.join(storageDir(), storageKey)); } catch { return null; }
}

/** Where files are kept, for the admin page. */
const locations = () => ({ storageLocation: storageDir(), backupLocation: backupDir() });

module.exports = { keep, has, read, locations, keyFor, storageDir, backupDir };
