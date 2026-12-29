/**
 * The mosaic reviewer's query routes, and the source-video inspector's read (#181).
 *
 * Phase 4 of #68: the endpoint `frontend/apps/marp-mosaic-review` is already built
 * against, whose fixture implementation is that app's `src/data.js` `queryPages()`
 * and `counts()`. The query itself is `repository/mosaic.repository.js`; this file
 * is the HTTP surface and nothing else.
 *
 * **Both routes are `POST`, and both are declared without the `/api/v2/` prefix.**
 *
 * `POST` rather than `GET` for two facts rather than a preference: the page-set
 * request carries an exclusion set that reaches thousands of observation ids after
 * a session of committing, which does not fit a URL under any common proxy limit;
 * and the scheduler's unit is a **discontiguous set of pages** in one call, so the
 * body carries a `pages` array. #68's *Phase 4* section says `GET` and is older;
 * the counts route follows the page route so that both take one request shape, one
 * serialiser and one validator.
 *
 * The paths are declared as `/api/mosaic/...` because `registerVersionedRoute`
 * derives the V2 path and **throws** when handed one that already starts
 * `/api/v2/`. Registering beside the helper to dodge that throw would get the URL
 * and lose `requirePermission`, which is the real risk rather than the URL.
 *
 * `observations:read` on both. Only `observations:read` and `observations:write`
 * exist for observations, Phase 2 settled that no new permission keys are seeded,
 * and the catalog's own note -- that `reports:read` is separate from
 * `observations:read` because it exposes who did how much work -- is satisfied
 * precisely because the row carries no `processor_name`. **The two are one
 * decision: if `processor_name` is ever put back into the row, this stops being an
 * `observations:read` route.**
 *
 * Refs #105.
 *
 * @fileoverview Mosaic page-set and status-count routes, and their OpenAPI operations.
 * @author Isaac Travers
 * @module routes/mosaic.routes
 */

const mosaicRepository = require('../repository/mosaic.repository');
const videoContextService = require('../service/mosaic-video-context.service');
const videoService = require('../service/mosaic-video.service');
const videoEditService = require('../service/mosaic-video-edit.service');
const annotateService = require('../service/mosaic-video-annotate.service');
const habitatStretchService = require('../service/mosaic-habitat-stretch.service');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

/** Tag these group under. `registerVersionedRoute` rewrites the V1 prefix. */
const TAG = 'V1 · Mosaic';

/** The permission both routes require. See the file comment for why this one. */
const PERMISSION = 'observations:read';

/**
 * Turns a refused request into the `400` it is, and lets everything else through.
 *
 * A filter that cannot be served, a page number that is not one, or a request over
 * the cap is the caller's question being unanswerable rather than the server
 * failing. Anything the repository did not raise deliberately keeps its own status.
 *
 * @param {Error} error - Whatever the repository threw.
 * @returns {Error} The error to throw on.
 */
function asClientError(error) {
    if (error instanceof mosaicRepository.MosaicRequestError) {
        return new ApiError(400, ERROR_CODES.VALIDATION_ERROR, error.message);
    }

    return error;
}

/**
 * Register the two mosaic routes and their OpenAPI operations on `app`.
 *
 * @param {Object} app - Express application instance.
 * @returns {void}
 */
function registerMosaicRoutes(app) {

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/pages',
        summary: 'Fetch a set of mosaic pages for one question',
        description:
            'Answers a filtered, sorted, paged question about observations in **one pass** over the matching set. '
            + 'A discontiguous page set -- the head, the tail and the neighbourhood of the current page -- costs what one page costs, '
            + 'and page 9,780 costs what page 1 costs, because the cost is proportional to the matching set rather than to the offset. '
            + '**The ordering always ends with `observation_id`, appended by the server whatever the client sent**: page membership is '
            + 'query-derived, so a comparator that can return zero for two different rows would put different observations on page one '
            + 'each visit. A page past the end is `rows: []` rather than an error. Over 12 pages or 600 rows is rejected with 400, never '
            + 'truncated -- a caller that quietly gets fewer pages than it asked for believes it holds a set it does not.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['pages'],
                        properties: {
                            filters: { $ref: '#/components/schemas/MosaicQueryFilters' },
                            sort: {
                                type: 'array',
                                description: 'One or two terms, each naming a field from the closed list. A field outside it is rejected rather than quietly replaced by the default. `observation_id` is not a term here -- the server appends it, always.',
                                items: {
                                    type: 'object',
                                    properties: {
                                        field: { type: 'string', enum: ['confidence', 'keyframe_count', 'updatedAt', 'obsID'], example: 'confidence' },
                                        dir: { type: 'string', enum: ['asc', 'desc'], example: 'asc' },
                                    },
                                },
                            },
                            pageSize: { type: 'integer', example: 45, description: 'Rows per page. Follows the reviewer\'s viewport, so it is not a constant.' },
                            pages: {
                                type: 'array',
                                items: { type: 'integer' },
                                example: [1, 2, 3, 47, 48, 9779],
                                description: '1-based page numbers. **May be discontiguous.** De-duplicated and sorted server-side.',
                            },
                            exclude: {
                                type: 'array',
                                items: { type: 'integer' },
                                example: [100123, 100456],
                                description: 'Observation ids the caller already holds pinned to a committed page. Optional.',
                            },
                            includeTotal: { type: 'boolean', default: false, description: 'When true the response carries total and pageCount. Ask once per question, never on a prefetch.' },
                        },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'Every page asked for, in ascending page order.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/MosaicPageSet' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            try {
                res.json(await mosaicRepository.queryPages(req.body || {}));
            } catch (error) {
                throw asClientError(error);
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/counts',
        summary: 'Count how a mosaic question divides across the review states',
        description:
            'Applies the **non-status** filters only and returns all six status counts plus a total, in one pass, with no sort and no row numbering. '
            + 'Deliberately not conditioned on either status dimension, because the rail shows a count beside every status box whether or not that '
            + 'status is currently selected -- so a count here may exceed the number of rows the page query returns. '
            + '**Its `total` is a different number over a different set from the page query\'s `total`** and the two must never be substituted for one another.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: {
                            filters: { $ref: '#/components/schemas/MosaicQueryFilters' },
                        },
                        description: 'The same filters object the page query takes. `reviewStatus` and `trainingDisposition` are ignored here rather than rejected, so one serialiser can feed both routes.',
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The six status counts and the total they divide.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/MosaicStatusCounts' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            try {
                res.json(await mosaicRepository.counts(req.body || {}));
            } catch (error) {
                throw asClientError(error);
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/positioned',
        summary: 'How many of a mosaic question\'s observations the Dive map can place',
        description: 'Every filter applies, the status ones included. Counts the observations on a transect with times and a track, and those transects: '
            + 'what decides whether the Mosaic offers to show the question on the Dive map.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: { filters: { $ref: '#/components/schemas/MosaicQueryFilters' } },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The observations the map can place, and the transects they are on.',
                content: { 'application/json': { schema: { type: 'object', properties: { observations: { type: 'integer' }, transects: { type: 'integer' } } } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            try {
                res.json(await mosaicRepository.positioned(req.body || {}));
            } catch (error) {
                throw asClientError(error);
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/frames',
        summary: 'How much video a mosaic question covers',
        description:
            'Answers how many frames a dataset built from this question would contain. `keyframes` is what somebody or something '
            + 'drew a box on; **`frames` adds the frames interpolated between them**, because those are trained on as well, and it '
            + 'is the number a training run is sized against. The span of one observation is its last keyframe minus its first, plus '
            + 'one -- the same figure as summing the gap between each keyframe and the next, since the gaps tile the span. '
            + '**Counted per observation rather than per picture**: two animals tracked through the same stretch of video contribute '
            + 'those frames twice, which is what "how many training examples" means and is not what "how many image files" means. '
            + 'A route of its own rather than fields on the counts route beside it, for the same reason the facets route is one: '
            + 'that response is a fixed six-and-a-total over a set the status filters deliberately do not touch, and **the status '
            + 'filters do apply here** -- a dataset is built from promoted work specifically, so a frame count ignoring that would '
            + 'answer a question nobody asked.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: {
                            filters: { $ref: '#/components/schemas/MosaicQueryFilters' },
                        },
                        description: 'The same filters object the page query takes, status dimensions included.',
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The observation, keyframe and frame counts.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/MosaicFrameCounts' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            try {
                res.json(await mosaicRepository.frames(req.body || {}));
            } catch (error) {
                throw asClientError(error);
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/facets',
        summary: 'Which values each rail dimension can still offer for one question',
        description:
            'Answers, per set dimension, the values that are **still reachable under the filters already chosen** -- because offering a '
            + 'dive that returns nothing is worse than not offering it. **The dimension being enumerated is excluded from its own '
            + 'predicate**: a dive list narrowed by the dives already selected would only ever offer what is already selected. Every '
            + 'other filter applies, the two status dimensions included, so the rail never offers a combination that returns nothing. '
            + '`value` is what the filter takes and `label` is what a reviewer reads, and for species, model and session those are '
            + 'different columns -- a species name lives on `species`, a model name on `ml_models`, and a session has no name, so its id '
            + 'is the honest label. `count` rides along free from the aggregate that groups the values, and the client needs it to pick a '
            + 'default species. `list` is populated for species only: a common name identifies a species only within its list, so a '
            + 'question spanning two lists can offer two organisms under one label and the client has to be able to say which. '
            + '**A route of its own rather than a flag on the page response** -- that response carries an exact-key tripwire over its row '
            + 'shape, and one contract answering two shapes is what disables a tripwire; and the page-set request is issued up to three '
            + 'times per navigation by the prefetcher, where this is asked once per question, exactly as the counts route beside it is.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: {
                            filters: { $ref: '#/components/schemas/MosaicQueryFilters' },
                            dimensions: {
                                type: 'array',
                                items: {
                                    type: 'string',
                                    enum: Object.keys(mosaicRepository.FACET_DIMENSIONS),
                                },
                                example: ['dive', 'line', 'species'],
                                description:
                                    'Which dimensions to answer for. Absent means all of them. A name outside the list is a 400 rather '
                                    + 'than a silently missing key, because a client that mistypes one would otherwise render an empty '
                                    + 'control and read it as "nothing is reachable".',
                            },
                        },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'One entry per requested dimension.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/MosaicFacets' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            try {
                res.json(await mosaicRepository.facets(req.body || {}));
            } catch (error) {
                throw asClientError(error);
            }
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/observations/video-context',
        summary: 'The video, moment and keyframes of a page of observations, for the source-video inspector',
        description:
            'Groups the named observations by the video they came from and answers, per video, the Jellyfin item to play and its '
            + 'nominal frame rate, and per observation its moment and its keyframe boxes **in seconds** (#181). Times are decided '
            + 'here because a frame number means different things by who wrote it: the annotation GUI counts at an assumed 25, a GPU '
            + 'row at the video\'s nominal rate. The video is resolved from `video_source` exactly as the thumbnail pass resolves it, '
            + 'and a weak match is returned with `jellyfin_item_id` null and a reason rather than guessed at. `jellyfin_server` is '
            + 'the path of the Jellyfin proxy MARP serves, where a reviewer signs in with their own Jellyfin account; MARP adds no '
            + 'credential of its own.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['observation_ids'],
                        properties: {
                            observation_ids: {
                                type: 'array',
                                items: { type: 'integer' },
                                maxItems: videoContextService.MAX_OBSERVATIONS,
                                example: [115874, 115875],
                            },
                        },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The observations, grouped by video.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                jellyfin_server: { type: 'string', nullable: true },
                                videos: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            video_source: { type: 'string', nullable: true },
                                            jellyfin_item_id: { type: 'string', nullable: true },
                                            unresolved_reason: { type: 'string', nullable: true },
                                            frame_rate: { type: 'number', nullable: true },
                                            observations: {
                                                type: 'array',
                                                items: {
                                                    type: 'object',
                                                    properties: {
                                                        observation_id: { type: 'integer' },
                                                        comname: { type: 'string', nullable: true },
                                                        moment_s: { type: 'number', nullable: true },
                                                        keyframes: {
                                                            type: 'array',
                                                            items: {
                                                                type: 'object',
                                                                properties: {
                                                                    t: { type: 'number', description: 'Seconds into the video.' },
                                                                    subset: { type: 'string', nullable: true },
                                                                    type: { type: 'string', nullable: true },
                                                                    x: { type: 'number' },
                                                                    y: { type: 'number' },
                                                                    width: { type: 'number' },
                                                                    height: { type: 'number' },
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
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
            res.json(await videoContextService.videoContext(req.body || {}));
        }),
    });

    const BOX = {
        x: { type: 'number', description: 'Box centre, 0..1 of the picture width.' },
        y: { type: 'number', description: 'Box centre, 0..1 of the picture height.' },
        width: { type: 'number', description: '0..1 of the picture width.' },
        height: { type: 'number', description: '0..1 of the picture height.' },
    };

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/video/observations',
        summary: 'Every observation in an observation\'s video that the Mosaic\'s query matches, for the video page',
        description:
            'The video the named observation is in, and every observation in that video that `filters` -- the Mosaic\'s own '
            + 'filters body, the one `/mosaic/observations/pages` takes -- matches, across all pages (#181). The named one is '
            + 'drawn only when the query matches it, like any other (2026-10-14). Each carries the span its keyframes cover **in seconds**, which tells the page which are on screen '
            + 'when; the keyframes themselves come from `/mosaic/video/keyframes`, a window at a time. Times follow the rule '
            + '`/mosaic/observations/video-context` states: an annotation-GUI row counts at 25, a GPU row at the video\'s nominal '
            + 'rate. Observations with no keyframes are never in the Mosaic, and are not here -- except a habitat stretch, which has a '
            + 'start and an end keyframe worked out from its times with the habitat crop as the box (#287). `/mosaic/video/keyframes` '
            + 'sends those two with `keyframe_id` null and `derived: true`: nothing is stored, so there is nothing to edit.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: {
                            observation_id: { type: 'integer', example: 33236, description: 'The observation opened. Or, instead, `video_source` and `moment_s`.' },
                            video_source: { type: 'string', example: '20190814_214324_Fwd.mp4', description: 'A recording, opened at `moment_s` rather than at an observation: the Dive map opens the video at a second (#393).' },
                            moment_s: { type: 'number', example: 277, description: 'Seconds into `video_source`.' },
                            session_ids: { type: 'array', items: { type: 'integer' }, description: 'With `video_source`: sessions to list as well, though they have nothing in this video yet. The start screen hands over the sessions a biologist is working in (#418).' },
                            filters: { type: 'object', description: 'The Mosaic\'s filters body.' },
                        },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The video and its matching observations.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                jellyfin_server: { type: 'string', nullable: true },
                                video: {
                                    type: 'object',
                                    properties: {
                                        video_source: { type: 'string', nullable: true },
                                        jellyfin_item_id: { type: 'string', nullable: true },
                                        unresolved_reason: { type: 'string', nullable: true },
                                        frame_rate: { type: 'number', nullable: true },
                                    },
                                },
                                opened: {
                                    type: 'object',
                                    properties: {
                                        observation_id: { type: 'integer' },
                                        moment_s: { type: 'number', nullable: true },
                                    },
                                },
                                observations: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            observation_id: { type: 'integer' },
                                            species_id: { type: 'integer', nullable: true },
                                            comname: { type: 'string', nullable: true },
                                            obs_id: { type: 'integer', nullable: true, description: 'The observation\'s number within its session, as the annotation GUI labels it.' },
                                            version: { type: 'integer', description: 'The row version a delete must name.' },
                                            review_decision: { type: 'string', nullable: true, enum: ['reviewed', 'flagged', null], description: 'The current scientific review decision; null when nobody has decided (#337).' },
                                            flag_reason: { type: 'string', nullable: true, description: 'Why it was flagged, when it was.' },
                                            count: { type: 'integer', nullable: true },
                                            session_id: { type: 'integer', nullable: true },
                                            open_ended: { type: 'boolean', description: 'The track has no end keyframe yet, so its last box is drawn forward until one is set.' },
                                            start_s: { type: 'number' },
                                            end_s: { type: 'number' },
                                        },
                                    },
                                },
                                truncated: { type: 'boolean', description: `More than ${videoService.MAX_VIDEO_OBSERVATIONS} matched.` },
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
            res.json(await videoService.videoObservations(req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: PERMISSION,
        path: '/api/mosaic/video/keyframes',
        summary: 'The keyframes of some observations in one video, within a time window',
        description:
            'Keyframes of the named observations -- all in one video -- between `from_s` and `to_s`, plus each track\'s nearest '
            + 'keyframe either side of the window, so a box crossing its edge interpolates across it (#181). The video page asks '
            + `for a window around the playhead as it moves, at most ${videoService.MAX_WINDOW_SECONDS} s and `
            + `${videoService.MAX_WINDOW_OBSERVATIONS} observations at a time. Times are in seconds, by the rule `
            + '`/mosaic/observations/video-context` states; values are rounded to four decimals.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['observation_ids', 'from_s', 'to_s'],
                        properties: {
                            observation_ids: {
                                type: 'array',
                                items: { type: 'integer' },
                                maxItems: videoService.MAX_WINDOW_OBSERVATIONS,
                            },
                            from_s: { type: 'number', example: 280 },
                            to_s: { type: 'number', example: 300 },
                        },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'The keyframes, ascending by observation, subset and time.',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            properties: {
                                frame_rate: { type: 'number', nullable: true },
                                keyframes: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            keyframe_id: { type: 'integer' },
                                            observation_id: { type: 'integer' },
                                            subset: { type: 'string', nullable: true },
                                            type: { type: 'string', nullable: true, description: 'start, middle or end.' },
                                            t: { type: 'number', description: 'Seconds into the video.' },
                                            ...BOX,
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
            res.json(await videoService.videoKeyframes(req.body || {}));
        }),
    });

    // Box edits from the video page (#181): the annotation GUI's controls. `keyframes:write`,
    // the permission the GUI's own token holds; an administrator grants it to reviewers.
    const EDIT_PERMISSION = 'keyframes:write';
    const EDITED = {
        200: {
            description: 'The keyframes the edit changed, in seconds, and any it deleted.',
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        properties: {
                            observation_id: { type: 'integer' },
                            changed: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        keyframe_id: { type: 'integer' },
                                        observation_id: { type: 'integer' },
                                        subset: { type: 'string', nullable: true },
                                        type: { type: 'string', nullable: true },
                                        t: { type: 'number' },
                                        ...BOX,
                                    },
                                },
                            },
                            deleted: { type: 'array', items: { type: 'integer' } },
                        },
                    },
                },
            },
        },
        400: { $ref: '#/components/responses/BadRequestError' },
        404: { $ref: '#/components/responses/NotFoundError' },
        500: { $ref: '#/components/responses/InternalServerError' },
    };
    const keyframeIdOf = (req) => Number.parseInt(req.params.keyframe_id, 10);
    const keyframeParameter = [{ name: 'keyframe_id', in: 'path', required: true, schema: { type: 'integer' } }];

    registerVersionedRoute(app, {
        method: 'post',
        permission: EDIT_PERMISSION,
        path: '/api/mosaic/video/keyframe',
        summary: 'Add a keyframe to an observation\'s track at a time in seconds',
        description:
            'The annotation GUI\'s drag of an in-between box, its pin, or its "Add To Obs": a keyframe at `t` seconds on the '
            + 'observation\'s track (`subset`, default `1`) (#181). Between the start and the end it is a `middle`. Before the start it '
            + 'is the new `start`, and after an `end` the new `end`, the one it replaces becoming a `middle`; after the last keyframe '
            + 'of a track with no end it is a `middle`. On a keyframe already, that one is moved instead. '
            + '`t` becomes a frame number by the rule the reads use: 25 for an annotation-GUI row, the video\'s nominal rate for a GPU '
            + 'row. The observation\'s thumbnail is extracted again.',
        tags: [TAG],
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['observation_id', 't', 'x', 'y', 'width', 'height'],
                        properties: {
                            observation_id: { type: 'integer' },
                            subset: { type: 'string', example: '1' },
                            t: { type: 'number', description: 'Seconds into the video.' },
                            ...BOX,
                        },
                    },
                },
            },
        },
        responses: EDITED,
        handler: asyncHandler(async (req, res) => {
            res.json(await videoEditService.addKeyframe(req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: EDIT_PERMISSION,
        path: '/api/mosaic/video/keyframe/:keyframe_id',
        summary: 'Move or resize a keyframe\'s box',
        description:
            'The annotation GUI\'s drag or corner resize, saved on release (#181). The box changes; the keyframe\'s frame and type do '
            + 'not. The last save wins. The observation\'s thumbnail is extracted again.',
        tags: [TAG],
        parameters: keyframeParameter,
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: { type: 'object', required: ['x', 'y', 'width', 'height'], properties: { ...BOX } },
                },
            },
        },
        responses: EDITED,
        handler: asyncHandler(async (req, res) => {
            res.json(await videoEditService.moveBox(keyframeIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: EDIT_PERMISSION,
        path: '/api/mosaic/video/keyframe/:keyframe_id/end',
        summary: 'Make a keyframe its track\'s end',
        description:
            'The annotation GUI\'s "Set As End Keyframe" (#181). The keyframe that was the end becomes a middle, so a track keeps '
            + 'one end. The start keyframe is refused with 400: the observation would have no start. The observation\'s thumbnail '
            + 'is extracted again.',
        tags: [TAG],
        parameters: keyframeParameter,
        responses: EDITED,
        handler: asyncHandler(async (req, res) => {
            res.json(await videoEditService.setEnd(keyframeIdOf(req)));
        }),
    });

    registerVersionedRoute(app, {
        method: 'delete',
        permission: EDIT_PERMISSION,
        path: '/api/mosaic/video/keyframe/:keyframe_id',
        summary: 'Delete a keyframe, keeping its track\'s start and end',
        description:
            'The annotation GUI\'s "Delete Keyframe" (#181). Deleting the start promotes the earliest remaining keyframe to start, as '
            + 'the GUI does; deleting the end promotes the latest remaining to end, so an observation keeps one of each. A track\'s '
            + 'only keyframe is refused with 400: that is deleting the observation. The observation\'s thumbnail is extracted again.',
        tags: [TAG],
        parameters: keyframeParameter,
        responses: EDITED,
        handler: asyncHandler(async (req, res) => {
            res.json(await videoEditService.deleteKeyframe(keyframeIdOf(req)));
        }),
    });

    // Annotating from the video page (#181): add, count, merge, and the Mosaic picture. A rename
    // is the Mosaic's species correction, which renames fully.
    const ANNOTATE_PERMISSION = 'observations:write';
    const observationIdOf = (req) => Number.parseInt(req.params.observation_id, 10);
    const observationParameter = [{ name: 'observation_id', in: 'path', required: true, schema: { type: 'integer' } }];
    const json = (properties, required) => ({
        required: true,
        content: { 'application/json': { schema: { type: 'object', required, properties } } },
    });
    const KEYFRAME_IN_SECONDS = {
        type: 'object',
        properties: {
            keyframe_id: { type: 'integer' }, observation_id: { type: 'integer' }, subset: { type: 'string' },
            type: { type: 'string' }, t: { type: 'number' }, ...BOX,
        },
    };
    const answered = (description, properties) => ({
        200: { description, content: { 'application/json': { schema: { type: 'object', properties } } } },
        400: { $ref: '#/components/responses/BadRequestError' },
        404: { $ref: '#/components/responses/NotFoundError' },
        500: { $ref: '#/components/responses/InternalServerError' },
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation',
        summary: 'Add an observation from a box drawn on the video page',
        description:
            'A box drawn on the picture and a species picked make an observation (#181 R1), in one transaction: the row, with '
            + 'project, species, both names, timecodes, `obsID` and `PobsID` and the reviewer filled, and one `start` keyframe at `t`. '
            + 'The end is set later, as in the annotation GUI. `observation_id` is the observation the page was opened on, which names '
            + 'the video; `session_id` must be one with observations in that video. Frames count at 25, as every row without a GPU job.',
        tags: [TAG],
        requestBody: json({
            observation_id: { type: 'integer', description: 'The observation the page was opened on. Or, instead, `video_source`.' },
            video_source: { type: 'string', description: 'The recording, when the page was opened at a moment rather than on an observation (#393).' },
            link_observation_id: { type: 'integer', description: 'An observation already in the database with no box: the box becomes its track\'s start instead of a new observation being made (#393). It keeps its id, species, count and times; `session_id` and `species_id` are then not needed. Refused when it has a box already, was found by a model, or is in another video.' },
            session_id: { type: 'integer' },
            species_id: { type: 'integer' },
            t: { type: 'number', description: 'Seconds into the video.' },
            ...BOX,
        }, ['t', 'x', 'y', 'width', 'height']),
        responses: answered('The new observation, as the video page reads one, and its keyframe.', {
            observation: { type: 'object' },
            keyframes: { type: 'array', items: KEYFRAME_IN_SECONDS },
        }),
        handler: asyncHandler(async (req, res) => {
            const userId = req.principal && req.principal.type === 'user' ? req.principal.id : null;
            res.json(await annotateService.createObservation(req.body || {}, userId));
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/count',
        summary: 'Change an observation\'s count',
        description:
            'The number of individuals the observation records, for when the model detected fewer than there were (#181 R5). The '
            + 'boxes do not change. A whole number of at least 1.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({ count: { type: 'integer', minimum: 1 } }, ['count']),
        responses: answered('The observation\'s count and version.', {
            observation_id: { type: 'integer' }, count: { type: 'integer' }, version: { type: 'integer' },
        }),
        handler: asyncHandler(async (req, res) => {
            res.json(await annotateService.setCount(observationIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/etc',
        summary: 'Set when an observation ends',
        description:
            'The old program\'s ETC key (#418): `etc` becomes the clock time at `t` seconds into the observation\'s video, worked out '
            + 'as a new observation\'s `tc` is, on the video\'s clock where it has one.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({ t: { type: 'number', minimum: 0 } }, ['t']),
        responses: answered('The observation\'s start and end times.', {
            observation_id: { type: 'integer' }, tc: { type: 'string' }, etc: { type: 'string' },
        }),
        handler: asyncHandler(async (req, res) => {
            res.json(await annotateService.setEnd(observationIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/merge',
        summary: 'Merge another observation into this one',
        description:
            'Moves `from_observation_id`\'s keyframes onto this observation\'s track and deletes it (#181 R4). This observation keeps '
            + 'its id, species and count; where both have a keyframe on one frame, this one\'s box is kept; the track ends with one '
            + '`start` and, when either had one, one `end`; every keyframe takes this observation\'s name. Both must be in the same '
            + 'video. **The other observation is deleted**, with its reviews and picture.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({ from_observation_id: { type: 'integer' } }, ['from_observation_id']),
        responses: answered('The surviving observation\'s keyframes, and the id that was deleted.', {
            observation_id: { type: 'integer' },
            deleted_observation_id: { type: 'integer' },
            keyframes: { type: 'array', items: KEYFRAME_IN_SECONDS },
        }),
        handler: asyncHandler(async (req, res) => {
            res.json(await annotateService.merge(observationIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/times',
        summary: 'Change when a habitat stretch starts and ends',
        description:
            'Dragging an end of a stretch on the video page\'s habitat timeline (#287 R5). Every column that states its start or '
            + 'end moves together -- `mediaPosition`, `actualPosition`, `tc`, `frame`, `observed_at`, `etc`, and a model\'s start '
            + 'and end keyframes -- and its review is kept. A neighbour of the same substrate in the same session that the new '
            + 'span reaches is **merged into it and deleted**, with its reviews and picture; one it already overlapped is left '
            + 'alone. `version` is the one the page read: a stretch that changed since is refused with 409. Only a habitat '
            + 'stretch with an end.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({
            start_s: { type: 'number', description: 'Seconds into the video.' },
            end_s: { type: 'number', description: 'Seconds into the video, after start_s.' },
            version: { type: 'integer' },
        }, ['start_s', 'end_s', 'version']),
        responses: {
            ...answered('Where the stretch now is, and the neighbours merged into it.', {
                observation_id: { type: 'integer' }, start_s: { type: 'number' }, end_s: { type: 'number' },
                version: { type: 'integer' }, merged: { type: 'array', items: { type: 'integer' } },
            }),
            409: { $ref: '#/components/responses/ConflictError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await habitatStretchService.setStretchTimes(observationIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: ANNOTATE_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/cut',
        summary: 'Cut a habitat stretch with another',
        description:
            'The stretch no longer covers the time `by_observation_id` does (#360): an analyst annotates off bottom inside a '
            + 'stretch the model called Rock, and cuts the Rock with it. A cutter at one end trims it. **One in its middle splits '
            + 'it in two**: it keeps the part before, and a new stretch of the same substrate -- every other column copied, a new '
            + 'obs ID -- takes the part after. Both keep its review. Every column stating a time moves together, and a model\'s '
            + 'keyframes with them. Refused with 400 when they do not overlap or the cutter covers it all; with 409 when it changed '
            + 'since `version` was read. Habitat stretches in one video, both with an end.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({
            by_observation_id: { type: 'integer', description: 'The stretch it is cut with.' },
            version: { type: 'integer' },
        }, ['by_observation_id', 'version']),
        responses: {
            ...answered('Where the stretch now is, and the new stretch a split made.', {
                observation_id: { type: 'integer' }, start_s: { type: 'number' }, end_s: { type: 'number' },
                version: { type: 'integer' }, split_observation_id: { type: 'integer', nullable: true },
            }),
            409: { $ref: '#/components/responses/ConflictError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await habitatStretchService.cutStretch(observationIdOf(req), req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: EDIT_PERMISSION,
        path: '/api/mosaic/video/observation/:observation_id/picture',
        summary: 'Cut the observation\'s Mosaic picture from one frame\'s box',
        description:
            'Cuts the Mosaic thumbnail now, from the frame at `t` and the box on it (#181 R6). On a frame between keyframes the box '
            + 'is pinned as a keyframe first. Nothing records the choice: a later box edit, which re-cuts the picture automatically, '
            + 'replaces it.',
        tags: [TAG],
        parameters: observationParameter,
        requestBody: json({ t: { type: 'number' }, subset: { type: 'string' }, ...BOX }, ['t', 'x', 'y', 'width', 'height']),
        responses: answered('The keyframes the pin changed, and the picture cut.', {
            observation_id: { type: 'integer' },
            changed: { type: 'array', items: KEYFRAME_IN_SECONDS },
            deleted: { type: 'array', items: { type: 'integer' } },
            picture: { type: 'object' },
        }),
        handler: asyncHandler(async (req, res) => {
            res.json(await annotateService.usePicture(observationIdOf(req), req.body || {}));
        }),
    });
}

module.exports = registerMosaicRoutes;
