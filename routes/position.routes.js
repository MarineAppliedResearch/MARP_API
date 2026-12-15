/**
 * Position-data routes: what the dive map draws (#393, R10-R12).
 *
 * Read-only views of dives, transects and the ROV's per-second track. Tracks come
 * back as GeoJSON, thinned on the server to one point every `step` seconds, so a
 * whole cruise draws in one request. Each route asks for `projects:read`, the
 * permission that already reads survey data.
 *
 * @fileoverview Position-data map routes and their OpenAPI documentation.
 * @module routes/position.routes
 */

'use strict';

const positionRepository = require('../repository/position.repository');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

const TAGS = ['Position data'];

/**
 * A positive whole number from a path or query value, or a 400.
 *
 * @param {*} value
 * @param {string} name - For the error message.
 * @param {Object} [range] - { min, max, fallback }.
 * @returns {number}
 */
function wholeNumber(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
    if ((value === undefined || value === '') && fallback !== undefined) return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${name} must be a whole number from ${min} to ${max}.`);
    }
    return n;
}

const geojson = {
    description: 'A GeoJSON FeatureCollection. Each line carries `times`, `depths`, `altitudes` and `temperatures` parallel to its coordinates.',
    content: { 'application/json': { schema: { type: 'object' } } },
};
const notFound = (what) => ({ description: `No ${what} with that id has position data.` });
const stepParameter = (fallback) => ({
    in: 'query', name: 'step', required: false, schema: { type: 'integer', minimum: 1, maximum: 3600, default: fallback },
    description: 'Keep one point every this many seconds.',
});

/**
 * Register the position-data routes on `app`.
 *
 * @param {Object} app - Express application instance.
 * @returns {void}
 */
function registerPositionRoutes(app) {
    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/projects',
        summary: 'Projects that have dives',
        description: 'Every project with at least one dive, with its cruise id, vessel, and how many dives and transects it has.',
        tags: TAGS,
        responses: { 200: { description: 'Projects with dives.', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } },
        handler: asyncHandler(async (req, res) => {
            res.json(await positionRepository.listProjects());
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/projects/:projectId/dives',
        summary: "A project's dives and their transects",
        description: 'Each dive with its vehicle, times and number of recorded seconds, and each transect with its site.',
        tags: TAGS,
        parameters: [{ in: 'path', name: 'projectId', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'Dives with transects.', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } }, 404: notFound('project') },
        handler: asyncHandler(async (req, res) => {
            const dives = await positionRepository.listDives(wholeNumber(req.params.projectId, 'projectId'));
            if (!dives) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'That project has no dives.');
            res.json(dives);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/projects/:projectId/tracks',
        summary: "Every dive's track in a project, and its sites",
        description: 'One line per dive, thinned to `step` seconds (default 30), and a point per site where its transects ran.',
        tags: TAGS,
        parameters: [{ in: 'path', name: 'projectId', required: true, schema: { type: 'integer' } }, stepParameter(30)],
        responses: { 200: geojson, 404: notFound('project') },
        handler: asyncHandler(async (req, res) => {
            const fc = await positionRepository.projectTracks(
                wholeNumber(req.params.projectId, 'projectId'),
                wholeNumber(req.query.step, 'step', { max: 3600, fallback: 30 }));
            if (!fc) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'That project has no dives.');
            res.json(fc);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/dives/:diveId/track',
        summary: "One dive's track, with its transects",
        description: "The dive's line thinned to `step` seconds (default 5), and one line per transect drawn from the same points.",
        tags: TAGS,
        parameters: [{ in: 'path', name: 'diveId', required: true, schema: { type: 'integer' } }, stepParameter(5)],
        responses: { 200: geojson, 404: notFound('dive') },
        handler: asyncHandler(async (req, res) => {
            const fc = await positionRepository.diveTrack(
                wholeNumber(req.params.diveId, 'diveId'),
                wholeNumber(req.query.step, 'step', { max: 3600, fallback: 5 }));
            if (!fc) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'No dive with that id.');
            res.json(fc);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/position/dives/:diveId/observations',
        summary: "A dive's observations, placed on its track",
        description: "Every observation in a session linked to one of the dive's transects, with its UTC time (the transect's date plus `tc`) and the ROV's position, depth and altitude at that second, or the nearest within 5 seconds.",
        tags: TAGS,
        parameters: [{ in: 'path', name: 'diveId', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'Observations with positions.', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } }, 404: notFound('dive') },
        handler: asyncHandler(async (req, res) => {
            const rows = await positionRepository.diveObservations(wholeNumber(req.params.diveId, 'diveId'));
            if (!rows) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'No dive with that id.');
            res.json(rows);
        }),
    });
}

module.exports = registerPositionRoutes;
