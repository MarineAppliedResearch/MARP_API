'use strict';

const controller = require('../controller/worker_provisioning.controller');
const workerFiles = require('../service/worker-files.service');
const { ApiError, ERROR_CODES, asyncHandler } = require('../middleware/error-contract.middleware');
const { requirePermission } = require('../middleware/require-permission.middleware');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');

const TAG = 'V2 · Worker Provisioning';

function userId(req) {
    return req.principal && req.principal.type === 'user' ? req.principal.id : null;
}

module.exports = function registerWorkerProvisioningRoutes(app) {
    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/worker-activation-codes',
        summary: 'Create a one-time worker activation code',
        description: 'Creates a short-lived code returned once. Requires `admin`.',
        tags: [TAG],
        requestBody: {
            required: false,
            content: { 'application/json': { schema: { type: 'object', properties: {
                label: { type: 'string', maxLength: 255 },
                ttl_minutes: { type: 'integer', minimum: 1, maximum: 10080, default: 60 },
            } } } },
        },
        responses: { 201: { description: 'Activation code created.' } },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.status(201).json(await controller.createActivationCode(req.body || {}, userId(req)));
        })],
    });

    // Deliberately unauthenticated: the one-time activation code is the
    // credential. It is consumed transactionally and cannot be replayed.
    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/workers/activate',
        summary: 'Join a worker, with or without an activation code',
        description: 'Returns one worker-specific bearer credential once. With no activation code the worker joins openly and an administrator removes one that should not be there; a code that is given must be valid, and is spent.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: {
                type: 'object',
                required: ['local_id', 'name', 'platform', 'architecture', 'compute_runtime'],
                properties: {
                    activation_code: { type: 'string', maxLength: 128 },
                    local_id: { type: 'string', maxLength: 128 },
                    name: { type: 'string', maxLength: 255 },
                    platform: { type: 'string', maxLength: 32 },
                    architecture: { type: 'string', maxLength: 32 },
                    compute_runtime: { type: 'string', maxLength: 32 },
                    worker_version: { type: 'string', maxLength: 64 },
                },
            } } },
        },
        responses: { 201: { description: 'Worker activated.' }, 401: { $ref: '#/components/responses/UnauthorizedError' } },
        handler: asyncHandler(async (req, res) => {
            res.status(201).json(await controller.activate(req.body || {}));
        }),
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/worker-releases',
        summary: 'Approve worker release metadata',
        description: 'Registers an immutable package URL, size and SHA-256. Requires `admin`.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: {
                type: 'object',
                required: ['version', 'platform', 'architecture', 'compute_runtime', 'download_url', 'size_bytes', 'sha256'],
                properties: {
                    version: { type: 'string', maxLength: 64 },
                    platform: { type: 'string', maxLength: 32 },
                    architecture: { type: 'string', maxLength: 32 },
                    compute_runtime: { type: 'string', maxLength: 32 },
                    download_url: { type: 'string', format: 'uri' },
                    size_bytes: { type: 'integer', minimum: 1 },
                    sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
                },
            } } },
        },
        responses: { 201: { description: 'Release approved.' } },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.status(201).json(await controller.registerRelease(req.body || {}, userId(req)));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-releases',
        summary: 'List approved worker releases',
        description: 'Lists platform and runtime-specific packages an operator may target. Requires `admin`.',
        tags: [TAG],
        responses: { 200: { description: 'Approved releases, newest approval first.' } },
        handler: [requirePermission('admin'), asyncHandler(async (_req, res) => {
            res.json(await controller.listReleases());
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-releases/published',
        summary: 'See the newest worker version MARP hosts',
        description: 'Says which worker version was added last, whether workers are being offered it, and how many of the files an install downloads MARP has its own copy of. `version` is null when there is none. Requires `admin`.',
        tags: [TAG],
        responses: { 200: { description: '`{version, approved, copies}`.' } },
        handler: [requirePermission('admin'), asyncHandler(async (_req, res) => {
            res.json(await controller.newestPublished());
        })],
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/worker-releases/published',
        summary: 'Offer a worker version to every worker',
        description: 'Approves a version MARP hosts for each runtime it serves. Workers take it at their next check-in, once their jobs are done. Approving a version again asks those that do not have it once more. A worker from before 0.1.40 cannot update itself and is not asked. Requires `admin`.',
        tags: [TAG],
        requestBody: {
            required: false,
            content: { 'application/json': { schema: {
                type: 'object',
                properties: { version: { type: 'string', maxLength: 64, description: 'The newest there is when left out.' } },
            } } },
        },
        responses: {
            200: { description: '`{version, releases, asked}`: one release per runtime, and how many workers were asked.' },
            404: { description: 'MARP does not have that version.' },
        },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.json(await controller.approvePublished(req.body || {}, userId(req)));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'put',
        path: '/api/v2/gpu/worker-versions/files/:sha256',
        summary: 'Send one of a worker version\'s own files',
        description: 'Takes in an update package or an installer, before the version that names it. The body is the file. It is kept only when it hashes to `sha256`. Sending one MARP has already changes nothing. Requires `admin`.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'sha256', required: true, schema: { type: 'string', pattern: '^[0-9a-f]{64}$' } }],
        requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: { 200: { description: '`{sha256, stored}`; `stored` is false when it was there already.' } },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.json(await workerFiles.receive(req.params.sha256, req));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/worker-versions',
        summary: 'Add a worker version to MARP',
        description: 'Takes the `release.json` a worker build writes, once the files it names as its own have been sent. MARP then fetches its own copy of everything the version\'s installer downloads, in the background, checking each against its SHA-256. A version workers are already offered cannot be changed. Requires `admin`.',
        tags: [TAG],
        requestBody: { required: true, content: { 'application/json': { schema: {
            type: 'object', required: ['version', 'platform', 'architecture'],
            properties: {
                version: { type: 'string', maxLength: 128 },
                platform: { type: 'string', maxLength: 128 },
                architecture: { type: 'string', maxLength: 128 },
                compute_runtimes: { type: 'array', items: { type: 'string' }, description: 'Needed with a package.' },
                package: { type: 'object', description: 'What an installed worker updates from: `{name, size_bytes, sha256}`.' },
                installer: { type: 'object', description: 'What a new computer runs: `{name, size_bytes, sha256}`.' },
                downloads: { type: 'array', items: { type: 'object' }, description: 'What an install fetches: `{name, url, size_bytes, sha256}` each.' },
            },
        } } } },
        responses: {
            201: { description: '`{version, platform, architecture}`.' },
            409: { description: 'Workers are already offered that version, and this is a different one.' },
        },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            const { version, platform, architecture } = await workerFiles.addVersion(req.body, userId(req));
            workerFiles.collect().catch((error) => console.error(`Copying what the worker downloads failed: ${error.message}`));
            res.status(201).json({ version, platform, architecture });
        })],
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/worker-versions/copies',
        summary: 'Fetch what MARP has no copy of yet',
        description: 'Starts fetching whatever the newest worker versions download and MARP does not have. Answers at once; `GET` on the same address says how far it has got. Requires `admin`.',
        tags: [TAG],
        responses: { 202: { description: 'Started, or already going.' } },
        handler: [requirePermission('admin'), asyncHandler(async (_req, res) => {
            workerFiles.collect().catch((error) => console.error(`Copying what the worker downloads failed: ${error.message}`));
            res.status(202).json({ started: true });
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-versions/copies',
        summary: 'See how fetching MARP\'s copies is going',
        description: 'How many of the files an install downloads MARP has its own copy of, and what is on its way now. Requires `admin`.',
        tags: [TAG],
        responses: { 200: { description: '`{files, bytes, have, have_bytes, collecting, cancelled, arriving, failed}`. `arriving` is a list of `{name, size_bytes, received}` and `failed` of `{name, error}`.' } },
        handler: [requirePermission('admin'), asyncHandler(async (_req, res) => {
            res.json(await workerFiles.copies());
        })],
    });

    registerOpenApiRoute(app, {
        method: 'delete',
        path: '/api/v2/gpu/worker-versions/copies',
        summary: 'Stop fetching MARP\'s copies',
        description: 'Stops what `POST` on the same address, or adding a version, started. Files that had arrived whole are kept, and starting again fetches the rest. Requires `admin`.',
        tags: [TAG],
        responses: { 200: { description: 'What there is now, as `GET` says it.' } },
        handler: [requirePermission('admin'), asyncHandler(async (_req, res) => {
            await workerFiles.stopCollecting();
            res.json(await workerFiles.copies());
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-installers',
        summary: 'List the worker installers MARP has',
        description: 'The newest installer for each platform. Requires `jobs:read`.',
        tags: [TAG],
        responses: { 200: { description: 'A list of `{platform, version, name, size_bytes}`.' } },
        handler: [requirePermission('jobs:read'), asyncHandler(async (_req, res) => {
            res.json(await workerFiles.installers());
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-installers/:platform',
        summary: 'Download the worker installer',
        description: 'The newest installer for a platform. For somebody signed in, because an installer can carry a code that joins a worker to MARP. Requires `jobs:read`.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'platform', required: true, schema: { type: 'string', enum: ['windows', 'linux'] } }],
        responses: {
            200: { description: 'The installer.', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
            404: { $ref: '#/components/responses/NotFoundError' },
        },
        handler: [requirePermission('jobs:read'), asyncHandler(async (req, res) => {
            if (!await workerFiles.sendInstaller(req, res, req.params.platform)) {
                throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'MARP has no installer for that yet.');
            }
        })],
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/workers/:id/logs',
        summary: 'Send lines of a worker\'s log',
        description: 'Records what a worker says about itself. A line is keyed on the run and its number in it, so a batch sent twice is recorded once. Kept for a limited time and number per worker. Requires `jobs:execute` and the credential bound to this worker.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: {
                type: 'object',
                required: ['lines'],
                properties: {
                    worker_version: { type: 'string', maxLength: 64 },
                    lines: { type: 'array', maxItems: 200, items: {
                        type: 'object',
                        required: ['run', 'seq', 'at', 'level', 'message'],
                        properties: {
                            run: { type: 'string', maxLength: 40, description: 'One start of the worker.' },
                            seq: { type: 'integer', minimum: 0 },
                            at: { type: 'string', format: 'date-time' },
                            level: { type: 'string', enum: ['info', 'warning', 'error', 'critical'] },
                            message: { type: 'string' },
                        },
                    } },
                },
            } } },
        },
        responses: { 200: { description: '`{stored}`, how many lines were new.' } },
        handler: [requirePermission('jobs:execute'), asyncHandler(async (req, res) => {
            await controller.authorizeWorker(req.params.id, req.principal);
            res.json(await controller.recordLogs(req.params.id, req.body || {}));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/worker-logs',
        summary: 'Read workers\' logs',
        description: 'What the workers have said about themselves, newest first, for one worker or all of them. Pass the answer\'s `next_before` as `before` for the lines before these.',
        tags: [TAG],
        parameters: [
            { in: 'query', name: 'worker_id', required: false, schema: { type: 'integer' }, description: 'One worker; all of them when left out.' },
            { in: 'query', name: 'problems', required: false, schema: { type: 'boolean' }, description: 'Only warnings and errors.' },
            { in: 'query', name: 'before', required: false, schema: { type: 'integer' }, description: 'Only lines recorded before this one.' },
            { in: 'query', name: 'limit', required: false, schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
        ],
        responses: { 200: { description: '`{lines, next_before}`.' } },
        handler: [requirePermission('jobs:read'), asyncHandler(async (req, res) => {
            res.json(await controller.readLogs(req.query));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/gpu/workers/:id/update',
        summary: 'Inspect one worker update state',
        description: 'Returns the installed release, durable state, last message, and selected target. Requires `admin`.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'Worker update state.' } },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.json(await controller.getWorkerUpdate(req.params.id));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'put',
        path: '/api/v2/gpu/workers/:id/desired-release',
        summary: 'Request a worker update',
        description: 'Stores the operator-selected release target. Requires `admin`.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: {
                type: 'object', required: ['release_id'],
                properties: { release_id: { type: 'integer' } },
            } } },
        },
        responses: { 200: { description: 'Update requested.' } },
        handler: [requirePermission('admin'), asyncHandler(async (req, res) => {
            res.json(await controller.setDesiredRelease(req.params.id, req.body || {}));
        })],
    });

    registerOpenApiRoute(app, {
        method: 'post',
        path: '/api/v2/gpu/workers/:id/check-in',
        summary: 'Report installed release and discover updates',
        description: 'Records platform, compute runtime, version and update state and returns approved release metadata. Requires `jobs:execute` and the credential bound to this worker.',
        tags: [TAG],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: {
                type: 'object',
                required: ['installed_version', 'platform', 'architecture', 'compute_runtime'],
                properties: {
                    installed_version: { type: 'string', maxLength: 64 },
                    platform: { type: 'string', maxLength: 32 },
                    architecture: { type: 'string', maxLength: 32 },
                    compute_runtime: { type: 'string', maxLength: 32 },
                    update_state: { type: 'string', enum: ['current', 'update_available', 'update_requested', 'updating', 'succeeded', 'failed', 'rolled_back'] },
                    update_message: { type: 'string', maxLength: 2000 },
                    operator_action: { type: 'string', enum: ['running', 'pause', 'finish', 'stop'], description: 'What was last chosen at the computer itself.' },
                    answered_resume: { type: 'string', description: 'The last `resume_request` it answered, as it was given.' },
                },
            } } },
        },
        responses: { 200: { description: 'Worker state and update instructions. `resume_request` is set while MARP wants a worker stopped at its own computer to take work again; it is answered once, and quoted back as `answered_resume`.' } },
        handler: [requirePermission('jobs:execute'), asyncHandler(async (req, res) => {
            res.json(await controller.checkIn(req.params.id, req.principal.tokenId, req.body || {}, `${req.protocol}://${req.get('host')}`));
        })],
    });
};
