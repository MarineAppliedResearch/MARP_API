/**
 * The MARP File Servers (MARP#40): how they join and phone home, and the admin page's File
 * servers section.
 *
 * @fileoverview File servers: joining, reporting and setting up.
 * @module routes/file-servers
 */

'use strict';

const { registerVersionedRoute } = require('./lib/register-versioned-route');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');
const { ApiError, ERROR_CODES, asyncHandler } = require('../middleware/error-contract.middleware');
const { requireAuthenticated } = require('../middleware/require-permission.middleware');
const joining = require('../service/file-servers/joining.service');
const updates = require('../service/file-servers/updates');

const TAGS = ['File storage'];
const string = (description, more = {}) => ({ type: 'string', description, ...more });
const idParameter = { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The file server.' };
const body = (properties, required = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', ...(required.length ? { required } : {}), properties } } } });
const userOf = (req) => (req.principal && req.principal.type === 'user' ? req.principal.id : null);

const report = {
    name: string('What it calls itself.'), version: string('Its version.'), port: { type: 'integer', description: 'The port it listens on.' }, secure: { type: 'boolean', description: 'It answers https.' },
    address: string('Where to reach it, when that is not where it calls from.', { nullable: true }), certificate: string('Its own certificate, which MARP remembers.', { nullable: true }),
    disk: { type: 'object', properties: { total_bytes: { type: 'integer', format: 'int64' }, free_bytes: { type: 'integer', format: 'int64' }, keep_free_bytes: { type: 'integer', format: 'int64' } } },
    storage_state: string('Its storage engine: `starting`, `running`, `restarting` or `stopped`.'),
    commit: string('Which version it runs.', { nullable: true }), release: { type: 'integer', format: 'int64', description: 'When that version was made, in seconds.' },
    update_state: string('How updating goes: `current`, `fetching`, `restarting`, `failed`, or `by hand` when it does not update itself.'), update_reason: string('Why it failed.', { nullable: true }),
};
const answer = { 200: { description: 'Every file server, and how each group of files is arranged.' }, 400: { $ref: '#/components/responses/BadRequestError' }, 404: { $ref: '#/components/responses/NotFoundError' }, 409: { description: 'It cannot be done now. The message says why.' } };

module.exports = function registerFileServerRoutes(app) {
    // No sign-in, as for a GPU worker. It holds nothing until an administrator uses it.
    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/file-servers/join',
        summary: 'Join a file server',
        description: 'A file server says who it is and is given a credential of its own, once. It then waits on the admin page: until an administrator uses it, MARP stores nothing on it and does not connect to it. Joining again replaces the credential.',
        tags: TAGS,
        requestBody: body({ server_id: string('Its own id, which never changes.'), area: string('What it calls this MARP.'), key: string('What it will know this MARP by, at least 32 characters.'), ...report }, ['server_id', 'area', 'key', 'name', 'port']),
        responses: { 201: { description: '`credential`, `state`, `marp_name` and `heartbeat_seconds`.' }, 400: { $ref: '#/components/responses/BadRequestError' }, 409: { description: 'It joined before with another key, and is in use.' }, 429: { description: 'Too many are waiting.' } },
        handler: asyncHandler(async (req, res) => { res.status(201).json(await joining.join(req.body || {}, req.socket.remoteAddress)); }),
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/file-servers/heartbeat',
        summary: 'Say how a file server is',
        description: 'Sent every `heartbeat_seconds` with the credential from joining.',
        tags: TAGS,
        requestBody: body(report, ['name', 'port']),
        responses: { 200: { description: '`state` is `waiting` or `used`. `program`, when there is one, is a newer version of the file server to change to.' }, 401: { $ref: '#/components/responses/UnauthorizedError' }, 403: { description: 'Not a file server\'s credential. It should join again.' }, 410: { description: 'An administrator removed it.' } },
        handler: [requireAuthenticated(), asyncHandler(async (req, res) => { res.json(await joining.heartbeat(req.principal.type === 'service' ? req.principal.tokenId : null, req.body || {}, req.socket.remoteAddress)); })],
    });

    const tokenOf = (req) => (req.principal.type === 'service' ? req.principal.tokenId : null);
    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/file-servers/program',
        summary: 'The version of the file server that MARP carries',
        description: 'For a file server in use here, which changes to it when it is newer than its own. A larger `release` is newer.',
        tags: TAGS,
        responses: { 200: { description: '`commit`, `release` and `files`, each with its `path`, `size` and `sha256`.' }, 401: { $ref: '#/components/responses/UnauthorizedError' }, 403: { description: 'Not a file server in use here.' }, 404: { description: 'This MARP carries none.' } },
        handler: [requireAuthenticated(), asyncHandler(async (req, res) => { res.json(await joining.programFor(tokenOf(req))); })],
    });
    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/file-servers/program/:sha256',
        summary: 'One file of it',
        description: 'By its sha256, from the list.',
        tags: TAGS,
        parameters: [{ in: 'path', name: 'sha256', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'The file.', content: { 'application/octet-stream': {} } }, 401: { $ref: '#/components/responses/UnauthorizedError' }, 403: { description: 'Not a file server in use here.' }, 404: { $ref: '#/components/responses/NotFoundError' } },
        handler: [requireAuthenticated(), asyncHandler(async (req, res) => {
            await joining.programFor(tokenOf(req));
            const file = updates.fileOf(req.params.sha256);
            if (!file) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'It has no such file.');
            res.type('application/octet-stream').sendFile(file);
        })],
    });

    /** Every change answers with how everything is afterwards, so the page never has to guess. */
    const admin = (method, path, summary, description, more, work) => registerVersionedRoute(app, {
        method, permission: 'admin', path: `/api/admin/file-servers${path}`, summary, description, tags: TAGS, responses: answer, ...more,
        handler: asyncHandler(async (req, res) => {
            if (work) await work(req.params, req.body || {}, userOf(req));
            res.json(await joining.overview());
        }),
    });
    const one = { parameters: [idParameter] };

    admin('get', '', 'The file servers, and which files each keeps', 'Answers even when they do not, with `answering` false and why. No key is ever included.', {}, null);
    admin('put', '/:id', 'Change a file server\'s settings', 'Anything left out stays as it is. `publicUrl` is the https address where browsers can reach it, which then sends them files itself; null has MARP pass them on. `address` is where MARP reaches it; null is wherever it calls from.', {
        ...one, requestBody: body({ name: string('What to call it.'), address: string('Address and port.', { nullable: true }), publicUrl: string('Address and port.', { nullable: true }), phoneHome: { type: 'boolean', description: 'It reports to this MARP every few seconds.' } }),
    }, ({ id }, wanted, user) => joining.change(id, wanted, user));
    admin('post', '/:id/use', 'Start using a file server that has joined', 'MARP first checks that it can reach it. It then takes new files of every group that is spread.', one, ({ id }, _, user) => joining.use(id, user));
    admin('post', '/:id/empty', 'Hand a file server\'s files to the others', 'In the background. Each file is deleted from it once another has it. The files of the last one go to MARP itself.', one, ({ id }, _, user) => joining.empty(id, user));
    admin('post', '/:id/remove', 'Remove a file server', 'Refused while it holds files of this MARP. It stays removed however often it asks to join.', one, ({ id }, _, user) => joining.remove(id, user));
    admin('post', '/:id/allow', 'Let a removed file server wait to be used again', 'It is used once an administrator says so.', one, ({ id }, _, user) => joining.allowBack(id, user));
    admin('put', '/groups/:group', 'Say which file servers keep a group of files', '`spread` puts each file on one of them, for more room. `mirror` puts each file on all of them, so they share the work. Files move in the background, and can be used all the while.', {
        parameters: [{ in: 'path', name: 'group', required: true, schema: { type: 'string' }, example: 'raw-files' }],
        requestBody: body({ mode: string('One, or all.', { enum: ['spread', 'mirror'] }), servers: { type: 'array', items: { type: 'integer' } } }, ['mode', 'servers']),
    }, ({ group }, wanted, user) => joining.arrange(group, wanted, user, { byHand: true }));

    const backupParameter = { in: 'path', name: 'backup', required: true, schema: { type: 'string' }, description: 'The backup location, by its id on that file server.' };
    const groupsField = { type: 'array', items: { type: 'string' }, description: 'The groups of files that go there.', example: ['raw-files', 'models'] };
    const folderAnswers = { 200: { description: '`drives`, or `folder`, `up` and `folders`, with the free space.' }, 403: { description: 'It may not open that folder, or this MARP does not manage it.' }, 404: { $ref: '#/components/responses/NotFoundError' }, 409: { description: 'It is not in use.' } };
    registerVersionedRoute(app, {
        method: 'get', permission: 'admin', path: '/api/admin/file-servers/:id/folders', tags: TAGS, responses: folderAnswers,
        summary: 'Look through the drives and folders of a file server\'s computer', description: 'For choosing where backups go. Without `in`, the drives. Files are never listed. Only for a file server this MARP manages.',
        parameters: [idParameter, { in: 'query', name: 'in', schema: { type: 'string' }, description: 'The whole path of a folder.' }],
        handler: asyncHandler(async (req, res) => { res.json(await joining.folders(req.params.id, typeof req.query.in === 'string' ? req.query.in : null)); }),
    });
    registerVersionedRoute(app, {
        method: 'post', permission: 'admin', path: '/api/admin/file-servers/:id/folders', tags: TAGS, responses: folderAnswers,
        summary: 'Make a folder on a file server\'s computer', description: 'Answers with the new folder.', parameters: [idParameter], requestBody: body({ in: string('The whole path of the folder to make it in.'), name: string('Its name.') }, ['in', 'name']),
        handler: asyncHandler(async (req, res) => { res.json(await joining.makeFolder(req.params.id, req.body || {})); }),
    });
    admin('post', '/:id/backups', 'Back up a file server to a folder', 'On any drive of its computer. Unless `groups` says otherwise, everything that cannot be made again goes there. A folder with a backup in it already is refused with `BACKUP_FOUND`, and `details` says whose. Ask again with `carryOn`: the `dir` of one to take over, or null to begin another.', {
        ...one, requestBody: body({ folder: string('The whole path of the folder.'), name: string('What to call it.'), groups: groupsField, carryOn: string('A backup to take over.', { nullable: true }) }, ['folder']),
    }, ({ id }, wanted) => joining.addBackup(id, wanted));
    admin('put', '/:id/backups/:backup', 'Say which files go to a backup', 'What is already there of a group taken off stays, but is not kept up.', { parameters: [idParameter, backupParameter], requestBody: body({ groups: groupsField, name: string('What to call it.') }) }, ({ id, backup }, wanted) => joining.changeBackup(id, backup, wanted));
    admin('post', '/:id/backups/:backup/remove', 'Stop backing up to a folder', 'What is there stays there.', { parameters: [idParameter, backupParameter] }, ({ id, backup }) => joining.removeBackup(id, backup));
    admin('post', '/:id/backups/:backup/restore', 'Put back files a file server has lost', 'And those it holds that are damaged. A good file is never replaced. It carries on in the background: `restoring` says how far it is.', { parameters: [idParameter, backupParameter] }, ({ id, backup }) => joining.restoreBackup(id, backup));

    const marpParameter = { in: 'path', name: 'marp', required: true, schema: { type: 'string' }, description: 'The other MARP, by its id on that file server.' };
    admin('post', '/:id/marps', 'Have a file server work for another MARP too', 'That MARP gets an area of its own there, and neither sees the other\'s files. An administrator there still has to use it. Only for a file server this MARP manages.', { ...one, requestBody: body({ address: string('The other MARP\'s address and port.', { example: 'https://192.0.2.10:3000' }) }, ['address']) }, ({ id }, wanted) => joining.addMarp(id, wanted));
    admin('put', '/:id/marps/:marp', 'Change how a file server phones another MARP', 'Whether it does, where that MARP has moved to, or that its new certificate is to be trusted.', { parameters: [idParameter, marpParameter], requestBody: body({ phoneHome: { type: 'boolean' }, url: string('Its new address.'), trustAgain: { type: 'boolean' } }) }, ({ id, marp }, wanted) => joining.changeMarp(id, marp, wanted));
    admin('post', '/:id/marps/:marp/remove', 'Have a file server stop working for another MARP', 'Refused while that MARP has files there.', { parameters: [idParameter, marpParameter] }, ({ id, marp }) => joining.removeMarp(id, marp));
};
