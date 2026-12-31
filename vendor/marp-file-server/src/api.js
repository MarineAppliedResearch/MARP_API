/**
 * Every address the file server answers, with what each one does and who may use it.
 *
 * This table is both the API and its documentation: `/api-docs` is drawn from it, so an
 * address cannot exist without being described, or be described and not exist.
 *
 * @module api
 */

import { statfs } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { PART_BYTES, StoreError } from './engine/store.js';
import { look, make } from './folders.js';
import { isKindName, REMOVE_FIRST, TAKE_FROM } from './kinds.js';

const PASSED_BACK = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
const PASSED_ON = ['range', 'if-none-match', 'if-modified-since', 'if-range'];
const MOST_PATHS = 10_000;
/** Lowering a limit may remove more than anybody would wait for. */
const ANSWER_WITHIN_MS = 20_000;

/** @param {object} [more] added to the reply's `error`. */
export const refuse = (status, code, message, more) => Object.assign(new StoreError(status, code, message), { more });

/** A file's path from its address, or an error. Nothing may climb out of its kind. */
export function filePath(encoded) {
  let path;
  try { path = encoded.split('/').map(decodeURIComponent).join('/'); } catch { throw refuse(400, 'BAD_PATH', 'That is not a valid file path.'); }
  const bad = !path || Buffer.byteLength(path) > 900
    || /[\u0000-\u001f\u007f\\]/.test(path)
    || path.split('/').some((part) => part === '' || part === '.' || part === '..');
  if (bad) throw refuse(400, 'BAD_PATH', 'That is not a valid file path.');
  return path;
}

async function readJson(req, most = 64 * 1024) {
  const chunks = [];
  let size = 0;
  if (Number(req.headers['content-length']) > most) throw refuse(413, 'TOO_LARGE', 'That is too much to read.');
  for await (const chunk of req) {
    size += chunk.length;
    if (size > most) throw refuse(413, 'TOO_LARGE', 'That is too much to read.');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* said below */ }
  if (!value || typeof value !== 'object') throw refuse(400, 'BAD_JSON', 'The request is not valid JSON.');
  return value;
}

const pathList = (list) => {
  if (!Array.isArray(list) || list.length > MOST_PATHS || !list.every((p) => typeof p === 'string')) throw refuse(400, 'BAD_LIST', `Send a list of up to ${MOST_PATHS} file paths.`);
  return list;
};
const wholeNumber = (text, fallback, min, max, name) => {
  const value = text === null || text === '' ? fallback : Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw refuse(400, 'BAD_LIMIT', `${name} is a whole number from ${min} to ${max}.`);
  return value;
};

// ---- what the documentation says a body or reply holds

const text = (description, more) => ({ type: 'string', description, ...more });
const count = (description, more) => ({ type: 'integer', format: 'int64', description, ...more });
const flag = (description) => ({ type: 'boolean', description });
const object = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const list = (items, description) => ({ type: 'array', items, ...(description ? { description } : {}) });
const orNull = (schema) => ({ ...schema, nullable: true });

const Rotation = orNull(object({ at: text('When.', { format: 'date-time' }), files: count('How many files went.'), bytes: count('How much space they used.') }));
const kindFields = {
  workersMayWrite: flag('GPU workers may store and delete these files.'),
  keep: flag('Kept for good: never removed to save space, and a limit is refused. A new kind is kept unless it is given a limit, or this is false. It cannot be turned off while the kind holds files.'),
  maxBytes: orNull(count('A limit for this kind alone. Past it, files go until 90% is used. Null is no limit.')),
  removeFirst: text('Which files go first when a limit is reached.', { enum: REMOVE_FIRST }),
};
const Kind = object({ name: text('Its name.'), ...kindFields, files: count('Files held now.'), bytes: count('Space they use.'), lastRotation: { ...Rotation, description: 'The last time files were removed to stay within the limit.' } });
const limitFields = {
  kinds: list({ type: 'string' }, 'The kinds that share the limit, first to go first.'),
  maxBytes: count('What they may use together.'),
  reduceToPercent: { type: 'integer', minimum: 50, maximum: 99, default: 90, description: 'How far down to go once the limit is passed.' },
  takeFrom: text('`listed-order` empties the first kind before touching the next. `oldest-of-all` takes whichever file is first to go across all of them.', { enum: TAKE_FROM, default: TAKE_FROM[0] }),
};
const Limit = object({ name: text('Its name.'), ...limitFields, bytes: count('What they use now.'), lastRotation: Rotation });
const Removed = object({ files: count('How many files went.'), bytes: count('How much space they used.'), more: flag('It is still removing, and carries on by itself.') });
const Stored = object({ kind: text('The kind.'), path: text('The path.'), size: count('Bytes stored.'), sha256: text('What was stored, as a sha256.') });
const Upload = object({
  id: text('Use this in the addresses below.'), kind: text('Where it is going.'), path: text('Where it is going.'), size: count('How large the whole file is.'), sha256: text('What it must match.'),
  received: count('How much has arrived. Carry on from here.'),
  state: text('`receiving`, then `storing` once all of it is here, then `stored` or `failed`.', { enum: ['receiving', 'storing', 'stored', 'failed'] }),
  error: object({ code: text('Why it failed.'), message: text('The same in words.') }),
});
const Backup = object({
  id: text('Its id.'), name: text('What it is called.'), folder: text('The folder that was chosen. Only told to the MARP that manages this server.'),
  path: orNull(text('The folder of your own files in it. Told likewise.')), kind: text('What sort of drive it is on.', { enum: ['disk', 'removable', 'network', 'google drive'] }), sameDisk: flag('True is a warning: it is on the same disk as the files.'),
  state: text('`off` when none of your files go there. `unavailable` when the drive is not there, and `full` when it has no room: it carries on by itself.', { enum: ['off', 'starting', 'running', 'full', 'unavailable'] }), reason: orNull(text('Why it is not running.')),
  kinds: list({ type: 'string' }, 'Which of your kinds go there.'), files: count('Your files backed up.'), bytes: count('Space they use.'),
  totalBytes: orNull(count('The drive.')), freeBytes: orNull(count('Free on it. Google Drive says no more than is free on this computer\'s own disk.')),
  waiting: count('Files still to copy.'), missing: count('Files in the backup that this server does not have, though MARP never deleted them here. They can be restored.'),
  damaged: list({ type: 'string' }, 'Files on this server that no longer match their sha256.'),
  failed: object({ files: count('Files that could not be copied. They are tried again every hour.'), reason: orNull(text('Why, for the last of them.')) }),
  restoring: orNull(object({ going: flag('It is under way.'), of: count('Files to put back.'), done: count('Put back so far.'), failed: count('Could not be put back.'), reason: orNull(text('Why, for the last of them.')) })),
  lastBackedUpAt: orNull(text('When a file was last copied, since this server started.', { format: 'date-time' })), deletedKeptDays: count('How long the copy of a deleted or replaced file is kept.'),
});
const Folder = object({ folder: text('Its whole path.'), up: orNull(text('The folder it is in.')), folders: list(object({ name: text('Its name.'), folder: text('Its whole path.') }), 'The folders inside it.'), totalBytes: orNull(count('The drive.')), freeBytes: orNull(count('Free on it.')) });

const Status = object({
  id: text('This server\'s own id, made once and kept with its files.'), area: text('Your own id here. Send it as `?marp=` with a person\'s or a worker\'s request.'), manages: flag('You manage this server.'), version: text('The file server\'s version.'), startedAt: text('When it started.', { format: 'date-time' }),
  storage: object({ state: text('The storage engine.', { enum: ['starting', 'running', 'restarting', 'stopped'] }), restarts: count('How often it has had to be started again.') }),
  disk: object({ totalBytes: count('The disk the files are on.'), freeBytes: count('Free on it.'), keepFreeBytes: count('New files are refused below this.') }),
  backups: list(Backup, 'Where this server backs up to.'),
});

const Marp = object({
  id: text('Its id on this server. Send it as `?marp=` with a person\'s or a worker\'s request.'), address: text('Where it is.'), name: orNull(text('What it calls itself.')),
  manages: flag('It manages this file server.'), phoneHome: flag('This server phones it.'), files: count('Files it has here.'), bytes: count('Space they use.'),
  home: object({ state: text('How the last call went.'), reason: orNull(text('Why it failed.')), at: orNull(text('The last time it answered.', { format: 'date-time' })) }),
});

const about = {
  path: { in: 'path', name: 'path', schema: { type: 'string' }, example: 'folder/name.jpg', description: 'The file\'s path. Slashes make folders.' },
  kind: { in: 'path', name: 'kind', schema: { type: 'string' }, example: 'map-tiles', description: 'The kind of file.' },
  name: { in: 'path', name: 'name', schema: { type: 'string' }, example: 'pictures', description: 'The limit\'s name.' },
  id: { in: 'path', name: 'id', schema: { type: 'string' }, description: 'The upload\'s id.' },
};

/**
 * The table. Each entry has a `method` and `path`, `who` may use it (`anyone`, `signedIn`,
 * `marp`, `writer` or `manager`), what the documentation says, and `run`, which answers it.
 *
 * @param {object} parts
 * @param {import('./engine/store.js').Store} parts.store
 * @param {import('./files.js').Files} parts.files
 * @param {import('./kinds.js').Kinds} parts.kinds
 * @param {import('./usage.js').Usage} parts.usage
 * @param {import('./uploads.js').Uploads} parts.uploads
 * @param {import('./removals.js').Removals} parts.removals
 * @param {import('./backups.js').Backups} parts.backups
 * @param {import('./backups.js').Locations} parts.locations
 * @param {import('./areas.js').Areas} parts.areas every MARP this server works for.
 * @param {object} parts.area the one these entries are for.
 * @param {string} parts.id
 * @param {string} parts.dataDir
 * @param {number} parts.minFreeBytes
 */
export function api({ store, files, kinds, usage, uploads, removals, backups, locations, engine, id, dataDir, minFreeBytes, version, startedAt, areas, area, say = console.error }) {
  const disk = async () => {
    const s = await statfs(dataDir);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  };
  const describe = (name) => ({ name, maxBytes: null, ...kinds.get(name), ...usage.of(name) });
  const describeLimit = (name) => {
    const limit = kinds.limits.get(name);
    return { name, ...limit, bytes: limit.kinds.reduce((n, kind) => n + usage.of(kind).bytes, 0), lastRotation: usage.of(limit.kinds[0]).lastRotation };
  };
  const fits = (kind, size) => {
    if (size > usage.mostBytes(kind)) throw refuse(413, 'OVER_LIMIT', `That file is larger than everything ${kind} may use.`);
  };
  const owner = (who) => (who.is === 'marp' ? 'marp' : `${who.is} ${who.id}`);
  const uploadOf = (uploadId, who) => uploads.find(uploadId, who.is === 'marp' ? null : owner(who));

  return [
    // ---- Files
    {
      method: 'GET', head: true, path: '/v1/files/{kind}/{path}', who: 'signedIn', tag: 'Files',
      summary: 'Fetch a file, or part of one',
      description: 'Send `range` for part of a file, or `if-none-match` to be told when it has not changed. `HEAD` gives the size, type and sha256 without the file.\n\nFor a kind whose least viewed files go first, `GET` counts as viewing and `HEAD` does not.',
      params: [about.kind, about.path],
      replies: { 200: { description: 'The file. `x-marp-sha256` says what it should add up to.', file: true }, 206: { description: 'The part asked for.', file: true }, 304: { description: 'It has not changed.' } },
      async run({ req, res, kind, path }) {
        const { method } = req;
        const file = await store.get(kind, path, { method, headers: Object.fromEntries(PASSED_ON.filter((h) => req.headers[h]).map((h) => [h, req.headers[h]])) });
        const out = Object.fromEntries(PASSED_BACK.filter((h) => file.headers[h]).map((h) => [h, file.headers[h]]));
        if (file.sha256) out['x-marp-sha256'] = file.sha256;
        out['cache-control'] = 'private, no-cache';
        // A stored web page must never run as though it were part of MARP.
        out['x-content-type-options'] = 'nosniff';
        out['content-security-policy'] = "sandbox; default-src 'none'";
        if (method === 'GET') usage.viewed(kind, path);
        res.writeHead(file.status, out);
        await pipeline(file.stream, res);
      },
    },
    {
      method: 'PUT', path: '/v1/files/{kind}/{path}', who: 'writer', tag: 'Files',
      summary: 'Store a file',
      description: `Replaces any file already there, which stays until the new one is whole. Send \`content-length\`, and \`x-marp-sha256\` to have it checked on arrival; over ${PART_BYTES / 1024 ** 2} MB that is required.\n\nFor very large files, or a connection that breaks, use Uploads.`,
      params: [about.kind, about.path, { in: 'header', name: 'x-marp-sha256', schema: { type: 'string' }, description: 'The sha256 of the whole file.' }],
      body: { file: true }, replies: { 201: { description: 'Stored.', schema: Stored }, 400: { description: 'It arrived cut short, or does not match its sha256. Nothing is kept.' }, 413: { description: 'Larger than the kind\'s whole limit.' }, 507: { description: 'The disk is too full.' } },
      async run({ req, kind, path }) {
        const size = Number(req.headers['content-length']);
        if (!/^\d+$/.test(req.headers['content-length'] || '') || !Number.isSafeInteger(size)) throw refuse(411, 'SIZE_NEEDED', 'Say how large the file is, with content-length.');
        const sha256 = req.headers['x-marp-sha256']?.toLowerCase() || null;
        if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) throw refuse(400, 'BAD_SHA256', 'x-marp-sha256 is not a sha256.');
        if (!sha256 && size > PART_BYTES) throw refuse(400, 'SHA256_NEEDED', 'Files over 16 MB must be sent with x-marp-sha256.');
        fits(kind, size);
        if ((await disk()).freeBytes - size < minFreeBytes) throw refuse(507, 'DISK_FULL', 'The file server is too full to take that file.');
        const stored = await files.put(kind, path, req, { size, sha256, type: req.headers['content-type'] || 'application/octet-stream' });
        return { status: 201, body: { kind, path, ...stored } };
      },
    },
    {
      method: 'DELETE', path: '/v1/files/{kind}/{path}', who: 'writer', tag: 'Files',
      summary: 'Delete a file', description: 'Deleting one that is not there is not an error.',
      params: [about.kind, about.path], replies: { 204: { description: 'It is gone.' } },
      async run({ kind, path }) { await files.remove(kind, path); },
    },
    {
      method: 'GET', path: '/v1/files/{kind}', who: 'marp', tag: 'Files',
      summary: 'List files', description: 'In order of path, a page at a time. Ask again with `after` set to `next`, until `next` is null.',
      params: [about.kind, { in: 'query', name: 'prefix', schema: { type: 'string' }, description: 'Only paths that begin with this.' }, { in: 'query', name: 'after', schema: { type: 'string' }, description: 'Carry on after this path.' }, { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 1000, default: 1000 } }],
      replies: { 200: { description: 'A page of files.', schema: object({ files: list(object({ path: text('Its path.'), size: count('Bytes.'), modified: text('When it was stored.', { format: 'date-time' }) })), next: orNull(text('Send this as `after` for the next page.')) }) } },
      async run({ kind, query }) {
        return store.list(kind, { limit: wholeNumber(query.get('limit'), 1000, 1, 1000, 'limit'), after: query.get('after') || '', prefix: query.get('prefix') || '' });
      },
    },
    {
      method: 'POST', path: '/v1/check/{kind}', who: 'marp', tag: 'Files',
      summary: 'Ask which of many files are here', description: `Up to ${MOST_PATHS} at a time.`,
      params: [about.kind], body: { schema: object({ paths: list({ type: 'string' }, 'The paths to look for.') }, ['paths']) },
      replies: { 200: { description: 'What is missing.', schema: object({ have: count('How many are here.'), missing: list({ type: 'string' }, 'The paths that are not.') }) } },
      async run({ req, kind }) {
        const asked = pathList((await readJson(req, 16 * 1024 * 1024)).paths);
        const missing = asked.filter((path) => usage.has(kind, path) === null);
        return { have: asked.length - missing.length, missing };
      },
    },
    {
      method: 'POST', path: '/v1/delete/{kind}', who: 'marp', tag: 'Files',
      summary: 'Delete many files', description: `Send \`paths\`, up to ${MOST_PATHS}, or \`prefix\` to delete a folder. A large folder goes ${MOST_PATHS} files at a time: ask again while \`more\` is true.`,
      params: [about.kind], body: { schema: object({ paths: list({ type: 'string' }, 'The files to delete.'), prefix: text('A folder to delete, ending with `/`.', { example: 'dataset-12/' }) }) },
      replies: { 200: { description: 'Deleted.', schema: object({ deleted: count('How many were there and are gone.'), more: flag('The folder still holds files.') }) } },
      async run({ req, kind }) {
        const asked = await readJson(req, 16 * 1024 * 1024);
        if (asked.prefix === undefined) return { deleted: await files.removeMany(kind, pathList(asked.paths)), more: false };
        // Whole folders only, so that `dataset-1` can never take `dataset-10` with it.
        if (typeof asked.prefix !== 'string' || !/[^/]\/$/.test(asked.prefix)) throw refuse(400, 'BAD_PATH', 'prefix is a folder, ending with /.');
        const deleted = await files.removeMany(kind, usage.under(kind, asked.prefix, MOST_PATHS));
        return { deleted, more: usage.under(kind, asked.prefix, 1).length > 0 };
      },
    },

    // ---- Uploads
    {
      method: 'POST', path: '/v1/uploads', who: 'signedIn', tag: 'Uploads',
      summary: 'Begin a large upload', description: 'For files too large to send again from the start when a connection breaks. Beginning the same upload again gives back the one already under way, so nothing has to be remembered.\n\nMARP may begin one, and GPU workers for the kinds that allow it. One left alone for 7 days is forgotten.',
      body: { schema: object({ kind: text('Where it is going.'), path: text('Where it is going.'), size: count('How large the whole file is.'), sha256: text('The sha256 of the whole file.'), type: text('Its content type.', { default: 'application/octet-stream' }) }, ['kind', 'path', 'size', 'sha256']) },
      replies: { 201: { description: 'Send the file from `received` on.', schema: Upload }, 413: { description: 'Larger than the kind\'s whole limit.' }, 507: { description: 'The disk is too full.' } },
      async run({ req, who, mayWrite }) {
        const { kind, path: name, size, sha256, type = 'application/octet-stream' } = await readJson(req);
        if (typeof kind !== 'string' || typeof name !== 'string') throw refuse(400, 'BAD_UPLOAD', 'Say the kind and path.');
        await mayWrite(kind);
        if (!kinds.get(kind)) throw refuse(404, 'NO_SUCH_KIND', 'MARP has not set up that kind of file.');
        if (!Number.isSafeInteger(size) || size < 0) throw refuse(400, 'BAD_UPLOAD', 'size is a whole number of bytes.');
        if (!/^[0-9a-f]{64}$/i.test(sha256 || '')) throw refuse(400, 'SHA256_NEEDED', 'Send the sha256 of the whole file.');
        if (typeof type !== 'string' || !/^[\x20-\x7e]{1,200}$/.test(type)) throw refuse(400, 'BAD_UPLOAD', 'type is a content type.');
        const path = filePath(name.split('/').map(encodeURIComponent).join('/'));
        fits(kind, size);
        return { status: 201, body: uploads.describe(await uploads.begin({ kind, path, size, sha256: sha256.toLowerCase(), type }, owner(who))) };
      },
    },
    {
      method: 'GET', path: '/v1/uploads/{id}', who: 'signedIn', tag: 'Uploads',
      summary: 'Ask how an upload is getting on', description: 'After a broken connection, `received` is where to carry on from. After the last of it is sent, ask until `state` is `stored`.',
      params: [about.id], replies: { 200: { description: 'The upload.', schema: Upload } },
      async run({ id: uploadId, who }) { return uploads.describe(uploadOf(uploadId, who)); },
    },
    {
      method: 'PUT', path: '/v1/uploads/{id}', who: 'signedIn', tag: 'Uploads',
      summary: 'Send more of an upload', description: 'As much or as little as you like. Whatever arrives is kept, even if the connection then breaks.',
      params: [about.id, { in: 'query', name: 'from', schema: { type: 'integer', format: 'int64', default: 0 }, description: 'Where in the file this begins. It must be what `received` said.' }],
      body: { file: true }, replies: { 200: { description: 'What has arrived so far.', schema: Upload }, 409: { description: 'It carries on from somewhere else. `error.received` says where.' } },
      async run({ req, id: uploadId, who, query, mayWrite }) {
        const upload = uploadOf(uploadId, who);
        await mayWrite(upload.kind);
        const from = Number(query.get('from') || 0);
        if (from + Number(req.headers['content-length'] || 0) > upload.size) throw refuse(400, 'TOO_LONG', 'That is more than the file was said to hold.');
        await uploads.receive(upload, from, req);
        return uploads.describe(upload);
      },
    },
    {
      method: 'DELETE', path: '/v1/uploads/{id}', who: 'signedIn', tag: 'Uploads',
      summary: 'Give up an upload', description: 'Whatever arrived is deleted.', params: [about.id], replies: { 204: { description: 'It is gone.' }, 409: { description: 'All of it arrived and it is being stored.' } },
      async run({ id: uploadId, who }) { await uploads.giveUp(uploadOf(uploadId, who)); },
    },

    // ---- Kinds and limits
    {
      method: 'GET', path: '/v1/kinds', who: 'marp', tag: 'Kinds and limits',
      summary: 'List the kinds of file', description: 'With their settings and what each one uses.',
      replies: { 200: { description: 'Every kind.', schema: object({ kinds: list(Kind) }) } },
      async run() { return { kinds: kinds.list().map(({ name }) => describe(name)) }; },
    },
    {
      method: 'PUT', path: '/v1/kinds/{kind}', who: 'marp', newKind: true, tag: 'Kinds and limits',
      summary: 'Add or change a kind of file', description: '`maxBytes` left out means no limit. Anything else left out stays as it is. A lowered limit applies at once.\n\n**Kept for good, or limited, never both.** Files that cannot be made again are kept. Only files that can be made again may have a limit.',
      params: [about.kind], body: { schema: object(kindFields, ['workersMayWrite']) },
      replies: { 200: { description: 'The kind, and what a lowered limit removed.', schema: { allOf: [Kind, object({ removed: Removed })] } }, 409: { description: 'A limit on a kind that is kept, or un-keeping one that holds files.' } },
      async run({ req, kind }) {
        if (!isKindName(kind)) throw refuse(400, 'BAD_KIND', 'A kind is 2 to 40 lower-case letters, digits and hyphens.');
        const { workersMayWrite, keep, maxBytes = null, removeFirst } = await readJson(req);
        if (typeof workersMayWrite !== 'boolean') throw refuse(400, 'BAD_KIND', 'Say whether workersMayWrite is true or false.');
        if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) throw refuse(400, 'BAD_KIND', 'maxBytes is a whole number of bytes, or null for no limit.');
        if (keep !== undefined && typeof keep !== 'boolean') throw refuse(400, 'BAD_KIND', 'keep is true for files that cannot be made again, or false.');
        if (removeFirst !== undefined && !REMOVE_FIRST.includes(removeFirst)) throw refuse(400, 'BAD_KIND', `removeFirst is ${REMOVE_FIRST.join(' or ')}.`);
        const settled = kinds.settle(kind, { workersMayWrite, keep, maxBytes, removeFirst }, usage.of(kind).files);
        if (settled.refused) throw refuse(409, 'KEPT_FOR_GOOD', settled.refused);
        await store.ensureKind(kind);
        kinds.set(kind, settled);
        const removed = await usage.rotateFor(kind, ANSWER_WITHIN_MS);
        return { ...describe(kind), removed };
      },
    },
    {
      method: 'GET', path: '/v1/limits', who: 'marp', tag: 'Kinds and limits',
      summary: 'List the shared limits', description: 'Limits that several kinds are under together.',
      replies: { 200: { description: 'Every shared limit.', schema: object({ limits: list(Limit) }) } },
      async run() { return { limits: [...kinds.limits.keys()].map(describeLimit) }; },
    },
    {
      method: 'PUT', path: '/v1/limits/{name}', who: 'marp', tag: 'Kinds and limits',
      summary: 'Add or change a shared limit', description: 'One limit for several kinds, such as thumbnails and full frames. Applies at once.',
      params: [about.name], body: { schema: object(limitFields, ['kinds', 'maxBytes']) },
      replies: { 200: { description: 'The limit, and what it removed.', schema: { allOf: [Limit, object({ removed: Removed })] } }, 409: { description: 'One of the kinds is kept for good, not set up, or already has a limit.' } },
      async run({ req, name }) {
        if (!isKindName(name)) throw refuse(400, 'BAD_LIMIT', 'A name is 2 to 40 lower-case letters, digits and hyphens.');
        const { kinds: names, maxBytes, reduceToPercent = 90, takeFrom = TAKE_FROM[0] } = await readJson(req);
        if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length) throw refuse(400, 'BAD_LIMIT', 'kinds is a list of the kinds that share the limit.');
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw refuse(400, 'BAD_LIMIT', 'maxBytes is a whole number of bytes.');
        if (!Number.isInteger(reduceToPercent) || reduceToPercent < 50 || reduceToPercent > 99) throw refuse(400, 'BAD_LIMIT', 'reduceToPercent is a whole number from 50 to 99.');
        if (!TAKE_FROM.includes(takeFrom)) throw refuse(400, 'BAD_LIMIT', `takeFrom is ${TAKE_FROM.join(' or ')}.`);
        const settled = kinds.settleLimit(name, { kinds: names, maxBytes, reduceToPercent, takeFrom });
        if (settled.refused) throw refuse(409, 'LIMIT_REFUSED', settled.refused);
        kinds.setLimit(name, settled);
        const removed = await usage.rotateFor(names[0], ANSWER_WITHIN_MS);
        return { ...describeLimit(name), removed };
      },
    },
    {
      method: 'DELETE', path: '/v1/limits/{name}', who: 'marp', tag: 'Kinds and limits',
      summary: 'Take a shared limit away', description: 'No files are touched.', params: [about.name], replies: { 204: { description: 'It is gone.' } },
      async run({ name }) { kinds.setLimit(name, null); },
    },
    {
      method: 'GET', path: '/v1/removals', who: 'marp', tag: 'Kinds and limits',
      summary: 'Ask which files were removed to stay within a limit', description: 'So that MARP can make them again when they are wanted. Keep `last`, and send it as `after` next time.\n\nWhen `complete` is false, or `server` is not the one it was, some removals are unknown: check the files themselves with `/v1/check`.',
      params: [{ in: 'query', name: 'after', schema: { type: 'integer', format: 'int64', default: 0 }, description: 'The last number you have seen.' }, { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: MOST_PATHS, default: 1000 } }],
      replies: { 200: { description: 'What went, oldest first.', schema: object({ server: text('This server\'s id.'), removed: list(object({ number: count('Counts up by one.'), at: text('When.', { format: 'date-time' }), kind: text('The kind.'), path: text('The path.') })), last: count('Send this as `after` next time.'), more: flag('There are more now.'), complete: flag('Nothing since `after` has been forgotten.') }) } },
      async run({ query }) {
        return { server: id, ...removals.since(wholeNumber(query.get('after'), 0, 0, Number.MAX_SAFE_INTEGER, 'after'), wholeNumber(query.get('limit'), 1000, 1, MOST_PATHS, 'limit')) };
      },
    },

    // ---- Backups
    {
      method: 'GET', path: '/v1/backups', who: 'marp', tag: 'Backups',
      summary: 'List where backups go', description: 'With how your own files there are.',
      replies: { 200: { description: 'The locations.', schema: object({ backups: list(Backup) }) } },
      async run({ who }) { return { backups: await backups.status(Boolean(who.manages)) }; },
    },
    {
      method: 'POST', path: '/v1/backups', who: 'manager', tag: 'Backups',
      summary: 'Back up to a folder', description: 'A folder of its own is made inside it. The copies are ordinary files. A file that MARP deletes or replaces stays there for 30 days.\n\nA folder that holds a backup already is refused with `BACKUP_FOUND`, and `error.found` says whose. Ask again with `carryOn`: the `dir` of one to take over, as after this server was rebuilt, or null to begin a new one beside it.',
      body: { schema: object({ folder: text('The whole path of a folder that is there.'), kinds: list({ type: 'string' }, 'Which of your kinds go there. One that is not set up yet may be named.'), name: text('What to call it.'), carryOn: orNull(text('A backup to take over.')) }, ['folder', 'kinds']) },
      replies: { 201: { description: 'It is backing up.', schema: object({ backups: list(Backup) }) }, 403: { description: 'This server may not write there.' }, 409: { description: 'There is a backup there already, or backups go there already, or it is where the files are.' } },
      async run({ req }) {
        const { folder, kinds: names, name, carryOn } = await readJson(req);
        if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 100)) throw refuse(400, 'BAD_NAME', 'name is up to 100 characters.');
        if (carryOn !== undefined && carryOn !== null && typeof carryOn !== 'string') throw refuse(400, 'BAD_FOLDER', 'carryOn is the dir of a backup, or null.');
        const location = await locations.settle({ folder, name: name?.trim() });
        await backups.set(location, names, carryOn, () => locations.add(location));
        return { status: 201, body: { backups: await backups.status(true) } };
      },
    },
    {
      method: 'PUT', path: '/v1/backups/{id}', who: 'marp', tag: 'Backups',
      summary: 'Say which of your files go to a location', description: 'What is already there of a kind taken off stays, but is not kept up. Only the MARP that manages this server may change the name.',
      params: [{ ...about.id, description: 'The location\'s id.' }], body: { schema: object({ kinds: list({ type: 'string' }, 'Which of your kinds go there.'), name: text('What to call it.') }) },
      replies: { 200: { description: 'As it is now.', schema: object({ backups: list(Backup) }) }, 404: { description: 'There is no such location.' } },
      async run({ req, who, id: location }) {
        const found = locations.get(location);
        if (!found) throw refuse(404, 'NOT_FOUND', 'There is no such backup location.');
        const { kinds: names, name } = await readJson(req);
        if (name !== undefined) {
          if (!who.manages) throw refuse(403, 'NOT_ALLOWED', 'Only the MARP that manages this file server may do that.');
          if (typeof name !== 'string' || !name.trim() || name.length > 100) throw refuse(400, 'BAD_NAME', 'name is up to 100 characters.');
          locations.rename(location, name.trim());
        }
        if (names !== undefined) await backups.set(found, names, null);
        return { backups: await backups.status(Boolean(who.manages)) };
      },
    },
    {
      method: 'DELETE', path: '/v1/backups/{id}', who: 'manager', tag: 'Backups',
      summary: 'Stop backing up to a location', description: 'For every MARP. What is there stays there.', params: [{ ...about.id, description: 'The location\'s id.' }],
      replies: { 204: { description: 'It is no longer used.' }, 404: { description: 'There is no such location.' } },
      async run({ id: location }) {
        if (!locations.get(location)) throw refuse(404, 'NOT_FOUND', 'There is no such backup location.');
        await areas.forgetLocation(location);
      },
    },
    {
      method: 'POST', path: '/v1/backups/{id}/restore', who: 'marp', tag: 'Backups',
      summary: 'Put back files this server has lost', description: 'And those it holds that are damaged. A good file is never replaced. It carries on by itself: `restoring` says how far it is.', params: [{ ...about.id, description: 'The location\'s id.' }],
      replies: { 200: { description: 'It has begun.', schema: object({ backups: list(Backup) }) }, 409: { description: 'The drive is not there.' } },
      async run({ who, id: location }) {
        await backups.restore(location);
        return { backups: await backups.status(Boolean(who.manages)) };
      },
    },
    {
      method: 'GET', path: '/v1/folders', who: 'manager', tag: 'Backups',
      summary: 'Look through this computer\'s drives and folders', description: 'For choosing where backups go. Without `in`, the drives. Only the names of folders are given, never of files.',
      params: [{ in: 'query', name: 'in', schema: { type: 'string' }, description: 'The whole path of a folder.' }],
      replies: { 200: { description: 'The drives, or a folder.', schema: { oneOf: [object({ drives: list(object({ path: text('Where it is.'), name: orNull(text('What it is called.')), kind: text('What sort it is.', { enum: ['disk', 'removable', 'network', 'google drive'] }), totalBytes: orNull(count('Its size. Null when it is not answering.')), freeBytes: orNull(count('Free on it.')) })) }), Folder] } }, 403: { description: 'This server may not open it.' }, 404: { description: 'It is not there.' } },
      async run({ query }) { return query.get('in') ? look(query.get('in')) : { drives: await locations.drives() }; },
    },
    {
      method: 'POST', path: '/v1/folders', who: 'manager', tag: 'Backups',
      summary: 'Make a folder', description: 'Inside one that is there.', body: { schema: object({ in: text('The whole path of the folder to make it in.'), name: text('Its name.') }, ['in', 'name']) },
      replies: { 201: { description: 'The new folder.', schema: Folder }, 409: { description: 'It is there already.' } },
      async run({ req }) { const asked = await readJson(req); return { status: 201, body: await make(asked.in, asked.name) }; },
    },

    // ---- The MARPs it works for
    {
      method: 'GET', path: '/v1/marps', who: 'marp', tag: 'MARPs',
      summary: 'List the MARPs this server works for', description: 'The MARP that manages this server sees all of them. Any other sees only itself.',
      replies: { 200: { description: 'The MARPs.', schema: object({ marps: list(Marp) }) } },
      async run({ who }) { return { marps: who.manages ? areas.list() : [areas.describe(area)] }; },
    },
    {
      method: 'POST', path: '/v1/marps', who: 'manager', tag: 'MARPs',
      summary: 'Work for another MARP', description: 'It gets an area of its own, and is phoned at once. An administrator there decides whether to use this server.',
      body: { schema: object({ url: text('Its address and port.', { example: 'https://192.0.2.10:3000' }), phoneHome: flag('Phone it. If not, that MARP cannot learn of this server.') }, ['url']) },
      replies: { 201: { description: 'It is there.', schema: Marp }, 400: { description: 'Not an address.' }, 409: { description: 'It is there already.' } },
      async run({ req }) {
        const { url, phoneHome = true } = await readJson(req);
        if (typeof phoneHome !== 'boolean') throw refuse(400, 'BAD_MARP', 'phoneHome is true or false.');
        return { status: 201, body: await areas.add({ url, phoneHome }) };
      },
    },
    {
      method: 'PUT', path: '/v1/marps/{id}', who: 'marp', tag: 'MARPs',
      summary: 'Change how a MARP is phoned', description: 'Anything left out stays as it is. The MARP that manages this server may change any of them, and another only whether it is phoned itself. `manages` hands this server over to that MARP.', params: [{ ...about.id, description: 'The MARP\'s id here.' }],
      body: { schema: object({ phoneHome: flag('Phone it every few seconds.'), url: text('Where it has moved to. It keeps its files.'), trustAgain: flag('Its certificate was changed on purpose: remember the new one.'), manages: flag('Only true: it manages this server from now on.') }) },
      replies: { 200: { description: 'As it is now.', schema: Marp }, 404: { description: 'This server does not work for it.' } },
      async run({ id: marp, req, who }) {
        const wanted = await readJson(req);
        if (!who.manages && (marp !== area.record.id || wanted.url !== undefined || wanted.trustAgain !== undefined || wanted.manages !== undefined)) throw refuse(403, 'NOT_ALLOWED', 'Only the MARP that manages this file server may do that.');
        for (const name of ['phoneHome', 'trustAgain']) if (wanted[name] !== undefined && typeof wanted[name] !== 'boolean') throw refuse(400, 'BAD_MARP', `${name} is true or false.`);
        if (wanted.manages !== undefined && wanted.manages !== true) throw refuse(400, 'BAD_MARP', 'manages is only ever true: hand it to another MARP instead.');
        const changed = areas.change(marp, wanted);
        return wanted.manages ? areas.handOver(marp) : changed;
      },
    },
    {
      method: 'DELETE', path: '/v1/marps/{id}', who: 'manager', tag: 'MARPs',
      summary: 'Stop working for a MARP', description: 'Refused while it has files here.', params: [{ ...about.id, description: 'The MARP\'s id here.' }],
      replies: { 204: { description: 'It is gone.' }, 404: { description: 'This server does not work for it.' }, 409: { description: 'It has files here, or it manages this server.' } },
      async run({ id: marp }) { await areas.remove(marp); },
    },

    // ---- The server
    {
      method: 'GET', path: '/v1/status', who: 'marp', tag: 'The server',
      summary: 'How the file server is', description: 'Its disk, its storage engine, and its backups.',
      replies: { 200: { description: 'How it is.', schema: Status } },
      async run({ who }) { return { id, area: area.record.id, manages: Boolean(who.manages), version, startedAt, storage: { state: engine.state, restarts: engine.restarts }, disk: { ...await disk(), keepFreeBytes: minFreeBytes }, backups: await backups.status(Boolean(who.manages)) }; },
    },
    {
      method: 'GET', path: '/healthz', who: 'anyone', tag: 'The server',
      summary: 'Is it up?', description: 'For a monitor. No sign-in.',
      replies: { 200: { description: 'It is up.', schema: object({ ok: flag('True.') }) }, 503: { description: 'Its storage engine is not running.' } },
      async run() { const ok = engine.state === 'running'; return { status: ok ? 200 : 503, body: { ok } }; },
    },
  ];
}
