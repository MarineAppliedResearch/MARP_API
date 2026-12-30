/**
 * The drives and folders of this computer, for choosing where backups go. Only the names of
 * folders are ever given, never what is in them.
 *
 * @module folders
 */

import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { StoreError } from './engine/store.js';

const MOST = 2000;
const ANSWER_MS = 8000;              // a network drive that is gone can take minutes to say so
const NOT_FOLDERS = new Set(['$recycle.bin', 'system volume information', 'config.msi', 'recovery', 'lost+found']);
/** What Linux calls the disks a person might mean. The rest are its own workings. */
const REAL = /^(ext[234]|xfs|btrfs|zfs|f2fs|vfat|exfat|ntfs3?|fuseblk|hfsplus|nfs4?|cifs|smb3|fuse\.(rclone|sshfs|google-drive-ocamlfuse|mergerfs))$/;
const NETWORK = /^(nfs|cifs|smb|fuse\.(rclone|sshfs|google))/;

const refuse = (status, code, message) => new StoreError(status, code, message);

/** An answer, or null when it takes too long or cannot be had. */
export function soon(work, ms = ANSWER_MS) {
  let timer;
  return Promise.race([work.catch(() => null), new Promise((done) => { timer = setTimeout(done, ms, null); })]).finally(() => clearTimeout(timer));
}

export const space = async (path) => {
  const s = await soon(statfs(path));
  return s ? { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize } : { totalBytes: null, freeBytes: null };
};

async function windowsDrives() {
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true });
  const kinds = { 2: 'removable', 3: 'disk', 4: 'network' };
  return [JSON.parse(stdout)].flat().filter((d) => kinds[d.DriveType]).map((d) => ({
    path: `${d.DeviceID}\\`, name: d.VolumeName || null,
    // Google Drive for desktop shows itself as a disk, with this name.
    kind: d.VolumeName === 'Google Drive' ? 'google drive' : kinds[d.DriveType],
    totalBytes: d.Size ?? null, freeBytes: d.Size ? d.FreeSpace : null,
  }));
}

/** @param {string} mounts what `/proc/mounts` says. */
export function linuxMounts(mounts) {
  const found = new Map();
  for (const line of mounts.split('\n')) {
    const [, where, type] = line.split(' ');
    if (!type || !REAL.test(type)) continue;
    const path = where.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    if (/^\/(boot|snap|var\/lib\/(docker|snapd))(\/|$)/.test(path)) continue;
    found.set(path, { path, name: path === '/' ? null : basename(path), kind: /google/i.test(type) ? 'google drive' : NETWORK.test(type) ? 'network' : /^\/(media|run\/media)\//.test(path) ? 'removable' : 'disk' });
  }
  return [...found.values()];
}

/** Every drive here, with the room on it. One that does not answer has no `totalBytes`. */
export async function drives() {
  if (process.platform === 'win32') return windowsDrives();
  const mounts = linuxMounts(await readFile('/proc/mounts', 'utf8').catch(() => '/ / ext4'));
  return Promise.all(mounts.map(async (m) => ({ ...m, ...await space(m.path) })));
}

/** A folder on one of this computer's drives. An address of another computer is refused. */
export function folderPath(text) {
  if (typeof text !== 'string' || !text || text.length > 1000 || text.includes('\0') || !isAbsolute(text)) throw refuse(400, 'BAD_FOLDER', 'Give the whole path of a folder.');
  const path = resolve(text);
  if (process.platform === 'win32' && !/^[a-z]:\\/i.test(path)) throw refuse(400, 'BAD_FOLDER', 'Choose a folder on one of the drives.');
  return path;
}

/** The folders inside one. */
export async function look(text) {
  const folder = folderPath(text);
  const inside = await soon(readdir(folder, { withFileTypes: true }).catch((error) => ({ error })));
  if (!inside) throw refuse(504, 'NO_ANSWER', `${folder} is not answering.`);
  if (inside.error) {
    const why = { ENOENT: [404, 'is not there'], ENOTDIR: [400, 'is not a folder'], EPERM: [403, 'may not be opened by the file server'], EACCES: [403, 'may not be opened by the file server'] }[inside.error.code] || [503, `could not be opened (${inside.error.code})`];
    throw refuse(why[0], 'NO_FOLDER', `${folder} ${why[1]}.`);
  }
  const names = [];
  for (const entry of inside) {
    if (entry.name.startsWith('.') || entry.name.startsWith('$') || NOT_FOLDERS.has(entry.name.toLowerCase())) continue;
    // A link may lead to a folder, as a mounted drive's often does.
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await soon(stat(join(folder, entry.name))))?.isDirectory())) names.push(entry.name);
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return { folder, up: parse(folder).root === folder ? null : dirname(folder), folders: names.slice(0, MOST).map((name) => ({ name, folder: join(folder, name) })), ...await space(folder) };
}

/** Makes a folder inside one that is there. */
export async function make(inside, name) {
  const parent = folderPath(inside);
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[<>:"/\\|?*\u0000-\u001f]|^\.|[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw refuse(400, 'BAD_NAME', 'A folder cannot have that name.');
  try { await mkdir(join(parent, name)); } catch (error) {
    if (error.code === 'EEXIST') throw refuse(409, 'ALREADY_THERE', `There is already something called ${name} there.`);
    throw refuse(403, 'NOT_MADE', `The folder could not be made in ${parent} (${error.code}).`);
  }
  return look(join(parent, name));
}

/** Whether one folder is, or is inside, another. */
export const isWithin = (path, folder) => { const [a, b] = [path, folder].map((p) => { const full = resolve(p); const end = full.endsWith(sep) ? full : full + sep; return process.platform === 'win32' ? end.toLowerCase() : end; }); return a.startsWith(b); };
