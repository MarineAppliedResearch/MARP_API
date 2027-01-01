/**
 * GPU orchestration routes, registered code-first through the OpenAPI route
 * registry.
 *
 * Fourteen endpoints under `/api/v2/gpu`, declared here in V1 terms because
 * `registerVersionedRoute` rewrites both the path and the tag and refuses a
 * literal `/api/v2/` path. Five are worker-facing, seven are human-facing, and
 * two are the artifact hand-off.
 *
 * **Every direction of travel is worker-to-MARP.** There is no route in this
 * file by which MARP contacts a worker, and no schema field anywhere that could
 * hold a worker's address. That is why cancel and pause are delivered as an
 * `action` in the heartbeat response rather than as a call MARP makes: control
 * has to travel back along a request the worker itself made, so a machine behind
 * a home router is reachable without anything being forwarded to it.
 *
 * Two things about bodies, both handled by {@link mountGpuBodyParsing} rather
 * than here. The family's JSON limit is raised above the API-wide 100 KB,
 * because an event batch carrying log lines goes past it. And the artifact upload
 * is mounted outside the body parsers entirely: it is a raw stream of possibly
 * gigabytes, and it must never depend on a parser's limit or be buffered in
 * memory.
 *
 * @fileoverview GPU orchestration routes and their OpenAPI documentation.
 * @author Isaac Travers
 * @module routes/gpu.routes
 */

'use strict';

const bodyParser = require('body-parser');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const gpuController = require('../controller/gpu.controller');
const workerProvisioningController = require('../controller/worker_provisioning.controller');
const inferenceOutcomeController = require('../controller/inference-outcome.controller');
const storedFiles = require('../service/stored-files');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');
const {
    ARTIFACT_DIRECTORY,
    JSON_BODY_LIMIT,
    MAX_ARTIFACT_BYTES,
    JOB_KINDS,
    JOB_STATES,
} = require('../config/gpu-orchestration');

const gpuRepository = require('../repository/gpu.repository');

/**
 * What `GET /gpu/jobs` may be sorted by, taken from the repository that applies
 * the whitelist rather than written out again here -- a documented sort key the
 * route then rejects is worse than an undocumented one.
 *
 * @constant
 * @type {Array<string>}
 */
const JOB_SORT_KEYS = Object.keys(gpuRepository.JOB_SORT_COLUMNS);

/** What the batch list may be sorted by, from the repository's whitelist for the same reason. */
const BATCH_SORT_KEYS = Object.keys(gpuRepository.BATCH_SORT_COLUMNS);

/** What the run list may be sorted by (#268). */
const RUN_SORT_KEYS = Object.keys(gpuRepository.RUN_SORT_COLUMNS);

/**
 * OpenAPI tag for every route in this file. Declared in V1 terms, like every
 * other route registered through `registerVersionedRoute`, which rewrites it to
 * `V2 · GpuCompute` -- the group `docs/openapi.js` describes.
 *
 * @constant
 * @type {string}
 */
const GPU_TAG = 'V1 · GpuCompute';

/**
 * What a downloaded dataset archive should be called on disk.
 *
 * The archive is named for its own SHA-256 in storage, which is right there and useless
 * to a person: a worker resuming a fetch was the only client until somebody clicked
 * Download on the Datasets screen and got `6b37b479….tar` in their downloads folder.
 *
 * **A dataset name is free text**, so it cannot go into a header as it stands. Three
 * things are being guarded against at once, and only the first is obvious:
 *
 * - a newline would end the header and begin another, which is header injection;
 * - `\\ / : * ? " < > |` are illegal in a Windows filename, and a trailing dot or space
 *   makes a name Windows will not write at all;
 * - a non-ASCII character in a bare `filename=` is not interoperable, which is what
 *   RFC 5987's `filename*` exists for.
 *
 * So the plain `filename=` is always ASCII and always safe, and `filename*=` carries the
 * real name when they differ. A client that understands neither still gets the hash.
 *
 * `.tar` because it is one: `packageArchive` shells out to `tar` and `archive_path` ends
 * `.tar`. Calling it `.zip` would be a lie a person only discovers on opening it.
 *
 * @param {?string} name - `datasets.name`, as a person typed it.
 * @param {string} sha256 - The archive's digest, used when the name leaves nothing.
 * @returns {string} A `Content-Disposition` value.
 */
function archiveDisposition(name, sha256) {
    const cleaned = String(name || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/:*?"<>|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/, '')
        .slice(0, 120)
        .replace(/[. ]+$/, '');

    const base = cleaned || `dataset-${sha256.slice(0, 12)}`;
    const ascii = base.replace(/[^\x20-\x7e]/g, '_');
    const plain = `filename="${ascii}.tar"`;

    return base === ascii
        ? `attachment; ${plain}`
        : `attachment; ${plain}; filename*=UTF-8''${encodeURIComponent(`${base}.tar`)}`;
}

/**
 * Where the whole family is mounted, in V2 terms. Used to raise the JSON body
 * limit for these routes and nothing else.
 *
 * @constant
 * @type {string}
 */
const GPU_API_MOUNT = '/api/v2/gpu';

/**
 * Where the raw artifact upload is mounted, in V2 terms. Its own prefix rather
 * than a path under `/artifacts`, so that "everything below here is a raw
 * stream" can be said in one mount -- `/artifacts/check` beside it is ordinary
 * JSON and must keep being parsed.
 *
 * @constant
 * @type {string}
 */
const GPU_ARTIFACT_UPLOAD_MOUNT = '/api/v2/gpu/artifacts/upload';

/**
 * Claim a request's body before any parser can take it.
 *
 * `req._body` is the flag body-parser checks to decide whether a body has
 * already been handled, and setting it makes every parser downstream skip this
 * request whatever `Content-Type` it carries. Without it, an upload that
 * happened to be labelled `application/json` would be buffered whole into
 * memory and rejected against a body limit -- for a multi-gigabyte set of
 * weights, twice wrong.
 *
 * @param {Object} req - Express request.
 * @param {Object} res - Express response.
 * @param {Function} next - Express next callback.
 * @returns {void}
 */
function claimRawUploadBody(req, res, next) {
    req._body = true;
    next();
}

/**
 * Mount the body handling this family needs.
 *
 * **Must be called before the API-wide `bodyParser.json()`**, because Express
 * runs middleware in registration order and the first parser to touch a request
 * is the one whose limit applies. Both mounts are path-scoped, so no other route
 * in the API changes.
 *
 * @param {Object} app - Express application instance.
 * @returns {void}
 */
function mountGpuBodyParsing(app) {
    // Before the parsers, so nothing ever tries to read the upload as a body.
    app.use(GPU_ARTIFACT_UPLOAD_MOUNT, claimRawUploadBody);

    // The raised limit, for this family only.
    app.use(GPU_API_MOUNT, bodyParser.json({ limit: JSON_BODY_LIMIT }));
}

/**
 * Receive a raw artifact upload, hashing it as it lands.
 *
 * The hash is computed over what actually arrived rather than trusted from the
 * request, so a truncated or corrupted transfer is caught here instead of
 * becoming a recorded result that cannot be opened. Nothing is kept unless the
 * hash matches the one in the path.
 *
 * @async
 * @param {Object} req - Express request, still an unread stream.
 * @param {string} expectedSha256 - The hash the caller says these bytes have.
 * @returns {Promise<{bytes: number}>} How many bytes were stored.
 * @throws {ApiError} 400 when the bytes do not hash to `expectedSha256`, or 413
 * when they exceed the artifact size limit.
 */
async function receiveArtifact(req, expectedSha256) {
    fs.mkdirSync(ARTIFACT_DIRECTORY, { recursive: true });

    const finalPath = path.join(ARTIFACT_DIRECTORY, expectedSha256);

    // A distinct temporary name per upload, so two workers handing over the same
    // artifact at once cannot write over each other's half-written file.
    const temporaryPath = `${finalPath}.${crypto.randomBytes(8).toString('hex')}.part`;

    const hash = crypto.createHash('sha256');
    let bytes = 0;

    const measure = new Transform({
        transform(chunk, encoding, callback) {
            bytes += chunk.length;

            if (bytes > MAX_ARTIFACT_BYTES) {
                callback(new ApiError(
                    413,
                    ERROR_CODES.VALIDATION_ERROR,
                    `An artifact must be ${MAX_ARTIFACT_BYTES} bytes or smaller.`
                ));
                return;
            }

            hash.update(chunk);
            callback(null, chunk);
        },
    });

    try {
        await pipeline(req, measure, fs.createWriteStream(temporaryPath));
    } catch (error) {
        fs.rmSync(temporaryPath, { force: true });
        throw error;
    }

    const actual = hash.digest('hex');

    if (actual !== expectedSha256) {
        fs.rmSync(temporaryPath, { force: true });

        throw new ApiError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            `The bytes received hash to ${actual}, not ${expectedSha256}. Nothing was kept.`
        );
    }

    // A file already there has the same hash, so it has the same contents: the
    // upload was a retry or a second worker handing over the same artifact.
    // Discarding the new copy rather than renaming over it also sidesteps
    // Windows refusing a rename onto an existing file.
    try {
        if (!await storedFiles.has('gpu-files', expectedSha256)) await storedFiles.take('gpu-files', expectedSha256, temporaryPath, { sha256: expectedSha256 });
    } finally {
        fs.rmSync(temporaryPath, { force: true });
    }

    return { bytes };
}

/**
 * Register every `/api/gpu` route and its OpenAPI operation on `app`.
 *
 * @param {Object} app - Express application instance.
 * @returns {void}
 */
function registerGpuRoutes(app) {
    // ---------------------------------------------------------------
    // Worker-facing: enrol, poll, heartbeat, events, result
    // ---------------------------------------------------------------

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'workers:enrol',
        path: '/api/gpu/workers/enrol',
        summary: 'Enrol a GPU machine into the compute pool',
        description:
            'Registers a GPU machine and returns the identity it quotes on every later call, plus the heartbeat interval MARP expects. **Keyed on `local_id`**, the durable id the machine generated for itself and sends every time: enrolling twice with one id updates that machine rather than adding a second, so a worker that restarts is the same row and the pool view does not fill with ghosts -- which also means `enrolled_at` means "first seen". Two machines that happen to share a name get a row each, because their ids differ. `name` is required, but only as the label a *new* machine starts with: a machine already enrolled keeps whatever it is currently called, so an operator\'s rename is not undone by the machine\'s next restart, and the name it is answered with may not be the one it sent. Hardware, version and slot count are refreshed on every enrolment, because those are facts about the machine and a stale one makes the pool view fiction. Re-enrolling puts the machine back to `online`, since a machine that is talking is by definition not offline, and a deliberate `paused` is not preserved: re-enrolling is how an operator restarts a worker they had parked. Held by a bootstrap credential with only `workers:enrol`, deliberately separate from `jobs:execute`, so a credential that can join the pool cannot also take work -- and separate from the rename route, so a worker cannot relabel the pool.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerEnrolRequest' } } },
        },
        responses: {
            200: {
                description: 'The machine is enrolled.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerEnrolResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeEnrol(req.body && req.body.local_id, req.principal);
            const data = await gpuController.enrolWorker(req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:execute',
        path: '/api/gpu/poll',
        summary: 'Poll for work, and lease it in the same transaction',
        description:
            'Asks for a job and takes the lease on it in one step. There is no separate claim call, and no window in which a job has been chosen but not yet leased: the row is locked with `FOR UPDATE SKIP LOCKED` inside this request\'s transaction, so two machines polling at the same instant either take different jobs or one is told there is none -- they cannot lease the same one. Answers `204` when there is nothing to do, so a worker distinguishes "no work" from "work" by status rather than by inspecting a body. `wait_seconds` holds the request open until work appears, capped by the coordinator. Every poll first takes back any lease that has run out, judged on the coordinator\'s clock, which is what turns a machine that vanished into work somebody else can pick up. A machine is never given more concurrent work than the `slot_count` it enrolled with, and a paused machine is given none -- both answer `204` at once rather than waiting out `wait_seconds`, since nothing appearing in the queue would change either answer.\n\n**The spec handed back always carries `video.url`.** That is the coordinator\'s guarantee: a worker is given a source it can open and knows nothing about MARP or Jellyfin. A Jellyfin item id is resolved here rather than when the job was queued, because a stream URL carries its own media credential and one minted at submission would rot in the queue; the job row itself is not rewritten, so the stored spec keeps what was submitted. The item id travels through unchanged as provenance for the worker to echo into its output. If the video cannot be resolved, the attempt is failed with the reason rather than a lease with no URL being handed out, which spends one of the job\'s attempts -- so an unresolvable video exhausts them and lands the job `failed` instead of being retried forever.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuPollRequest' } } },
        },
        responses: {
            200: {
                description: 'A job, and the lease on it.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuLease' } } },
            },
            204: { description: 'There is no work for this machine. No body.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            // Whether the worker is still there to receive an answer.
            //
            // A long poll can outlive its client -- a worker stopped or a
            // connection dropped mid-wait -- and the handler goes on waiting
            // regardless. Without this it then claims the next job submitted
            // and opens an attempt for a machine that is gone, which sits
            // leased until the lease expires and has burnt one of the job's
            // attempts. Seen for real on the first end-to-end run.
            let abandoned = false;

            res.on('close', () => {
                // `writableFinished` distinguishes a response that was sent
                // from a socket the client walked away from.
                if (!res.writableFinished) {
                    abandoned = true;
                }
            });

            const lease = await gpuController.pollForWork(req.body || {}, () => abandoned);

            // What the machine is asked to do outside any job, as a header so an
            // empty 204 carries it too and an older worker ignores it (#320). Taken
            // only for a client still there to hear it.
            if (!abandoned) {
                const instructions = await gpuController.takeWorkerInstructions(req.body && req.body.worker_id);
                if (instructions.length) res.setHeader('X-Marp-Worker-Instructions', instructions.join(','));
            }

            // 204 rather than 200 with a null body: a long-poll that timed out
            // is a normal answer, and a worker should not have to parse one.
            if (!lease) {
                res.status(204).end();
                return;
            }

            res.json(lease);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:execute',
        path: '/api/gpu/attempts/:id/heartbeat',
        summary: 'Report progress and receive the one control instruction MARP has',
        description:
            'Extends the lease, overwrites the attempt\'s progress in place, and answers with what to do next. **This is the only channel by which MARP tells a worker anything**, so `cancel`, `pause` and `abandon` are delivered here and nowhere else. `abandon` means the lease quoted is not the live one -- another machine holds the job, or it was taken back and reassigned -- and nothing was written; stop and discard the work. A worker may report `preparing`, `running` or `uploading`; it may not report a terminal state, because the coordinator\'s row is the truth about a job and what a finished attempt means is decided by the result route. Every deadline here is judged on the coordinator\'s clock. There is no limit on how long an attempt may run (#390): one that keeps heartbeating keeps its lease.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'Attempt the worker believes it holds.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuHeartbeatRequest' } } },
        },
        responses: {
            200: {
                description: 'The heartbeat was recorded, or refused with `abandon`. Both are 200: a refusal is an instruction, not a transport failure.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuHeartbeatResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            const data = await gpuController.heartbeat(req.params.id, req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/attempts/:id/events',
        summary: 'Append a batch of metrics, log lines and settings reports',
        description:
            'Records durable numbers, log lines and the settings report of an attempt against it. A `settings` event is the worker saying, before its first frame, exactly what it ran with -- every setting as `{value, type, source}` and every key the job set that it did not honour -- and it is written to `gpu_attempt_settings` and `gpu_attempt_ignored_params` as well as kept as the event. The first settings report for an attempt is the record; a later one is kept as an event and changes nothing. A setting the catalogue does not know is registered rather than refused. Keyed `(attempt_id, seq)`, so a worker that resends a batch it never saw the answer to inserts nothing the second time and is told how many were duplicates -- which is the expected answer to a replay rather than an error. Per-frame detections never come through here; they are handed over as a hashed artifact, because a stream of events is the wrong shape for hundreds of megabytes. `note` is not an accepted kind: it is the coordinator\'s own, used for recording why a lease was taken away, and a worker able to write one could muddy that record.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'Attempt the events belong to.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuEventsRequest' } } },
        },
        responses: {
            200: {
                description: 'How many events were new, how many were already held, and the sequence number to use next.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuEventsResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            const data = await gpuController.recordEvents(req.params.id, req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/attempts/:id/live',
        summary: 'Report what a running attempt has found so far',
        description:
            'Sent about once a second while a piece runs (#393). `rows` are finished results, exactly as the results file gets them -- a species track once it has ended, a habitat stretch once later frames can no longer change it -- and each is written as an observation at once, keyed on its attempt and its track or stretch, so a resent report and the results file at the end write nothing twice. `through_frame` is the first frame whose results are not all in: an attempt that fails keeps what it wrote, and its job resumes from there. `frame` is the frame the engine has reached, `tracks` the animals it is tracking now, and `growing` the habitat stretches not yet settled; those are passed to the open Dive maps and never stored. A report for an attempt that is not live is answered `abandon` and writes nothing. Rows the end-of-piece ingest would also refuse are answered 200 with `not_written`, so the worker does not resend them. A species row may carry `thumbnail`, `{jpeg_base64, framenum, source_width, source_height}`: the 320 x 320 tile the worker cut at that frame, kept as the observation\'s picture so MARP does not cut it again (#443). A tile that fails its checks is left to MARP\'s own queue.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'Attempt reporting.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['worker_id', 'lease_epoch', 'through_frame'],
                properties: {
                    worker_id: { type: 'integer' }, lease_epoch: { type: 'integer' },
                    through_frame: { type: 'integer', minimum: 0 }, frame: { type: 'integer', minimum: 0 },
                    rows: { type: 'array', maxItems: 1000, items: { type: 'object' } },
                    tracks: { type: 'array', maxItems: 500, items: { type: 'object' } },
                    growing: { type: 'array', maxItems: 500, items: { type: 'object' } },
                } } } },
        },
        responses: {
            200: {
                description: '`{action, written, already_held}`: `continue`, or `abandon` when the attempt is not live.',
                content: { 'application/json': { schema: { type: 'object' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            res.json(await gpuController.recordLive(req.params.id, req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/attempts/:id/result',
        summary: 'Report an attempt\'s terminal outcome',
        description:
            'Records what happened and lets the coordinator decide what it means for the job: a success publishes, a failure with attempts left requeues the job rather than failing it, and a failure with none left ends it. Idempotent -- replaying the report is answered from the stored rows rather than reapplied, so a worker retrying through a network timeout cannot produce two results. The publish is guarded: `published_attempt_id` is set once and never overwritten, so an attempt reporting success after another already published records its own success and leaves the job\'s result alone. That is what stops a slow machine, whose job was reassigned and finished elsewhere, from replacing a result somebody has already looked at. Every artifact named must already have been handed over, or the report is refused with 409 rather than recorded as pointing at bytes MARP does not hold.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'Attempt reporting its outcome.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuResultRequest' } } },
        },
        responses: {
            200: {
                description: 'The ack. Safe to receive more than once, and says whether this attempt is the one that published.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuResultResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            409: { $ref: '#/components/responses/ConflictError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            const data = await gpuController.recordResult(req.params.id, req.body || {});
            res.json(data);
        }),
    });

    // ---------------------------------------------------------------
    // Artifact hand-off: check, then stream
    // ---------------------------------------------------------------

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/artifacts/check',
        summary: 'Ask whether MARP already holds an artifact, by hash',
        description:
            'The first half of the hand-off. Answers `already_have: true` when MARP holds those bytes, which lets a worker retrying after an interrupted transfer skip re-sending hundreds of megabytes, and answers with somewhere to put them when it does not. Addressing by content is what makes the hand-off idempotent: the same bytes are the same artifact however many times they are offered. The upload target is a plain path rather than a signed one -- the upload route is gated on the same permission this call needed and verifies the bytes against the hash before keeping them, so a signature would be a second and weaker credential for the same thing.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuArtifactCheckRequest' } } },
        },
        responses: {
            200: {
                description: 'Either that the bytes are already held, or where to stream them.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuArtifactCheckResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            await workerProvisioningController.authorizeWorker(req.body && req.body.worker_id, req.principal);
            const data = await gpuController.checkArtifact(req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/artifacts/upload/:sha256',
        summary: 'Stream an artifact\'s bytes to MARP',
        description:
            'The second half of the hand-off: the bytes themselves, as a raw request body rather than a form or a JSON field. **Mounted outside the body parsers**, so a multi-gigabyte transfer is never buffered in memory and never subject to a body limit; send them with any content type and MARP will record whatever was declared. The hash is computed over what actually arrives and compared with the one in the path, so a truncated or corrupted transfer is refused here rather than becoming a recorded result that cannot be opened -- and nothing is kept when it does not match. Re-uploading something already held is not an error: the bytes are the same bytes, so the second copy is discarded and the answer is the same. The file lands under the API\'s storage directory, not in the database.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'sha256', required: true, schema: { type: 'string' }, description: 'The sha256 the bytes are expected to hash to: 64 lower-case hexadecimal characters.' },
            { in: 'query', name: 'attempt_id', required: false, schema: { type: 'integer' }, description: 'The attempt handing this over, recorded as provenance. Optional, because the bytes stay addressable by hash whether or not the attempt is known.' },
            { in: 'header', name: 'Content-Type', required: false, schema: { type: 'string' }, description: 'Recorded as declared, and returned with the artifact later. `application/octet-stream` when there is nothing better to say.' },
        ],
        requestBody: {
            required: true,
            description: 'The raw bytes.',
            content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            },
        },
        responses: {
            200: {
                description: 'The bytes arrived and their hash matched.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuArtifactUploadResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            413: {
                description: 'The bytes exceeded the artifact size limit. Nothing was kept.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
            },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const sha256 = String(req.params.sha256 || '');

            // Checked before a single byte is read: streaming gigabytes to disk
            // and only then noticing the target hash is malformed would be a
            // waste of the transfer and of the disk.
            if (!/^[0-9a-f]{64}$/.test(sha256)) {
                throw new ApiError(
                    400,
                    ERROR_CODES.VALIDATION_ERROR,
                    'The sha256 in the path must be 64 lower-case hexadecimal characters.'
                );
            }

            const attemptId = req.query.attempt_id === undefined ? undefined : Number(req.query.attempt_id);

            if (attemptId !== undefined && !Number.isInteger(attemptId)) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'attempt_id must be an integer.');
            }

            if (req.principal && req.principal.type === 'service' && attemptId === undefined) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'attempt_id is required for a worker upload.');
            }
            if (attemptId !== undefined) {
                await workerProvisioningController.authorizeAttempt(attemptId, req.principal);
            }

            const { bytes } = await receiveArtifact(req, sha256);

            const data = await gpuController.stageArtifact({
                sha256,
                bytes,
                contentType: req.get('content-type') || null,
                attemptId,
            });

            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:execute',
        path: '/api/gpu/jobs/:id/checkpoint',
        summary: 'Fetch the checkpoint a paused training job carries on from',
        description:
            'A training job handed back part way -- Pause now on its worker -- uploads its latest epoch as an artifact with role `resume`. The next attempt is given `spec.resume` naming this route and the checkpoint\'s sha256, fetches it, verifies it, and resumes training from it rather than from epoch 0 (#319). The newest checkpoint wins when a job has been paused more than once.\n\nGated on `jobs:execute`, like the dataset and the model: fetching what a job needs is part of executing it. Scoped to a job rather than to a hash, so this is not a general file route.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The `gpu_jobs.id` being resumed.' },
        ],
        responses: {
            200: { description: 'The checkpoint.', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const checkpoint = await gpuController.resumeCheckpoint(req.params.id);

            res.type('application/octet-stream');
            res.setHeader('ETag', `"checkpoint-${checkpoint.sha256}"`);
            await storedFiles.send(req, res, 'gpu-files', checkpoint.sha256);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:execute',
        path: '/api/gpu/datasets/:id/archive',
        summary: 'Fetch a packaged dataset, for a worker about to train on it',
        description:
            'The dataset a training job names, as one file. A dataset is built as a tree of images and labels on whichever machine built it, with a YAML naming absolute paths on that machine; `scripts/package-dataset.js` turns that into an uncompressed tar carrying `train/`, `eval/` and a `data.yaml` whose paths are relative, and records its hash on the row. This serves those bytes.\n\nGated on `jobs:execute` rather than `datasets:read`: fetching the dataset a job names is part of executing that job, and it is the permission the worker already holds. The catalogue permission is for people browsing datasets and would be a wider grant for no gain.\n\n**Range requests are supported, and that is not decoration.** A packaged dataset is several gigabytes and a volunteer is on a home connection, so a transfer that cannot resume is a transfer that may never finish. The archive is immutable -- it is named for its own hash, and re-packaging the same dataset produces the same file -- so the ETag is strong and the caching is `immutable`.\n\nThis is the narrow version of MarineAppliedResearch/MARP_API#120, which is where one way in and one way out belongs for pictures, models and artifacts alike. It is deliberately not a general file route.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The `datasets.id` the job spec named.' },
            { in: 'header', name: 'Range', required: false, schema: { type: 'string' }, description: 'A single byte range, as `bytes=<first>-<last>`, to resume an interrupted fetch.' },
        ],
        responses: {
            200: { description: 'The archive.', content: { 'application/x-tar': { schema: { type: 'string', format: 'binary' } } } },
            206: { description: 'The requested byte range of the archive.', content: { 'application/x-tar': { schema: { type: 'string', format: 'binary' } } } },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const archive = await gpuController.datasetArchive(req.params.id);

            // Named for its own hash, so the hash is the strongest validator there is.
            res.setHeader('Content-Type', 'application/x-tar');
            res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
            res.setHeader('ETag', `"dataset-archive-${archive.sha256}"`);
            res.setHeader('Accept-Ranges', 'bytes');

            /* So a person who clicks Download gets the dataset's name rather than its
               hash. The worker does not read this and is unaffected: it asks for bytes
               and validates them against the digest. */
            res.setHeader('Content-Disposition', archiveDisposition(archive.name, archive.sha256));

            // A conditional fetch of an immutable file can always be answered from cache.
            if (req.headers['if-none-match'] === `"dataset-archive-${archive.sha256}"`) {
                res.status(304).end();
                return;
            }

            /* A worker resuming a broken download asks for the rest of it, with a range. One
               past the end is refused rather than answered short: it means the worker's copy
               is not of this archive. */
            const [, first, last] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') || [];
            if (first !== undefined && (Number(first) >= archive.bytes || Number(last || 0) >= archive.bytes)) {
                res.setHeader('Content-Range', `bytes */${archive.bytes}`);
                res.status(416).end();
                return;
            }
            await storedFiles.send(req, res, 'datasets', archive.file);
        }),
    });

    // ---------------------------------------------------------------
    // Human-facing: the pool, the jobs, submit, cancel
    // ---------------------------------------------------------------

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/workers',
        summary: 'Fetch the compute pool',
        description:
            'Returns every enrolled machine, what it says its hardware is, and what it is running right now. `activity` is derived rather than stored, so it cannot fall out of step with the attempts table: a machine is busy exactly while it holds a live attempt. Any lease that has run out is taken back before the pool is read, so this never reports a machine as busy with a job whose lease expired an hour ago -- a read that reports a state the system has already abandoned is worse than a slightly slower read. Nothing here carries an address, because nothing in the schema can.',
        tags: [GPU_TAG],
        responses: {
            200: {
                description: 'The pool, one entry per machine.',
                content: {
                    'application/json': {
                        schema: { type: 'array', items: { $ref: '#/components/schemas/GpuPoolWorker' } },
                    },
                },
            },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.listPool();
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/workers/:id/series',
        summary: 'One machine\'s readings over time',
        description:
            'Every per-minute sample this machine recorded in the window, oldest first, as parallel arrays against `at`. GPU utilisation, VRAM, temperature and power come from the GPU block, which has been sampled since the poll started keeping it; CPU, memory and disk come from the system block, which only exists on samples taken since the worker began sending it, so those series are null before that point rather than zero. **A minute with no sample is null in every series**, not a missing entry: the machine was off or between builds, and a chart draws a break there rather than joining across it. The first GPU only -- a mean across two cards would be a number no sensor reported.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The worker id.' },
            { in: 'query', name: 'since', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive start. Defaults to an hour before `until`.' },
            { in: 'query', name: 'until', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Exclusive end. Defaults to now.' },
        ],
        responses: {
            200: {
                description: 'The readings, or empty arrays where nothing was recorded.',
                content: { 'application/json': { schema: { type: 'object' } } },
            },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.readWorkerSeries(req.params.id, {
                since: req.query.since,
                until: req.query.until,
            });

            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/workers/:id/rename',
        summary: 'Rename a GPU machine',
        description:
            'Changes what a machine is called, and nothing else. A worker\'s identity is the durable id it generated for itself and enrols with; the name is metadata for people, so renaming one is safe in a way that would not be true if the name were the identity. **A re-enrolment does not undo it**: the worker sends the name it computes at startup on every enrolment and MARP keeps the stored one, or a rename would silently revert at the machine\'s next restart. Two machines may share a name -- their ids differ, so they are still two rows. A rename cannot disturb work either: an attempt is identified by `(attempt_id, worker_id, lease_epoch)` and none of those is the name, so a job running on the machine carries on and its next heartbeat is answered `continue`. Deliberately not reachable through enrolment, which a worker credential holds: renaming is an operator action.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the machine to rename, as returned by enrolment and by the pool view.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerRenameRequest' } } },
        },
        responses: {
            200: {
                description: 'The machine as it now stands.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorker' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.renameWorker(req.params.id, req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/workers/:id/control',
        summary: 'Pause now, drain, resume or retire a GPU machine',
        description: '`{action}` is one of: **pause**, which takes no work and hands any running job back now, keeping its resume point and using no attempt; **drain**, which takes no work and lets the running job finish; **resume**, which takes work again, also undoing a Stop, Pause or Finish chosen at the computer itself, which it learns at its next check-in; **retire**, which is pause and also leaves the pool list, keeping the machine\'s history and token so resume brings it back (#319). A running job learns at its next heartbeat, as `yield` (pause, retire) or `continue` (drain). Each survives the machine restarting: re-enrolment no longer resets them. Workers before 0.1.22 do not know `yield` and carry on, as they would with any unknown answer.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The worker.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['action'], properties: {
                action: { type: 'string', enum: ['pause', 'drain', 'resume', 'retire'] },
            } } } },
        },
        responses: {
            200: { description: '`{worker_id, state}`, the state the machine is now in.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.controlWorker(req.params.id, req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/workers/resume',
        summary: 'Resume every GPU machine that is not taking work',
        description: 'The same as **resume** on each machine that is paused, draining, or stopped at the computer itself. A retired machine is left alone.',
        tags: [GPU_TAG],
        responses: {
            200: { description: '`{resumed: [{id, name}]}`, the machines it resumed.' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.resumeAllWorkers());
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/retry',
        summary: 'Retry failed jobs, or the failed pieces of one run',
        description: '`{ids}` or `{batch_id}`. Failed and expired jobs go back in the queue with a fresh attempt budget -- what they have spent plus the usual three -- and keep their resume point (#319). Anything else is skipped with its state as the reason: a finished piece is never rerun, and a cancelled one was stopped on purpose.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', properties: {
                ids: { type: 'array', items: { type: 'integer' }, maxItems: 200 },
                batch_id: { type: 'string', format: 'uuid' },
            } } } },
        },
        responses: {
            200: { description: '`{retried, skipped}`: how many went back in the queue, and the rest with why.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.retryJobs(req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/:id/move',
        summary: 'Move a queued job and its run up, down or to the front',
        description: '`{direction}` is `up`, `down` or `front`. **A run moves as one block**: the job\'s queued run-mates move with it, because moving one of eighty-two pieces says nothing anybody means. The queue is renumbered from N down to 1 on each move, as the dataset build queue is, so a job submitted afterwards joins the back. Moving past either end is not an error: `moved` is false. A job that is not queued is 409 (#319).',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'A queued job.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['direction'], properties: {
                direction: { type: 'string', enum: ['up', 'down', 'front'] },
            } } } },
        },
        responses: {
            200: { description: '`{job_id, moved, position, of}`: its run\'s place in the queue, counting runs from 1 at the front.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            409: { description: 'The job is not queued.' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.moveJob(req.params.id, req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'jobs:write',
        path: '/api/gpu/workers/:id/dataset-cache/floor',
        summary: 'Set the free disk a GPU machine keeps for datasets',
        description:
            'A worker caches every training dataset it fetches and evicts the least recently used to keep at least this much of its disk free (#320). `keep_free_bytes` sets it for this machine; `null` puts back the default of 50 GB. The machine is told with its next training job. Not on any screen yet: the administration interface is #322.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The worker.' },
        ],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerDatasetFloorRequest' } } },
        },
        responses: {
            200: {
                description: 'The floor the machine now keeps.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerDatasetFloor' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.setDatasetKeepFree(req.params.id, req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/workers/:id/dataset-cache/clear',
        summary: 'Ask a GPU machine to clear its dataset cache',
        description:
            'The machine is told on its next poll, as the `X-Marp-Worker-Instructions: clear-dataset-cache` header, and removes every cached dataset it is not training on, with any leftover partial downloads (#320). A dataset a job is using is kept. Asking again before the machine polls is the same request.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The worker.' },
        ],
        responses: {
            200: {
                description: 'The request is recorded.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuWorkerDatasetClear' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.requestDatasetCacheClear(req.params.id));
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/telemetry/series',
        summary: 'What the pool\'s GPUs were doing, over a window',
        description:
            'Per-bucket GPU readings taken **while machines were working**. The worker reports NVML on every heartbeat and MARP keeps one row per machine per minute; this averages across the machines in each bucket and carries the maximum with it, because an average over a pool where one card is saturated and nine are idle hides the one fact worth seeing. Only machines that were working appear at all — a reading exists because a heartbeat wrote it, and a heartbeat only happens during an attempt — so this is utilization of the machines doing work rather than of the pool\'s whole capacity, and a screen drawing it should say so. Distinct from the snapshot on `GET /gpu/workers`, which the **poll** writes before a job starts and which therefore reads near-idle. Readings are kept for 30 days.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'since', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Start of the window. Defaults to 24 hours before `until`.' },
            { in: 'query', name: 'until', required: false, schema: { type: 'string', format: 'date-time' }, description: 'End of the window. Defaults to now.' },
            { in: 'query', name: 'bucket', required: false, schema: { type: 'string', enum: ['minute', 'hour', 'day'], default: 'hour' }, description: 'Bucket size.' },
        ],
        responses: {
            200: {
                description: 'The series, oldest first.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuSeries' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.gpuUtilizationSeries(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/throughput/series',
        summary: 'How fast work went through, and how much is waiting',
        description:
            'Units of work completed per bucket -- frames, usually -- with the current backlog beside it. **Throughput is a rate and rates need two readings**: an attempt\'s `progress_done` is overwritten by every heartbeat, so MARP now keeps it per attempt per minute and this is the difference between consecutive readings. Only positive differences count, because a retried attempt reports from zero again and that is not work being undone. The backlog is counted in *units*, not jobs: a thousand queued jobs of ten frames is not the same as ten of a hundred thousand. It is a single current figure rather than a series, because nothing records what the backlog was, only what it is.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'since', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Start of the window. Defaults to 24 hours before `until`.' },
            { in: 'query', name: 'until', required: false, schema: { type: 'string', format: 'date-time' }, description: 'End of the window. Defaults to now.' },
            { in: 'query', name: 'bucket', required: false, schema: { type: 'string', enum: ['minute', 'hour', 'day'], default: 'hour' }, description: 'Bucket size.' },
            { in: 'query', name: 'kind', required: false, schema: { type: 'string', enum: JOB_KINDS }, description: 'Narrow to one kind of job, so inference throughput can be read apart from training.' },
        ],
        responses: {
            200: {
                description: 'The series, oldest first, with the current backlog.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuThroughputSeries' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.throughputSeries(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'models:read',
        path: '/api/gpu/registry/series',
        summary: 'How the model registry grew',
        description:
            'Registered model versions per bucket, cumulative, with how many were added in each and how many distinct models anything actually ran. Counted straight out of `ml_models.created_at` and the job specs — the rows have carried their own history all along, so nothing had to be recorded for this. **`in_use` is deliberately not `preferred`**, which the screen originally asked for: a flag somebody flips occasionally makes a poor chart, whereas how much of a growing registry anyone runs is worth seeing. **Cache coverage is absent and cannot be served yet**: nothing records which machine holds which model, so it waits on the worker reporting its cache.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'since', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Start of the window. Defaults to 24 hours before `until`.' },
            { in: 'query', name: 'until', required: false, schema: { type: 'string', format: 'date-time' }, description: 'End of the window. Defaults to now.' },
            { in: 'query', name: 'bucket', required: false, schema: { type: 'string', enum: ['minute', 'hour', 'day'], default: 'hour' }, description: 'Bucket size.' },
        ],
        responses: {
            200: {
                description: 'The series, oldest first.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuSeries' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.registrySeries(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs/series',
        summary: 'How much work finished, and how much was waiting',
        description:
            'Per-bucket counts from `gpu_jobs`, with nothing sampled: `finished` counts jobs whose `finished_at` falls in the bucket, `succeeded` the subset that worked, and `waiting` and `running` are reconstructed — a job was running at a given instant if an attempt held a lease on it then, and waiting if it had been created, had not finished, and no attempt held it (#302: a running job used to count as waiting). Answerable only because `finished_at` exists; `updated_at` moves on a heartbeat and would have counted a job that finished last week as finishing today.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'since', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Start of the window. Defaults to 24 hours before `until`.' },
            { in: 'query', name: 'until', required: false, schema: { type: 'string', format: 'date-time' }, description: 'End of the window. Defaults to now.' },
            { in: 'query', name: 'bucket', required: false, schema: { type: 'string', enum: ['minute', 'hour', 'day'], default: 'hour' }, description: 'Bucket size.' },
            { in: 'query', name: 'kind', required: false, schema: { type: 'string', enum: JOB_KINDS }, description: 'Narrow to one kind of job, so an inference queue can be read apart from a training one.' },
        ],
        responses: {
            200: {
                description: 'The series, oldest first.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuSeries' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.jobThroughputSeries(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs',
        summary: 'List GPU jobs',
        description:
            'Returns a page of jobs, newest first unless sorted otherwise, with how many matched in total. Every ordering ends in `id` descending: the tie-breaker is not decoration, since a batch\'s pieces are inserted in one statement and share a timestamp to the microsecond, and without it two pages of the same list could show one piece twice and miss another. Each job carries the progress of its **latest attempt**, whatever state that attempt is in, so a page of fifty rows draws fifty progress bars from one request rather than fifty-one; nulls mean no heartbeat yet, which is not the same as no progress made. Filter by `batch_id` to see the pieces of one split video together. Expired leases are taken back before the list is read, for the same reason as the pool view.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'state', required: false, schema: { type: 'string', enum: JOB_STATES }, description: 'Only jobs in this state.' },
            { in: 'query', name: 'kind', required: false, schema: { type: 'string', enum: JOB_KINDS }, description: 'Only jobs of this kind.' },
            { in: 'query', name: 'batch_id', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Only the pieces of this batch.' },
            { in: 'query', name: 'search', required: false, schema: { type: 'string' }, description: 'Matched against the job\'s name, the video\'s source name and the batch id -- the three things visible on the row.' },
            { in: 'query', name: 'created_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Queued at or after this instant. An absolute instant, not a day: MARP has no opinion about where your day starts.' },
            { in: 'query', name: 'created_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Queued before this instant. Half-open, so two adjacent windows cannot both claim one job.' },
            { in: 'query', name: 'finished_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Finished at or after this instant. `finished_at` only moves when the job reaches a terminal state, unlike `updated_at`.' },
            { in: 'query', name: 'finished_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Finished before this instant.' },
            { in: 'query', name: 'sort', required: false, schema: { type: 'string', enum: JOB_SORT_KEYS }, description: 'Column to order by. Only columns of the job itself; progress and worker live on the attempt and are not sortable here.' },
            { in: 'query', name: 'direction', required: false, schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' }, description: 'Order direction. Nulls sort last either way.' },
            { in: 'query', name: 'limit', required: false, schema: { type: 'integer', default: 50, maximum: 500 }, description: 'Page size. Defaults to 50, capped at 500.' },
            { in: 'query', name: 'offset', required: false, schema: { type: 'integer', default: 0 }, description: 'Rows to skip.' },
        ],
        responses: {
            200: {
                description: 'The page of jobs.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobList' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.listJobs(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/batches',
        summary: 'List GPU jobs grouped into batches, with how far each has got',
        description:
            'One row per batch -- the pieces of one split run, sharing a `batch_id` -- and one per job that has no batch, so a run of thousands of pieces reads as the handful of runs it is (#268). Each row counts its pieces by state, adds up the frames done, left and in total, and says when the batch was submitted, when its first piece was leased, when it last moved and which machines are running it, together with its first piece as `GET /gpu/jobs` returns a job, for the name, model and session.\n\n'
            + '**The filters choose batches; the counts cover every piece.** A batch is listed when any of its pieces matches the same filters `GET /gpu/jobs` takes, and its numbers are always over all of its pieces -- so `state=failed` lists every run with a failure in it and still says how many of its pieces finished.\n\n'
            + 'Ordered running first, then queued, then by latest activity, unless sorted otherwise. Read the pieces of one with `GET /gpu/jobs?batch_id=`.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'state', required: false, schema: { type: 'string', enum: JOB_STATES }, description: 'Only batches with at least one piece in this state.' },
            { in: 'query', name: 'kind', required: false, schema: { type: 'string', example: 'inference,tracking' }, description: 'Only batches of this kind, or of any of several, comma-separated.' },
            { in: 'query', name: 'search', required: false, schema: { type: 'string' }, description: 'As on `GET /gpu/jobs`: a piece\'s name, its video\'s source name or its batch id.' },
            { in: 'query', name: 'issues', required: false, schema: { type: 'boolean' }, description: 'Only batches where some pieces succeeded and others failed or expired.' },
            { in: 'query', name: 'created_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece queued at or after this instant.' },
            { in: 'query', name: 'created_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece queued before this instant.' },
            { in: 'query', name: 'finished_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece finished at or after this instant.' },
            { in: 'query', name: 'finished_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece finished before this instant.' },
            { in: 'query', name: 'sort', required: false, schema: { type: 'string', enum: BATCH_SORT_KEYS, default: 'live' }, description: '`live` is running, then queued, then latest activity. `progress` is frames done over frames in total, or pieces where there are no frames.' },
            { in: 'query', name: 'direction', required: false, schema: { type: 'string', enum: ['asc', 'desc'] }, description: 'Order direction. `live` reads ascending and defaults to it; every other key defaults to descending.' },
            { in: 'query', name: 'limit', required: false, schema: { type: 'integer', default: 50, maximum: 500 }, description: 'Page size. Defaults to 50, capped at 500.' },
            { in: 'query', name: 'offset', required: false, schema: { type: 'integer', default: 0 }, description: 'Batches to skip.' },
        ],
        responses: {
            200: {
                description: 'The page of batches.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuBatchList' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.listBatches(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/runs',
        summary: 'List inference grouped into runs -- one survey by one model -- with how far each has got',
        description:
            'One row per run: every inference or tracking piece whose session belongs to one project, run by one model (#268). A queue action splits into a batch per line and a piece per stretch of video, so thousands of pieces read as the handful of runs they are. The survey is the session\'s project, read from `sessions`, never from a job name. Every other job -- training, a dataset build, a diagnostic -- is a row of its own keyed `job-<id>`, with `is_run` false.\n\n'
            + 'Each row counts its pieces by state, adds up the frames done, left and in total, counts its dives and lines by how their own pieces stand (`done` is every piece finished and one at least succeeded; `failed` includes a dive where some failed and some succeeded), and says when it was submitted, started, finished and last moved, which machines are running it, together with its first piece as `GET /gpu/jobs` returns a job.\n\n'
            + '**The filters choose runs; the counts cover every piece**, as on `GET /gpu/batches`. `active_total` and `finished_total` count the listed runs with and without work still queued or running, whichever `active` asks for. Ordered running first, then queued, then latest activity unless sorted otherwise. Drill down with `GET /gpu/runs/dives`, `/lines` and `/pieces`.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'state', required: false, schema: { type: 'string', enum: JOB_STATES }, description: 'Only runs with at least one piece in this state.' },
            { in: 'query', name: 'kind', required: false, schema: { type: 'string', example: 'inference,tracking' }, description: 'Only these kinds, comma-separated. Every kind when absent.' },
            { in: 'query', name: 'search', required: false, schema: { type: 'string' }, description: 'As on `GET /gpu/jobs`: a piece\'s name, its video\'s source name or its batch id.' },
            { in: 'query', name: 'issues', required: false, schema: { type: 'boolean' }, description: 'Only runs where some pieces succeeded and others failed or expired.' },
            { in: 'query', name: 'active', required: false, schema: { type: 'boolean' }, description: '`true`: runs with a piece queued or running. `false`: runs with none.' },
            { in: 'query', name: 'run', required: false, schema: { type: 'string', example: '419:247' }, description: 'Only this run, by its key.' },
            { in: 'query', name: 'created_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece queued at or after this instant.' },
            { in: 'query', name: 'created_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece queued before this instant.' },
            { in: 'query', name: 'finished_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece finished at or after this instant.' },
            { in: 'query', name: 'finished_before', required: false, schema: { type: 'string', format: 'date-time' }, description: 'A piece finished before this instant.' },
            { in: 'query', name: 'places_after', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Where `places.finished` and `places.attention` start counting. The last 24 hours when absent.' },
            { in: 'query', name: 'sort', required: false, schema: { type: 'string', enum: RUN_SORT_KEYS, default: 'live' }, description: 'As on `GET /gpu/batches`.' },
            { in: 'query', name: 'direction', required: false, schema: { type: 'string', enum: ['asc', 'desc'] }, description: 'Order direction. `live` reads ascending and defaults to it; every other key defaults to descending.' },
            { in: 'query', name: 'limit', required: false, schema: { type: 'integer', default: 50, maximum: 500 }, description: 'Page size. Defaults to 50, capped at 500.' },
            { in: 'query', name: 'offset', required: false, schema: { type: 'integer', default: 0 }, description: 'Runs to skip.' },
        ],
        responses: {
            200: {
                description: 'The page of runs.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuRunList' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.listRuns(req.query || {}));
        }),
    });

    /* The three levels under a run, read one at a time as somebody opens them. */
    const RUN_PARAM = { in: 'query', name: 'run', required: true, schema: { type: 'string', example: '419:247' }, description: 'The run\'s key, from `GET /gpu/runs`.' };
    const DIVE_PARAM = { in: 'query', name: 'dive', required: true, schema: { type: 'string', example: '76' }, description: 'The dive, as `sessions.dive` spells it. Empty for pieces whose session names none.' };
    const LINE_PARAM = { in: 'query', name: 'line', required: true, schema: { type: 'string', example: '1310' }, description: 'The line, as `sessions.line` spells it.' };

    for (const [level, params, summary, description, schema] of [
        ['dives', [RUN_PARAM], 'One run\'s dives, each with how far it has got',
            'Every dive the run covers, in dive order, each counted as a run is -- pieces by state, frames, and its lines by how their own pieces stand -- with the dive\'s own `state` (`running`, `queued`, `done`, `issues`, `failed` or `cancelled`) for drawing it as one tile (#268).',
            'GpuRunDives'],
        ['lines', [RUN_PARAM, DIVE_PARAM], 'One dive of a run, a row per line',
            'Every line of one dive the run covers, in line order, counted as a run is, with the sessions its pieces wrote into (#268).',
            'GpuRunLines'],
        ['pieces', [RUN_PARAM, DIVE_PARAM, LINE_PARAM], 'One line of a run, its pieces',
            'The pieces of one line of one run, as `GET /gpu/jobs` returns jobs, in the order they sit in the video (#268). At most 500.',
            'GpuRunPieces'],
    ]) {
        registerVersionedRoute(app, {
            method: 'get',
            permission: 'jobs:read',
            path: `/api/gpu/runs/${level}`,
            summary,
            description,
            tags: [GPU_TAG],
            parameters: params,
            responses: {
                200: { description: summary, content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } },
                400: { $ref: '#/components/responses/BadRequestError' },
                404: { $ref: '#/components/responses/NotFoundError' },
                500: { $ref: '#/components/responses/InternalServerError' },
            },
            handler: asyncHandler(async (req, res) => {
                res.json(await gpuController.listRunPart(level, req.query || {}));
            }),
        });
    }

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs/deletable',
        summary: 'What clearing a state would delete',
        description:
            'Counts what `DELETE /gpu/jobs?state=...` would take, and takes nothing. The confirmation in front of a four-figure delete is only worth reading if it names real numbers, and numbers measured once and written into a sentence go stale silently -- so the screen asks at the moment it asks the operator.\n\n'
            + '**A GET rather than a `dryRun` flag on the DELETE, and the difference is not stylistic.** An unknown query parameter is ignored rather than refused, so a `dryRun=true` sent to a MARP that predates the flag is an ordinary delete: the jobs go, and the caller is holding what it believes is a preview. A separate verb cannot be misread that way -- a server without this route answers 404 and destroys nothing.\n\n'
            + 'Counted over exactly the rows the delete would take, by the same `NOT EXISTS` on `artifacts`, so what this says and what that does cannot drift apart. `blocked` is how many an artifact holds; `observations` is how many detections would be left with nothing recording what produced them; `builds` names any failed dataset builds among them, because a build is the record of something somebody ran and deserves better than being folded into a total.',
        tags: [GPU_TAG],
        parameters: [
            {
                in: 'query', name: 'state', required: false,
                schema: { type: 'string', enum: ['failed'], default: 'failed' },
                description: 'Which state to count. Only `failed` is accepted, because only `failed` can be cleared.',
            },
        ],
        responses: {
            200: {
                description: 'What would go, and what would stay.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                state: { type: 'string', example: 'failed' },
                                jobs: { type: 'integer', example: 1170, description: 'Jobs that would be deleted.' },
                                attempts: { type: 'integer', example: 3570, description: 'Attempts that would cascade with them.' },
                                events: { type: 'integer', example: 12088, description: 'Event rows cascading through those attempts.' },
                                blocked: { type: 'integer', example: 19, description: 'Jobs an artifact references, which would stay.' },
                                observations: {
                                    type: 'integer', example: 0,
                                    description: 'Detections that would be left unlinked. `observations.gpu_job_id` is SET NULL.',
                                },
                                builds: {
                                    type: 'array',
                                    description: 'Failed dataset builds among them, with the dataset each produced. The datasets are not touched.',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            id: { type: 'integer', example: 21769 },
                                            dataset_id: { type: 'integer', nullable: true, example: 379 },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.deletableJobs(req.query || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/batches/:batch_id/observations',
        summary: 'What every piece of one run produced, together',
        description:
            'The observation count and the per-species breakdown across every job sharing one `batch_id` -- the pieces of one split video -- grouped exactly as `GET /gpu/jobs/{id}/observations` groups one job, so the two add up. '
            + 'One query for the run rather than one per piece: a dive split into 82 pieces was 82 requests for one number. '
            + '**`states` says how far the run has got**, a count of pieces per state, because a total from a run still going is a total so far. '
            + '`session_id` is the run\'s one session when there is exactly one, which is the usual case; `session_ids` lists them all.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'batch_id', required: true, schema: { type: 'string', format: 'uuid' }, description: 'The run, as its pieces carry it.' },
        ],
        responses: {
            200: {
                description: 'What the run produced.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                batch_id: { type: 'string', format: 'uuid' },
                                pieces: { type: 'integer', description: 'How many jobs carry this batch_id.' },
                                states: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Pieces per job state, such as `{"succeeded": 70, "queued": 12}`.' },
                                session_ids: { type: 'array', items: { type: 'integer' } },
                                session_id: { type: 'integer', nullable: true, description: 'The one session, or null when the pieces name none or several.' },
                                observations: { type: 'integer' },
                                species: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            species_id: { type: 'integer', nullable: true },
                                            species_name: { type: 'string', nullable: true, description: 'What it is, after any correction. Null when the species was never resolved.' },
                                            reported_name: { type: 'string', nullable: true, description: 'What the model called it, which a correction never rewrites.' },
                                            observations: { type: 'integer' },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const batchId = String(req.params.batch_id || '');

            /* A uuid column: anything else would reach PostgreSQL and come back a 500. */
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId)) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'batch_id must be a uuid.');
            }

            const outcome = await inferenceOutcomeController.getBatchOutcome(batchId);

            if (!outcome) {
                throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `No job carries batch_id ${batchId}.`);
            }

            res.json(outcome);
        }),
    });

    /** The answer both timeline routes give. */
    const TIMELINE_SCHEMA = {
        type: 'object',
        properties: {
            video: {
                type: 'object',
                properties: {
                    jellyfin_item_id: { type: 'string', nullable: true },
                    name: { type: 'string', nullable: true, description: 'The file name a lease records as video_source, from Jellyfin, or from the observations when Jellyfin does not answer.' },
                    duration_s: { type: 'number', nullable: true, description: 'Null when Jellyfin could not be read.' },
                    fps: { type: 'number', nullable: true, description: 'The rate frames are turned into seconds at.' },
                    fps_assumed: { type: 'boolean', description: 'True when the video could not be read and fps is the 25 a lease assumes.' },
                },
            },
            span: { type: 'object', properties: { from_s: { type: 'number' }, to_s: { type: 'number' } }, description: 'What the timeline covers: a piece\'s own range, or the whole video for a run.' },
            bucket_s: { type: 'integer', description: 'Seconds per bucket, chosen so the span has at most 60.' },
            pieces: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        job_id: { type: 'integer' }, state: { type: 'string' },
                        start_frame: { type: 'integer', nullable: true }, end_frame: { type: 'integer', nullable: true },
                        start_s: { type: 'number', nullable: true }, end_s: { type: 'number', nullable: true },
                    },
                },
            },
            species: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        species_id: { type: 'integer', nullable: true },
                        name: { type: 'string' },
                        total: { type: 'integer' },
                        counts: { type: 'array', items: { type: 'integer' }, description: 'One count per bucket, from span.from_s.' },
                    },
                },
            },
        },
    };

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs/:id/timeline',
        summary: 'An inference job\'s video, range and species over time',
        description:
            'Which video one inference job ran on, by name, with its length and frame rate; the stretch of it the job covered, in seconds of that video; and its observations counted per species per stretch of time, so a screen can say when in the video anything was found. '
            + 'Counted in the database, from each observation\'s `mediaPosition`, the time in the video it was seen. '
            + 'Jellyfin not answering costs the duration, not the timeline: the name falls back to what the observations recorded.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the job.' },
        ],
        responses: {
            200: { description: 'The timeline.', content: { 'application/json': { schema: TIMELINE_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const jobId = Number(req.params.id);

            if (!Number.isInteger(jobId) || jobId <= 0) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'The job id must be a positive integer.');
            }

            const timeline = await inferenceOutcomeController.getTimeline({ jobId });

            if (!timeline) {
                throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `No inference job ${jobId}.`);
            }

            res.json(timeline);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/batches/:batch_id/timeline',
        summary: 'A run\'s video, its pieces and species over the whole video',
        description:
            'The same as `GET /gpu/jobs/{id}/timeline` for every piece of one run together: the video, each piece\'s range and state, so a screen can draw which stretches are done, running, queued or ended, and the species counted across the whole video.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'batch_id', required: true, schema: { type: 'string', format: 'uuid' }, description: 'The run, as its pieces carry it.' },
        ],
        responses: {
            200: { description: 'The timeline.', content: { 'application/json': { schema: TIMELINE_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const batchId = String(req.params.batch_id || '');

            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId)) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'batch_id must be a uuid.');
            }

            const timeline = await inferenceOutcomeController.getTimeline({ batchId });

            if (!timeline) {
                throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `No inference job carries batch_id ${batchId}.`);
            }

            res.json(timeline);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs/:id/observations',
        summary: 'What an inference job actually produced',
        description:
            'The count of observations a job wrote, broken down by species, plus the session and model it wrote them under so a reader can open them. **This is the answer to "did it work", which a job state cannot give**: a job succeeds when its bytes arrive and are ingested, and ingesting an empty detections file is a success that produced nothing.\n\n'
            + '**Grouped by `species_id`, with the label the model gave beside it.** Those are two different facts and they drift apart as soon as anybody reviews the output: a species correction changes `species_id` and deliberately never rewrites `comname`, which stays the label the model produced. A breakdown keyed on that label would keep counting a corrected observation under a name somebody has already rejected, so `species_name` is what it is and `reported_name` is what the model said. Where they disagree, the disagreement is the interesting part.\n\n'
            + '**An unresolved species is counted, not dropped.** An observation whose `species_id` is null is still something the job produced, and a breakdown that omitted it would not add up to the total beside it.\n\n'
            + '**Zero observations is a real answer, not an error.** A job can run every frame, hand over an empty detections file, be ingested correctly and have found nothing -- which is what happened on job 21789.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the job.' },
        ],
        responses: {
            200: {
                description: 'What the job produced.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                job_id: { type: 'integer' },
                                kind: { type: 'string' },
                                state: { type: 'string' },
                                session_id: { type: 'integer', nullable: true, description: 'From the job spec. Null for a job whose spec names no session, which can never produce observations.' },
                                ml_model_id: { type: 'integer', nullable: true },
                                observations: { type: 'integer' },
                                species: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            species_id: { type: 'integer', nullable: true },
                                            species_name: { type: 'string', nullable: true, description: 'What it is, after any correction. Null when the species was never resolved.' },
                                            reported_name: { type: 'string', nullable: true, description: 'What the model called it, which a correction never rewrites.' },
                                            observations: { type: 'integer' },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const outcome = await inferenceOutcomeController.getJobOutcome(req.params.id);

            if (!outcome) {
                throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `GPU job ${req.params.id} was not found.`);
            }

            res.json(outcome);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/jobs/:id',
        summary: 'Fetch one job with its attempts and artifacts',
        description:
            'Returns the job, every attempt at it in lease-epoch order so the history reads forwards, and every artifact it produced. A job attempted three times has three attempt rows, each recording which machine held it, how far it got and why it ended -- a job and one machine\'s attempt at it are deliberately separate records, so a retry does not overwrite the account of what went wrong the first time.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the job to fetch.' },
        ],
        responses: {
            200: {
                description: 'The job, its attempts, and its artifacts.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobDetail' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.getJob(req.params.id);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs',
        summary: 'Queue GPU work, splitting a long video if asked',
        description:
            'Creates one job, or -- given `piece_frames` -- a batch of jobs sharing a `batch_id`, each covering its own piece of the frame range. N independent jobs rather than one job with children, so each piece leases, retries and fails on its own, which is what lets ten machines share a ten-hour video without any of them knowing about the others. The range is half-open -- `start_frame` is included, `end_frame` is one past the last frame -- so the pieces tile it exactly: the `end_frame` of one piece is the `start_frame` of the next, the frames covered are `end_frame - start_frame` with no off-by-one, and no frame is processed twice or missed. The last piece is short rather than over-long. An empty range is refused rather than queued. A range is required even for a whole video, so nothing downstream has to special-case the undivided case. The whole batch is inserted in one transaction: half a batch is worse than none, because somebody would have to work out which pieces were missing before resubmitting.\n\n`spec.video` carries **exactly one** of `jellyfin_item_id` or `url`; both together is refused rather than one silently winning. An item id is resolved to a playable URL when a worker leases the job, not here. A bare `url` is any other reachable source and needs `source_name` with it, because that is what appears as `video_source` on every observation and cannot be guessed from a URL.\n\n`spec.session` says where observations go, and takes one of three forms. `{session_id}` names a session that exists. `{project_id, dive, line, type}` describes one, and the ingest finds an existing session for that dive and line before creating one -- deliberately, because a job is one piece of a video and the same dive is submitted many times over. `{project_id, dive, line, per_run: true}` makes a **new session for this run**, which is the form the dashboard submits: who ran it differs between runs, so each run is its own session under the dive, recorded with `is_automated` and the submitter in `created_by`. A piece split is still one run and its jobs share the session. With `per_run`, `type` may be left out and is derived from the model\u2019s species list -- refused rather than guessed when a model was trained across more than one, because a session reads against a single list and half the output could not be named in whichever was picked. A `type` the spec names wins over the derived one. The session created is reported back on the response.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobSubmitRequest' } } },
        },
        responses: {
            200: {
                description: 'The jobs created, and the batch they share if there is one.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobSubmitResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.submitJobs(req.body || {}, req.principal);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/:id/cancel',
        summary: 'Cancel a GPU job',
        description:
            'Marks the job cancelled at once. A machine running it finds out at its next heartbeat -- the only channel MARP has for telling it anything -- and then reports a terminal result of its own, so "cancelled" here means the coordinator has stopped wanting the work rather than that the machine has already stopped doing it. The lease is still extended while it winds down, so a worker reporting back is not declared expired mid-shutdown. Cancelling a job that has already finished is not an error and changes nothing; the answer says so with `changed: false`.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the job to cancel.' },
        ],
        responses: {
            200: {
                description: 'The job as it now stands, and whether this call changed it.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobCancelResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.cancelJob(req.params.id);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/cancel',
        summary: 'Cancel a selection of jobs, or every piece of one run',
        description:
            'Cancels the jobs named by `ids`, or every job sharing one `batch_id` -- the pieces of one split video. Exactly one of the two. Each job is cancelled exactly as `POST /gpu/jobs/{id}/cancel` would cancel it, and all of them in one transaction, so a run is cancelled together or not at all.\n\n'
            + '**A job that has already finished is skipped and named**, with its state as the reason, and so is an id with no job. Cancelling something finished does nothing, which is not an error, but a caller who asked for 82 and got 70 is owed the other 12.\n\n'
            + 'A selection by `ids` is capped at 200, the same as a bulk delete. A run is not capped: it is a set MARP made, named rather than listed.',
        tags: [GPU_TAG],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobsCancelRequest' } } },
        },
        responses: {
            200: {
                description: 'How many were cancelled, and each one that was not with why.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobsCancelResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.cancelJobs(req.body || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'jobs:read',
        path: '/api/gpu/coverage',
        summary: 'Which frames of a video have actually been processed',
        description:
            'Answers "is this dive actually done?" from the record rather than from recollection. Returns the frame intervals a video has succeeded work over, the intervals it does not, and how long the video really is.\n\n'
            + '**Covered means an attempt reported covering it, never that a job asked to.** A job submitted 0-60,000 that finished at 22,320 because the video ran out covers 22,320 frames; reading the submitted range instead would call the video done. Coverage comes from `completed_through_frame` on the attempts, which is recorded on every outcome that did work.\n\n'
            + 'The extent comes from Jellyfin. The alternative -- the largest range anybody happened to submit -- makes "complete" mean "as complete as the biggest request", which cannot notice that a video is longer than anyone thought. A video Jellyfin cannot size returns its covered intervals with a null `extent` and null `gaps`, rather than a gap list measured against a guess.\n\n'
            + '**Read-only.** Nothing is requeued. What is *owed* turns on what a cancelled job means -- today that word covers both "we changed our mind" and "this never got done" -- and nothing automatic should act on a word carrying two meanings.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'query', name: 'jellyfin_item_id', required: false, schema: { type: 'string' }, description: 'The video, by Jellyfin item id. Give this or `source_name`, not both.' },
            { in: 'query', name: 'source_name', required: false, schema: { type: 'string' }, description: 'The video, by the `source_name` a job carried with a bare url. Cannot be sized by Jellyfin, so `extent` and `gaps` come back null.' },
            { in: 'query', name: 'session_id', required: false, schema: { type: 'integer' }, description: 'Only work recorded under this session. Omitted, every session over this video counts.' },
        ],
        responses: {
            200: {
                description: 'What has been covered, what has not, and how long the video is.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuCoverageResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.coverage(req.query || {});
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'delete',
        permission: 'jobs:write',
        path: '/api/gpu/jobs',
        summary: 'Delete every job in one state',
        description:
            'Removes finished work that is only cluttering the queue. **`failed` is the only state this will delete**, and that is a decision rather than a first instalment: a `cancelled` job is one somebody changed their mind about, there are far more of them, and nobody has asked. The two are not interchangeable -- `observations.gpu_job_id` is `ON DELETE SET NULL`, so deleting a job that produced observations leaves them in place with nothing recording where they came from, which is provenance going quietly.\n\n'
            + '**What goes with the job:** its attempts cascade, and the per-attempt event log cascades with them. That is much the larger half -- the attempts carry `failure_reason` and the events carry the log, several times as many rows. A caller should say so before asking for this.\n\n'
            + '**What does not go:** a job an artifact still references. `artifacts.job_id` is `ON DELETE RESTRICT`, and those jobs are **excluded by the query rather than attempted**, so the constraint never fires and a partial result is reported as a partial result rather than as an error. Their ids come back in `blocked`. The artifacts themselves are never touched: deleting the output to tidy the record of the work would be the wrong trade.\n\n'
            + '**What this would take is answered by `GET /gpu/jobs/deletable`**, over exactly these rows -- same `NOT EXISTS`, so the count and the act cannot drift apart. It is a separate verb rather than a flag here because an unknown query parameter is ignored rather than refused, and a `dryRun` an old server did not understand would be this delete.',
        tags: [GPU_TAG],
        parameters: [
            {
                in: 'query', name: 'state', required: false,
                schema: { type: 'string', enum: ['failed'], default: 'failed' },
                description: 'Which state to clear. Only `failed` is accepted. Ignored when `ids` is given.',
            },
            {
                in: 'query', name: 'ids', required: false,
                schema: { type: 'string', example: '11254,9071,8800' },
                description:
                    'A selection, comma-separated, at most 200. Jobs that are safe to delete go; the rest come '
                    + 'back in `blocked` with the reason. **There is no way to force one through here** -- a job '
                    + 'holding observations has to be deleted on its own, where its own count is shown.',
            },
        ],
        responses: {
            200: {
                description: 'How many went, and which were held back.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                state: { type: 'string', example: 'failed' },
                                deleted: { type: 'integer', example: 1170 },
                                blocked: {
                                    type: 'array', items: { type: 'integer' },
                                    description: 'Jobs an artifact references, which were left alone.',
                                },
                            },
                        },
                    },
                },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const query = req.query || {};

            /* Two verbs on one path: clear a state, or delete a selection. They share
               the `{deleted, blocked}` shape and the rule that nothing unsafe goes, and
               `ids` wins because naming jobs is more specific than naming a state. */
            res.json(query.ids
                ? await gpuController.deleteJobsByIds(query)
                : await gpuController.deleteJobsInState(query));
        }),
    });

    registerVersionedRoute(app, {
        method: 'delete',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/:id',
        summary: 'Delete one job',
        description:
            'Removes a single job and its attempts, whatever state it is in.\n\n'
            + '**A job that produced observations does not delete on the first request.** `observations.gpu_job_id` is `ON DELETE SET NULL`, so deleting such a job neither refuses nor cascades: it leaves every observation in place and silently removes the link back to the run that produced it. Measured on the development corpus, the succeeded jobs hold **114,866 observations** between them and every other state holds none -- so this is a real loss on exactly the jobs a person is most likely to tidy away, and an invisible one. The first request answers **409 with the number of observations that job produced**; resend with `acknowledgeObservations=true` to go ahead. The count is that job\'s own, queried for the occasion, not a general warning.\n\n'
            + '**A job an artifact references is refused outright**, because `artifacts.job_id` is RESTRICT. Deleting the artifact to make the job deletable would be destroying the output to tidy the record of the work.\n\n'
            + 'The foreign key is deliberately left as SET NULL: it is the schema\'s existing decision and other things depend on it. The guard belongs here, where it can say what it is about to cost.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'The job.' },
            {
                in: 'query', name: 'acknowledgeObservations', required: false,
                schema: { type: 'boolean', default: false },
                description: 'Required when the job produced observations; confirms their provenance may be unlinked.',
            },
        ],
        responses: {
            200: {
                description: 'The job is gone.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                deleted: { type: 'integer' },
                                observationsUnlinked: { type: 'integer' },
                                attemptsRemoved: { type: 'integer' },
                            },
                        },
                    },
                },
            },
            404: { $ref: '#/components/responses/NotFoundError' },
            409: { description: 'Held by an artifact, or it would unlink observations and nobody has said so.' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await gpuController.deleteJob(req.params.id, req.query || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/requeue-interrupted',
        summary: 'Queue the frames that interrupted work left owed',
        description:
            'Finds work that stopped part-way and queues jobs over exactly the frames nobody covered. The spec is copied from the interrupted job rather than decided afresh -- same model, same params, same reduction -- because what is owed is the rest of that work.\n\n'
            + '**Only `interrupted` work.** A `cancelled` job means a human changed their mind and nothing is missing. A `failed` job has already been retried as far as retrying is worth, and requeueing it on a schedule would spend GPU time on something that is probably broken rather than unlucky; it stays visible as `failed` for somebody to look at and resubmit deliberately.\n\n'
            + 'Safe to call twice: gaps are recomputed from coverage each time, and a range already waiting in the queue is not covered, so nothing is queued over it again.\n\n'
            + 'A video Jellyfin cannot size is skipped and says so, rather than being given work over frames that may not exist.',
        tags: [GPU_TAG],
        requestBody: {
            required: false,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuRequeueRequest' } } },
        },
        responses: {
            200: {
                description: 'What was queued, per video.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuRequeueResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.requeueInterrupted(req.body || {}, req.principal);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'jobs:write',
        path: '/api/gpu/jobs/:id/ingest',
        summary: 'Turn a finished job\'s result into observations',
        description:
            'Parses the job\'s `observations` artifact and writes one observation per finished track, with its keyframes, into the annotation record. This runs by itself when a successful result publishes; the route is the recovery path for when it did not -- a class name that is not a species MARP knows, or a session whose type does not match the model. Those failures leave the bytes held and nothing written, so the fix is to correct the data and call this rather than to run the model again.\n\n'
            + 'Idempotent per job: a job whose observations are already present reports `already_ingested` and writes nothing. **Re-running inference over the same range is a different job and therefore a different set of observations** -- it does not replace or merge the earlier model\'s results, because comparing two models depends on both surviving.\n\n'
            + 'The class name is resolved to a species by MARP, not by the worker: the worker holds the model\'s own class-index-to-name mapping and sends the name, and where a name matches more than one species row the model\'s trained-species list settles it. An unresolvable or ambiguous name fails the whole ingest rather than skipping an observation.',
        tags: [GPU_TAG],
        parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'ID of the job whose result should be ingested.' },
        ],
        responses: {
            200: {
                description: 'What was written, and what it resolved to.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/GpuJobIngestResponse' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            409: { $ref: '#/components/responses/ConflictError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await gpuController.ingestJobObservations(req.params.id);
            res.json(data);
        }),
    });
}

module.exports = registerGpuRoutes;
module.exports.mountGpuBodyParsing = mountGpuBodyParsing;
module.exports.GPU_API_MOUNT = GPU_API_MOUNT;
module.exports.GPU_ARTIFACT_UPLOAD_MOUNT = GPU_ARTIFACT_UPLOAD_MOUNT;
