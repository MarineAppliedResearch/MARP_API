/**
 * Where uploaded raw ROV files are kept (#405, R3).
 *
 * Two places, behind one interface so a MARP file server can replace either later:
 * - **Rotating storage** on this server: the files of the last few cruises (projects), by when their
 *   files were uploaded, as many as the admin dashboard's setting says. Older cruises' files are
 *   removed from here and their `raw_files.storage_key` is cleared; a redo that needs one asks for
 *   it again.
 * - **Backup**: every uploaded file is also copied to the backup location (Cloudfish for now),
 *   and is never removed from there by MARP.
 *
 * POSITIONAL_STORAGE_DIR sets the rotating storage (default storage/positional, relative to the
 * repository); POSITIONAL_BACKUP_DIR the backup. With no backup location set, uploads still work
 * and say the backup was not made.
 *
 * @fileoverview Rotating storage and backup for raw positional files.
 * @module service/positional-storage.service
 */

'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../model');

const { sequelize } = db;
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
 * Keep one uploaded file: in rotating storage, and a copy in the backup location.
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

/** A kept file's contents, or null when it has rotated out. */
async function read(storageKey) {
    if (!storageKey) return null;
    try { return await fs.promises.readFile(path.join(storageDir(), storageKey)); } catch { return null; }
}

/** The admin dashboard's setting: how many cruises' files rotating storage keeps. */
async function settings() {
    const [row] = await sequelize.query('SELECT keep_cruises, changed_at FROM positional_storage_settings WHERE id = 1',
        { type: db.Sequelize.QueryTypes.SELECT });
    return { keepCruises: row.keep_cruises, changedAt: row.changed_at, storageLocation: storageDir(), backupLocation: backupDir() };
}

/** Change the setting, then rotate at once. */
async function updateSettings(keepCruises, userId) {
    if (!Number.isInteger(keepCruises) || keepCruises < 1) throw new TypeError('Keep at least one cruise.');
    await sequelize.query('UPDATE positional_storage_settings SET keep_cruises = :k, changed_by_user_id = :u, changed_at = NOW() WHERE id = 1',
        { replacements: { k: keepCruises, u: userId } });
    return { ...(await settings()), rotation: await rotate() };
}

/**
 * Remove the files of every cruise but the newest `keep_cruises`, newest by latest upload. The
 * backup is not touched.
 *
 * @returns {Promise<{removedFiles: number, cruises: number[]}>}
 */
async function rotate() {
    const { keepCruises } = await settings();
    const old = await sequelize.query(
        `SELECT id, project_id, storage_key FROM raw_files
          WHERE storage_key IS NOT NULL
            AND project_id NOT IN (
                SELECT project_id FROM raw_files GROUP BY project_id ORDER BY MAX(uploaded_at) DESC LIMIT :k)`,
        { replacements: { k: keepCruises }, type: db.Sequelize.QueryTypes.SELECT });
    for (const f of old) {
        await fs.promises.rm(path.join(storageDir(), f.storage_key), { force: true });
        await sequelize.query('UPDATE raw_files SET storage_key = NULL WHERE id = :id', { replacements: { id: f.id } });
    }
    return { removedFiles: old.length, cruises: [...new Set(old.map((f) => f.project_id))] };
}

module.exports = { keep, read, settings, updateSettings, rotate, keyFor, storageDir, backupDir };
