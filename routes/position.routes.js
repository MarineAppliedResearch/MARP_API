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
const mapTiles = require('../service/map-tile-cache.service');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { wholeNumber, scopeOf, filtersOf } = require('../service/position-query');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

const TAGS = ['Position data'];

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

const filterParameters = [
    { in: 'query', name: 'species', required: false, schema: { type: 'string', example: '412,57' }, description: 'Species ids (`observations.species_id`), comma separated: only observations of these.' },
    { in: 'query', name: 'type', required: false, schema: { type: 'string', example: 'Fish,GULF_Fish' }, description: 'Session types, comma separated: only observations in these.' },
    { in: 'query', name: 'model', required: false, schema: { type: 'string', example: '247' }, description: 'Model ids (`observations.ml_model_id`), comma separated: only observations these models found. `none` is observations no model found -- recorded by a person.' },
    { in: 'query', name: 'transect', required: false, schema: { type: 'string', example: '400' }, description: 'Transect ids, comma separated: only these transects.' },
    { in: 'query', name: 'user', required: false, schema: { type: 'string', example: '23,421' }, description: "User ids, comma separated: only observations these people recorded -- the observation's own user, or its session's when it names none." },
    { in: 'query', name: 'designation', required: false, schema: { type: 'string', enum: ['MPA', 'Reference', 'none'] }, description: 'Only transects at sites with this designation; `none` is a site with none recorded.' },
    { in: 'query', name: 'from', required: false, schema: { type: 'string', format: 'date' }, description: 'Only transects starting on or after this UTC day.' },
    { in: 'query', name: 'to', required: false, schema: { type: 'string', format: 'date' }, description: 'Only transects starting on or before this UTC day.' },
    { in: 'query', name: 'minDepth', required: false, schema: { type: 'number', minimum: 0 }, description: "Only observations where the ROV was at least this deep (m) at the observation's second." },
    { in: 'query', name: 'maxDepth', required: false, schema: { type: 'number', minimum: 0 }, description: 'Only observations where the ROV was at most this deep (m).' },
    { in: 'query', name: 'mosaic', required: false, schema: { type: 'string', example: '{"species":[412],"reviewStatus":["unreviewed","flagged"]}' }, description: "A Mosaic question, as JSON: the `filters` object the Mosaic's page query takes. Only the observations it shows." },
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
        permission: 'observations:read',
        path: '/api/position/dives/:diveId/seconds',
        summary: "Every second of a dive, for the Dive map's data table",
        description: "Each second with a position, in time order: `second` (seconds since 2000-01-01 UTC, as the video window counts), the ROV's latitude, longitude, depth, altitude and temperature, the transect it was on (`line`), the habitat ranges covering it (`habitat`, their substrates), the other observations placed at that second (`records`: id, type, name, count, note), and the notes on any of them, a habitat range's at its first second (`notes`).",
        tags: TAGS,
        parameters: [{ in: 'path', name: 'diveId', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'The dive and its seconds.', content: { 'application/json': { schema: { type: 'object' } } } }, 404: notFound('dive') },
        handler: asyncHandler(async (req, res) => {
            const out = await positionRepository.diveSeconds(wholeNumber(req.params.diveId, 'diveId'));
            if (!out) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'No dive with that id.');
            res.json(out);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'projects:read',
        path: '/api/position/tiles/:layer/:z/:x/:y',
        summary: "A Dive map base-map tile, kept by MARP",
        description: "The Dive map's base maps through MARP: `osm` (OpenStreetMap), `ocean` (Esri Ocean), `gebco` (GEBCO bathymetry) and `relief` (NOAA NCEI hillshade). Each tile is fetched from its server the first time anybody asks for it and kept, on the file server or on this server's disk, so the kept one is served after -- to everyone, and without an internet connection. `z` goes no closer than the layer has anything to show (19, 13, 12 and 18).",
        tags: TAGS,
        parameters: [
            { in: 'path', name: 'layer', required: true, schema: { type: 'string', enum: Object.keys(mapTiles.LAYERS) } },
            { in: 'path', name: 'z', required: true, schema: { type: 'integer' } },
            { in: 'path', name: 'x', required: true, schema: { type: 'integer' } },
            { in: 'path', name: 'y', required: true, schema: { type: 'integer' } },
        ],
        responses: {
            200: { description: 'The tile.', content: { 'image/png': {}, 'image/jpeg': {} } },
            302: { description: 'Where the file server has the tile, for a browser, when it is set to send files itself.' },
            404: { description: 'No such layer, or no such tile in it.' },
            502: { description: 'The tile is not kept here and its server could not give it.' },
        },
        handler: asyncHandler(async (req, res) => {
            const [z, x, y] = [req.params.z, req.params.x, req.params.y].map(Number);
            let found;
            try {
                // A program's token does not follow a redirect to another server; a browser's sign-in does.
                found = await mapTiles.tile(req.params.layer, z, x, y, { mayRedirect: req.principal.type === 'user' });
            } catch (error) {
                throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR, 'That tile is not kept here and its map server could not be reached.');
            }
            if (!found) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'No such map layer or tile.');
            if (found.redirect) return res.set('Cache-Control', 'no-store').redirect(302, found.redirect);
            // A browser keeps it a week too, so a map it has drawn redraws without asking.
            res.setHeader('Cache-Control', 'private, max-age=604800');
            res.type(found.type);
            return found.file ? res.sendFile(found.file) : res.send(found.bytes);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'admin',
        path: '/api/admin/map-tiles',
        summary: "The Dive map's tile cache: its size limit and what it uses",
        description: 'The most disk the kept map tiles may use, what they use now and how many there are, and where they are kept.',
        tags: TAGS,
        responses: { 200: { description: '`maxBytes`, `totalBytes`, `tiles`, `changedAt`, `storageLocation` and `onFileServer`. The use is null when the file server is not answering.' } },
        handler: asyncHandler(async (req, res) => {
            res.json(await mapTiles.status());
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'admin',
        path: '/api/admin/map-tiles',
        summary: "Change the Dive map's tile cache size limit",
        description: 'Sets the most disk the kept map tiles may use. Past it the oldest tiles are removed until they use 90% of it -- at once, when the limit is lowered below what they use. A removed tile is fetched again the next time somebody looks at it.',
        tags: TAGS,
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['maxBytes'], properties: { maxBytes: { type: 'integer', minimum: 104857600 } } } } },
        },
        responses: { 200: { description: 'The new status, with `eviction`: how many tiles were removed and the bytes freed, or null when the file server was not answering and will be told later.' }, 400: { description: 'Not a limit.' } },
        handler: asyncHandler(async (req, res) => {
            const userId = req.principal && req.principal.type === 'user' ? req.principal.id : null;
            try {
                res.json(await mapTiles.updateSettings(Number(req.body && req.body.maxBytes), userId));
            } catch (error) {
                if (error instanceof TypeError) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, error.message);
                throw error;
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/position/observations/:observationId',
        summary: 'One observation, placed on its track',
        description: "Where one observation was seen, placed as a dive's observations are, with its dive and project -- what the Dive map opens when it is asked to show one observation. `lat` is null when the ROV has no position within 5 seconds of it.",
        tags: TAGS,
        parameters: [{ in: 'path', name: 'observationId', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'The observation, with `diveId` and `projectId`.', content: { 'application/json': { schema: { type: 'object' } } } }, 404: { description: 'No observation with that id is on a transect with times.' } },
        handler: asyncHandler(async (req, res) => {
            const row = await positionRepository.placedObservation(wholeNumber(req.params.observationId, 'observationId'));
            if (!row) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'That observation is not on a transect with position data.');
            res.json(row);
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
        path: '/api/position/coverage',
        summary: 'Where each model has run',
        description: "For each model asked for and each transect it has run on, the stretches of the ROV's track its finished inference and tracking jobs cover, and its running ones up to the frame reached, thinned to `step` seconds (1, raised for a large answer). A job's frames are placed by its video's clock; `unplaced` counts the jobs whose video has none. Failed and cancelled jobs cover nothing. The Dive map draws these side by side in each model's colour, live for the models running now and from the query panel for any model.",
        tags: TAGS,
        parameters: [
            { in: 'query', name: 'model', required: true, schema: { type: 'string', example: '244,251' }, description: 'Model ids, comma separated, at most 50.' },
            { in: 'query', name: 'dive', required: false, schema: { type: 'string', example: '812' }, description: 'Only these dives, comma separated, at most 200.' },
            { in: 'query', name: 'project', required: false, schema: { type: 'string', example: '419' }, description: 'Only these projects, comma separated, at most 200.' },
        ],
        responses: { 200: { description: 'The stretches, by model and transect.', content: { 'application/json': { schema: { type: 'object' } } } } },
        handler: asyncHandler(async (req, res) => {
            const ids = (name, max) => {
                const parts = String(req.query[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
                if (parts.length > max) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${name} must list at most ${max} ids.`);
                return parts.map((p) => wholeNumber(p, name));
            };
            const modelIds = ids('model', 50);
            if (!modelIds.length) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'model must list at least one model id.');
            const diveIds = ids('dive', 200);
            const projectIds = ids('project', 200);
            res.json(await liveMap.coverage({ modelIds, diveIds: diveIds.length ? diveIds : null, projectIds: projectIds.length ? projectIds : null }));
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
