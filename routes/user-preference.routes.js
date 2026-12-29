/**
 * A signed-in person's own settings (#415): read one by name, replace it, or forget it.
 *
 * Only ever the caller's own -- there is no user id in the path, so one person can never
 * read or change another's. A service token has no person behind it, so it is refused.
 *
 * Refs MarineAppliedResearch/MARP_API#415.
 *
 * @fileoverview User preference routes and their OpenAPI documentation.
 * @author Isaac Travers
 * @module routes/user-preference.routes
 */

const db = require('../model');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');
const { requireAuthenticated } = require('../middleware/require-permission.middleware');

/** Tag these operations group under in the API documentation. */
const TAG = 'V2 · Preferences';

/* A name is short and plain, so it can sit in a URL and be read in the database. */
const NAME = /^[a-z][a-z0-9._-]{0,99}$/;

/* A setting is small; anything bigger is not a setting. */
const MAX_BYTES = 16 * 1024;

const PREFERENCE_SCHEMA = {
    type: 'object',
    properties: {
        name: { type: 'string', example: 'video.shuttle' },
        value: { description: 'The setting, as JSON. Null when it has never been saved.', nullable: true },
        updated_at: { type: 'string', format: 'date-time', nullable: true },
    },
};

/** The caller's user id, or a 401/403 when the caller is not a person. */
function personOf(req) {
    if (!req.principal || req.principal.type !== 'user') {
        throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'Preferences belong to a signed-in person.');
    }
    return req.principal.id;
}

/** The name from the path, or a 400. */
function nameOf(req) {
    const { name } = req.params;
    if (!NAME.test(name || '')) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'A preference name is lower-case letters, digits, dots, dashes or underscores.');
    return name;
}

/**
 * Registers the preference routes.
 *
 * @param {Object} app - Express app.
 */
function registerUserPreferenceRoutes(app) {
    const nameParam = { in: 'path', name: 'name', required: true, schema: { type: 'string' }, example: 'video.shuttle' };

    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/me/preferences/:name',
        summary: 'Read one of your own settings',
        description: 'Returns `value: null` for a setting never saved. Requires a signed-in person.',
        tags: [TAG],
        parameters: [nameParam],
        responses: {
            200: { description: 'The setting.', content: { 'application/json': { schema: PREFERENCE_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            403: { $ref: '#/components/responses/ForbiddenError' },
        },
        handler: [
            requireAuthenticated(),
            asyncHandler(async (req, res) => {
                const userId = personOf(req);
                const name = nameOf(req);
                const [row] = await db.sequelize.query(
                    'SELECT value, updated_at FROM user_preferences WHERE user_id = :userId AND name = :name',
                    { type: db.Sequelize.QueryTypes.SELECT, replacements: { userId, name } },
                );
                res.json({ name, value: row ? row.value : null, updated_at: row ? row.updated_at : null });
            }),
        ],
    });

    registerOpenApiRoute(app, {
        method: 'put',
        path: '/api/v2/me/preferences/:name',
        summary: 'Save one of your own settings',
        description: 'Replaces the whole value. Requires a signed-in person.',
        tags: [TAG],
        parameters: [nameParam],
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['value'], properties: { value: { description: 'Any JSON.' } } } } },
        },
        responses: {
            200: { description: 'Saved.', content: { 'application/json': { schema: PREFERENCE_SCHEMA } } },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            403: { $ref: '#/components/responses/ForbiddenError' },
        },
        handler: [
            requireAuthenticated(),
            asyncHandler(async (req, res) => {
                const userId = personOf(req);
                const name = nameOf(req);
                const body = req.body || {};
                if (!('value' in body) || body.value === undefined || body.value === null) {
                    throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'Give the setting as `value`.');
                }
                const json = JSON.stringify(body.value);
                if (Buffer.byteLength(json) > MAX_BYTES) {
                    throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `A setting is at most ${MAX_BYTES} bytes.`);
                }
                const [row] = await db.sequelize.query(
                    `INSERT INTO user_preferences (user_id, name, value, updated_at)
                     VALUES (:userId, :name, CAST(:json AS jsonb), now())
                     ON CONFLICT (user_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
                     RETURNING value, updated_at`,
                    { type: db.Sequelize.QueryTypes.SELECT, replacements: { userId, name, json } },
                );
                res.json({ name, value: row.value, updated_at: row.updated_at });
            }),
        ],
    });

    registerOpenApiRoute(app, {
        method: 'delete',
        path: '/api/v2/me/preferences/:name',
        summary: 'Forget one of your own settings, back to the default',
        description: 'Afterwards the setting reads as never saved, so the page\'s own default applies -- and goes on applying if that default changes. Requires a signed-in person.',
        tags: [TAG],
        parameters: [nameParam],
        responses: {
            204: { description: 'Forgotten, or there was nothing to forget.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            403: { $ref: '#/components/responses/ForbiddenError' },
        },
        handler: [
            requireAuthenticated(),
            asyncHandler(async (req, res) => {
                const userId = personOf(req);
                const name = nameOf(req);
                await db.sequelize.query('DELETE FROM user_preferences WHERE user_id = :userId AND name = :name',
                    { replacements: { userId, name } });
                res.status(204).end();
            }),
        ],
    });
}

module.exports = registerUserPreferenceRoutes;
