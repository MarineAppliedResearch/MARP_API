/**
 * Application version routes: the latest released version of each MARP client
 * application, and whether a given install is behind it (#261).
 *
 * Reading needs any valid sign-in or token, with no particular permission, so the
 * annotation GUI's existing token can ask at startup without being re-granted.
 * Publishing needs `admin`. This is a lookup, not an updater: nothing here downloads
 * or installs anything, and the inference worker keeps its own release registry
 * (`worker_provisioning.routes.js`).
 *
 * Refs MarineAppliedResearch/MARP_API#261.
 *
 * @fileoverview Application version routes and their OpenAPI documentation.
 * @module routes/application-version.routes
 */

const applicationVersionService = require('../service/application-version.service');
const { asyncHandler } = require('../middleware/error-contract.middleware');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');
const { requirePermission, requireAuthenticated } = require('../middleware/require-permission.middleware');

/** Tag these operations group under in the API documentation. */
const TAG = 'V2 · Applications';

/** How versions are written, said once for every place that takes one. */
const VERSION_FORMAT = 'Dotted whole numbers, one to four parts (`7`, `7.4`, `7.4.1`). A missing part counts as zero, so `7.4` equals `7.4.0`.';

/** The application id in the path. */
const APP_ID_PARAMETER = {
    in: 'path',
    name: 'appId',
    required: true,
    schema: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,100}$' },
    example: 'Video_Processing_GUI',
    description: 'The application, by the id it identifies itself with.',
};

/** An application's version record as both routes return it. */
const VERSION_SCHEMA = {
    type: 'object',
    properties: {
        app_id: { type: 'string', example: 'Video_Processing_GUI' },
        latest_version: { type: 'string', example: '7.4.1', description: VERSION_FORMAT },
        published_at: { type: 'string', format: 'date-time', description: 'When this version was published.' },
        release_notes: { type: 'string', nullable: true },
        download_url: { type: 'string', nullable: true, description: 'Where to get it: a URL or a network folder. Optional.' },
        current_version: { type: 'string', nullable: true, example: '7.4', description: 'The installed version the caller sent, or null.' },
        update_available: {
            type: 'boolean',
            nullable: true,
            description: 'True only when `latest_version` is newer than `current_version`; an equal or newer install is false. Null when no current version was sent.',
        },
    },
};

/**
 * The person publishing, when it is a person; a token publishes anonymously.
 *
 * @param {Object} req
 * @returns {number|null}
 */
const publisherId = (req) => (req.principal && req.principal.type === 'user' ? req.principal.id : null);

/**
 * Registers the application version routes.
 *
 * @param {Object} app - Express app.
 */
function registerApplicationVersionRoutes(app) {
    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/applications/:appId/version',
        summary: 'Read an application\'s latest version, and whether an install is behind it',
        description:
            'For an application\'s startup check. Send the installed version as `current_version` to get `update_available`. ' +
            'Requires a signed-in user or a valid token, with no particular permission. ' +
            'An application nobody has published a version for is a 404 with code `RESOURCE_NOT_FOUND`, never an update.',
        tags: [TAG],
        parameters: [
            APP_ID_PARAMETER,
            { in: 'query', name: 'current_version', schema: { type: 'string' }, example: '7.4', description: `The installed version. ${VERSION_FORMAT}` },
        ],
        responses: {
            200: { description: 'The latest version, and the comparison when a current version was sent.', content: { 'application/json': { schema: VERSION_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            404: { $ref: '#/components/responses/NotFoundError' },
        },
        handler: [
            requireAuthenticated(),
            asyncHandler(async (req, res) => {
                const { current_version: currentVersion } = req.query || {};
                res.json(await applicationVersionService.check(req.params.appId, currentVersion));
            }),
        ],
    });

    registerOpenApiRoute(app, {
        method: 'put',
        path: '/api/v2/applications/:appId/version',
        summary: 'Publish an application\'s latest version',
        description:
            'Records a release. Creates the application\'s record the first time, and replaces it after that -- including with an ' +
            'older number, which is how a release is withdrawn. Requires the `admin` permission.',
        tags: [TAG],
        parameters: [APP_ID_PARAMETER],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['latest_version'],
                        properties: {
                            latest_version: { type: 'string', example: '7.4.1', description: VERSION_FORMAT },
                            release_notes: { type: 'string', nullable: true },
                            download_url: { type: 'string', nullable: true, description: 'A URL or a network folder. Optional.' },
                        },
                    },
                },
            },
        },
        responses: {
            200: { description: 'Published.', content: { 'application/json': { schema: VERSION_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            403: { $ref: '#/components/responses/ForbiddenError' },
        },
        handler: [
            requirePermission('admin'),
            asyncHandler(async (req, res) => {
                const body = req.body || {};
                res.json(await applicationVersionService.publish({
                    appId: req.params.appId,
                    latestVersion: body.latest_version,
                    releaseNotes: body.release_notes,
                    downloadUrl: body.download_url,
                    userId: publisherId(req),
                }));
            }),
        ],
    });
}

module.exports = registerApplicationVersionRoutes;
