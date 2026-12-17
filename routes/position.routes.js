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
const liveMap = require('../service/live-map.service');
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

/**
 * The projects (`project=1,2`) and optional site (`site=AI1`) a map view opens, or a 400.
 *
 * @param {Object} query
 * @returns {{projectIds: Array<number>, siteCode: (string|null)}}
 */
function scopeOf(query) {
    const parts = String(query.project ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    if (!parts.length || parts.length > 200) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'project must list from 1 to 200 project ids, comma separated.');
    }
    const site = String(query.site ?? '').trim();
    return { projectIds: parts.map((p) => wholeNumber(p, 'project')), siteCode: site || null };
}

/**
 * `bbox=west,south,east,north` in degrees, no more than a degree each way, or a 400.
 *
 * @param {*} value
 * @returns {{west: number, south: number, east: number, north: number}}
 */
function boxOf(value) {
    const n = String(value ?? '').split(',').map(Number);
    const [west, south, east, north] = n;
    if (n.length !== 4 || n.some((v) => !Number.isFinite(v)) || west >= east || south >= north
        || east - west > 1 || north - south > 1 || south < -90 || north > 90) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'bbox must be west,south,east,north in degrees, at most 1 degree across.');
    }
    return { west, south, east, north };
}

/**
 * The query panel's filters, or a 400. Every one is optional; together they narrow what a scope
 * opens to the transects, and the observations on them, that match.
 *
 * @param {Object} query
 * @returns {{species: Array<number>, types: Array<string>, designation: (string|null), from: (string|null),
 *     to: (string|null), minDepth: (number|null), maxDepth: (number|null)}}
 */
function filtersOf(query) {
    const bad = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);
    const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const species = list(query.species);
    const types = list(query.type);
    const models = list(query.model);
    const users = list(query.user);
    if (species.length > 200) throw bad('species must list at most 200 species ids.');
    if (models.length > 50) throw bad('model must list at most 50 model ids.');
    if (users.length > 200) throw bad('user must list at most 200 user ids.');
    if (types.length > 50 || types.some((t) => t.length > 64)) throw bad('type must list at most 50 observation types.');
    const designation = String(query.designation ?? '').trim() || null;
    if (designation && !['MPA', 'Reference', 'none'].includes(designation)) throw bad('designation must be MPA, Reference or none.');
    const day = (v, name) => {
        const s = String(v ?? '').trim();
        if (!s) return null;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${name} must be a date, YYYY-MM-DD.`);
        return s;
    };
    const metres = (v, name) => {
        if (v === undefined || v === '') return null;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 11000) throw bad(`${name} must be a depth in metres, 0 to 11000.`);
        return n;
    };
    return {
        species: species.map((s) => wholeNumber(s, 'species')), types, designation,
        models: models.map((m) => wholeNumber(m, 'model')), users: users.map((u) => wholeNumber(u, 'user')),
        from: day(query.from, 'from'), to: day(query.to, 'to'),
        minDepth: metres(query.minDepth, 'minDepth'), maxDepth: metres(query.maxDepth, 'maxDepth'),
    };
}

const filterParameters = [
    { in: 'query', name: 'species', required: false, schema: { type: 'string', example: '412,57' }, description: 'Species ids (`observations.species_id`), comma separated: only observations of these.' },
    { in: 'query', name: 'type', required: false, schema: { type: 'string', example: 'Fish,GULF_Fish' }, description: 'Session types, comma separated: only observations in these.' },
    { in: 'query', name: 'model', required: false, schema: { type: 'string', example: '247' }, description: 'Model ids (`observations.ml_model_id`), comma separated: only observations these models found.' },
    { in: 'query', name: 'user', required: false, schema: { type: 'string', example: '23,421' }, description: "User ids, comma separated: only observations these people recorded -- the observation's own user, or its session's when it names none." },
    { in: 'query', name: 'designation', required: false, schema: { type: 'string', enum: ['MPA', 'Reference', 'none'] }, description: 'Only transects at sites with this designation; `none` is a site with none recorded.' },
    { in: 'query', name: 'from', required: false, schema: { type: 'string', format: 'date' }, description: 'Only transects starting on or after this UTC day.' },
    { in: 'query', name: 'to', required: false, schema: { type: 'string', format: 'date' }, description: 'Only transects starting on or before this UTC day.' },
    { in: 'query', name: 'minDepth', required: false, schema: { type: 'number', minimum: 0 }, description: "Only observations where the ROV was at least this deep (m) at the observation's second." },
    { in: 'query', name: 'maxDepth', required: false, schema: { type: 'number', minimum: 0 }, description: 'Only observations where the ROV was at most this deep (m).' },
];

const scopeParameters = [
    { in: 'query', name: 'project', required: true, schema: { type: 'string', example: '115,116' }, description: 'Project ids, comma separated.' },
    { in: 'query', name: 'site', required: false, schema: { type: 'string', example: 'AI1' }, description: 'Only the transects at this site code.' },
];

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

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/transects/track',
        summary: "The transects of a site or of whole projects",
        description: "What the map opens when a site or a project is clicked, as it opens a dive, or when a query is run: every transect of the projects (at the site, when one is given) that the filters leave, each drawn from its dive's points thinned to `step` seconds (default 5, raised when the transects would carry more than 150,000 points) and carrying its project and dive. `transects` lists them all, including any with too few points to draw, each with `hits` (its observations that match) and `individuals` (what those count). A filter on observations keeps only the transects with a match.",
        tags: TAGS,
        parameters: [...scopeParameters, ...filterParameters, stepParameter(5)],
        responses: { 200: geojson, 404: { description: 'No transects with times match.' } },
        handler: asyncHandler(async (req, res) => {
            const fc = await positionRepository.scopeTrack(scopeOf(req.query),
                wholeNumber(req.query.step, 'step', { max: 3600, fallback: 5 }), filtersOf(req.query));
            if (!fc) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'No transects with times match.');
            res.json(fc);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/position/transects/observations',
        summary: "The observations on a site's or projects' transects, in a box",
        description: "Every observation on the transects of the projects (at the site, when one is given) that pass through `bbox`, placed as a dive's are. The box is what keeps a whole project's observations from being placed at once: the map asks for what is in view.",
        tags: TAGS,
        parameters: [...scopeParameters, ...filterParameters, { in: 'query', name: 'bbox', required: true, schema: { type: 'string', example: '-119.45,34.01,-119.43,34.03' }, description: 'west,south,east,north in degrees, at most 1 degree across.' }],
        responses: { 200: { description: 'Observations with positions.', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } },
        handler: asyncHandler(async (req, res) => {
            res.json(await positionRepository.scopeObservations(scopeOf(req.query), boxOf(req.query.bbox), filtersOf(req.query)));
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/position/live',
        summary: 'What the GPU workers are processing now, and each observation as it is written',
        description: "A stream of server-sent events (`text/event-stream`) for the Dive map's live view, every 3 seconds until the map closes it. `processing` lists every piece a worker is processing on a transect: its model, worker and frame, and where the ROV was at that frame -- the frame is the worker's last heartbeat, every ten seconds, timed by the video's clock -- or, when it cannot be placed, why not. `observations` carries the observations written since the last event that are on the transects asked for and match the query, placed as `/transects/observations` places them. The projects are optional here: none is every project. The query chooses the observations; of it, only the models also choose the pieces.",
        tags: TAGS,
        parameters: [
            { in: 'query', name: 'project', required: false, schema: { type: 'string', example: '72' }, description: 'Project ids, comma separated. None is every project.' },
            { in: 'query', name: 'site', required: false, schema: { type: 'string', example: 'SL2' }, description: 'Only the transects at this site code.' },
            ...filterParameters,
        ],
        responses: { 200: { description: 'An event stream that stays open.', content: { 'text/event-stream': { schema: { type: 'string' } } } } },
        handler: asyncHandler(async (req, res) => {
            const projects = String(req.query.project ?? '').trim();
            const scope = projects ? scopeOf(req.query) : { projectIds: [], siteCode: String(req.query.site ?? '').trim() || null };
            liveMap.subscribe(req, res, { ...scope, filters: filtersOf(req.query) });
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/position/query/options',
        summary: "What the Dive map's query panel can filter by",
        description: 'The session types, species, models and people of the observations on transects, with how many of each; the sites transects ran at, with their designation; and the first and last transect start.',
        tags: TAGS,
        responses: { 200: { description: 'Filter options.', content: { 'application/json': { schema: { type: 'object' } } } } },
        handler: asyncHandler(async (req, res) => {
            res.json(await positionRepository.queryOptions());
        }),
    });
}

module.exports = registerPositionRoutes;
