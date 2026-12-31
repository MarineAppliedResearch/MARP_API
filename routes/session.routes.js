/**
 * Session routes, registered code-first through the OpenAPI route registry.
 *
 * Sessions are the parent record for observations: each session groups the
 * observations recorded during a single dive/line, along with its owning
 * project and user. This file covers all 7 session-related routes.
 *
 * @fileoverview Session resource routes and their OpenAPI documentation.
 * @author Isaac Travers
 * @module routes/session.routes
 */

const sessionController = require('../controller/session.controller');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');
const { registerVersionedRoute } = require('./lib/register-versioned-route');
const sessionLines = require('../service/session-lines.service');
const screenshots = require('../service/observation-screenshots.service');
const express = require('express');

/**
 * Register every `/api/session(s)` route and its OpenAPI operation on `app`.
 *
 * @param {Object} app - Express application instance.
 * @returns {void}
 */
function registerSessionRoutes(app) {
    registerVersionedRoute(app, {
        method: 'get',
        permission: 'sessions:read',
        path: '/api/sessions',
        summary: 'Fetch all sessions',
        description: 'Returns every session record, each including its associated user.',
        tags: ['V1 · Sessions'],
        responses: {
            200: {
                description: 'Session list returned successfully.',
                content: {
                    'application/json': {
                        schema: { type: 'array', items: { $ref: '#/components/schemas/Session' } },
                    },
                },
            },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.getSessions();
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'sessions:read',
        path: '/api/session/:id',
        summary: 'Fetch a session by id',
        description:
            "Returns a single session record by session_id, or null if not found. Database failures reject the returned promise, so the route's .catch() responds with HTTP 500 in that case.",
        tags: ['V1 · Sessions'],
        parameters: [
            {
                in: 'path',
                name: 'id',
                required: true,
                schema: { type: 'integer' },
                description: 'session_id of the session to fetch.',
            },
        ],
        responses: {
            200: {
                description: 'The matching session record.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Session' } } },
            },
            404: { $ref: '#/components/responses/NotFoundError' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.getSessionById(req.params.id);

            if (!data) {
                throw new ApiError(
                    404,
                    ERROR_CODES.RESOURCE_NOT_FOUND,
                    `Session ${req.params.id} was not found.`
                );
            }

            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'sessions:read',
        path: '/api/sessions/user/:userID/project/:projectID',
        summary: 'Fetch sessions for a user within a project',
        description: 'Returns sessions matching the given user and project, each including its associated user and project, and the models that wrote its observations.',
        tags: ['V1 · Sessions'],
        parameters: [
            {
                in: 'path',
                name: 'userID',
                required: true,
                schema: { type: 'integer' },
                description: 'Identifier of the user whose sessions should be fetched.',
            },
            {
                in: 'path',
                name: 'projectID',
                required: true,
                schema: { type: 'integer' },
                description: 'Identifier of the project to scope the sessions to.',
            },
        ],
        responses: {
            200: {
                description: 'Matching session records returned successfully.',
                content: {
                    'application/json': {
                        schema: { type: 'array', items: { $ref: '#/components/schemas/SessionWithModels' } },
                    },
                },
            },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.getSessionsByUserIdAndProjectId(req.params.userID, req.params.projectID);
            res.json(data);
        }),
    });

    /*
     * The Session Viewer's table (#418): lines a page at a time under the column filters, and a
     * column's values for its header filter, so the page shows its first lines at once.
     */
    registerVersionedRoute(app, {
        method: 'post',
        permission: 'sessions:read',
        path: '/api/sessions/lines',
        summary: 'Pages of lines with their sessions, under column filters',
        description: 'Every session in every project, grouped into lines (a project, dive and line), sorted by project then dive then line, and returned a page at a time. Type, processor and day last worked narrow the sessions on a line; project, dive, line and site narrow the lines. Ask for the visible page with includeTotal, and read pages ahead without it.',
        tags: ['V1 · Sessions'],
        requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: {
            filters: { type: 'object', description: 'Per column (projects, dives, lines, sites, types, people, dates): absent or null for every value, a list of values for some, an empty list for none. A project is filtered by its id.', additionalProperties: { type: 'array', nullable: true, items: { type: 'string' } } },
            pages: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 8, description: '1-based page numbers. Default [1].' },
            pageSize: { type: 'integer', minimum: 1, maximum: 200, description: 'Lines a page. Default 50.' },
            includeTotal: { type: 'boolean', description: 'Also count the lines and sessions matching, and every session.' },
            line: { type: 'object', description: 'One line only: its project, dive and line.', properties: { projectId: { type: 'integer' }, dive: { type: 'string' }, line: { type: 'string' } } },
        } } } } },
        responses: {
            200: { description: 'The pages asked for, keyed by page number, and the totals when asked.', content: { 'application/json': { schema: { type: 'object' } } } },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            res.json(await sessionLines.linePages(req.body || {}));
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'sessions:read',
        path: '/api/sessions/lines/options',
        summary: "A column's values for its header filter",
        description: "The values one column of the Session Viewer's table holds under every other column's filter, each with how many sessions have it.",
        tags: ['V1 · Sessions'],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['column'], properties: {
            column: { type: 'string', enum: sessionLines.COLUMNS },
            filters: { type: 'object', description: 'Per column (projects, dives, lines, sites, types, people, dates): absent or null for every value, a list of values for some, an empty list for none. A project is filtered by its id.', additionalProperties: { type: 'array', nullable: true, items: { type: 'string' } } },
            line: { type: 'object', description: 'One line only: its project, dive and line.', properties: { projectId: { type: 'integer' }, dive: { type: 'string' }, line: { type: 'string' } } },
        } } } } },
        responses: {
            200: { description: 'Each value, its label and its count of sessions.', content: { 'application/json': { schema: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' }, label: { type: 'string' }, count: { type: 'integer' } } } } } } },
            400: { $ref: '#/components/responses/BadRequest' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const { column, filters, line } = req.body || {};
            if (!sessionLines.COLUMNS.includes(column)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `column must be one of ${sessionLines.COLUMNS.join(', ')}`);
            res.json(await sessionLines.columnValues({ column, filters, line }));
        }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'sessions:read',
        path: '/api/sessions/project/:projectID',
        summary: 'Fetch every session in a project, with browser detail',
        description:
            'Returns every session in the project, ordered by dive, then line, then type, so a client can group them under their dive without sorting first. Each session carries its processor, how many observations were recorded against it, the videos those observations name, and the models that wrote them. Unlike GET /api/sessions/user/{userID}/project/{projectID} this does not require a processor to be chosen first, which is what lets a reviewer browse a dive whoever worked on it.',
        tags: ['V1 · Sessions'],
        parameters: [
            {
                in: 'path',
                name: 'projectID',
                required: true,
                schema: { type: 'integer' },
                description: 'Identifier of the project whose sessions should be listed.',
            },
        ],
        responses: {
            200: {
                description: 'Session records returned successfully. An empty array when the project has no sessions.',
                content: {
                    'application/json': {
                        schema: { type: 'array', items: { $ref: '#/components/schemas/SessionWithDetail' } },
                    },
                },
            },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.getSessionsWithDetailByProjectID(req.params.projectID);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'sessions:write',
        path: '/api/session',
        summary: 'Create a new session',
        description: 'Creates a new session record.',
        tags: ['V1 · Sessions'],
        requestBody: {
            required: true,
            content: {
                'application/json': { schema: { $ref: '#/components/schemas/SessionCreateRequest' } },
            },
        },
        responses: {
            200: {
                description: 'The created Session record.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Session' } } },
            },
        },
        handler: asyncHandler(async (req, res) => {
            console.log(req.body);
            const data = await sessionController.createSession(req.body.session);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'post',
        permission: 'sessions:write',
        path: '/api/session/createNewSession/:processorName/:projectName/:line/:dive/:lineID/:type',
        summary: 'Create a session, creating its project and processor user if needed',
        description:
            'Convenience endpoint that looks up or creates the named processor (user) and project, then creates a new session linking them with the given line, dive, and type. All identifying values are passed as path segments rather than a request body.',
        tags: ['V1 · Sessions'],
        parameters: [
            {
                in: 'path',
                name: 'processorName',
                required: true,
                schema: { type: 'string' },
                description: "Name of the user to look up or create as the session's processor.",
            },
            {
                in: 'path',
                name: 'projectName',
                required: true,
                schema: { type: 'string' },
                description: 'Name of the project to look up or create.',
            },
            {
                in: 'path',
                name: 'line',
                required: true,
                schema: { type: 'string' },
                description: 'Line value for the new session.',
            },
            {
                in: 'path',
                name: 'dive',
                required: true,
                schema: { type: 'string' },
                description: 'Dive value for the new session.',
            },
            {
                in: 'path',
                name: 'lineID',
                required: true,
                schema: { type: 'string' },
                description: 'Line identifier for the new session.',
            },
            {
                in: 'path',
                name: 'type',
                required: true,
                schema: { type: 'string' },
                description: 'Session type value.',
            },
        ],
        responses: {
            200: {
                description: 'The created Session record.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Session' } } },
            },
        },
        handler: asyncHandler(async (req, res) => {
            console.log(req.body);
            // Look-up-or-create for both the processor (user) and project
            // happens inside this one controller call before the session
            // itself is created -- see session.controller.js for the chain.
            const data = await sessionController.createSessionAndProjectandProcessor(
                req.params.processorName,
                req.params.projectName,
                req.params.line,
                req.params.dive,
                req.params.lineID,
                req.params.type
            );
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'sessions:write',
        path: '/api/session',
        summary: 'Update an existing session',
        description: 'Updates an existing session record by its session_id field.',
        tags: ['V1 · Sessions'],
        requestBody: {
            required: true,
            content: {
                'application/json': { schema: { $ref: '#/components/schemas/SessionUpdateRequest' } },
            },
        },
        responses: {
            200: { description: 'The Sequelize update result.' },
            500: { $ref: '#/components/responses/InternalServerError' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.updateSession(req.body.session);
            res.json(data);
        }),
    });

    registerVersionedRoute(app, {
        method: 'delete',
        permission: 'sessions:write',
        path: '/api/session/:id',
        summary: 'Delete a session',
        description: 'Deletes a session record by id.',
        tags: ['V1 · Sessions'],
        parameters: [
            {
                in: 'path',
                name: 'id',
                required: true,
                schema: { type: 'integer' },
                description: 'ID of the session to delete.',
            },
        ],
        responses: {
            200: { description: 'The number of rows destroyed, as returned by Sequelize.' },
        },
        handler: asyncHandler(async (req, res) => {
            const data = await sessionController.deleteSession(req.params.id);
            res.json(data);
        }),
    });

    /* ------------------------------------------------ screenshots of 60 second records (#418) */

    const idParameter = { in: 'path', name: 'id', required: true, schema: { type: 'integer' }, description: 'observation_id of the record.' };

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'observations:write',
        path: '/api/observations/:id/screenshot',
        summary: "Keep a record's screenshot of the video",
        description: 'The video as it was when a 60 second substrate record was made, sent by the video window as a JPEG in the request body: '
            + 'the picture alone, at the video\'s own size. Kept in MARP\'s stored files (the file server, where there is one), one per record; '
            + 'a second one replaces the first. `?at=` is where in the video it was taken, in seconds. Nothing is queued for the picture worker.',
        tags: ['V1 · Sessions'],
        parameters: [idParameter, { in: 'query', name: 'at', required: false, schema: { type: 'number' }, description: 'Seconds into the video.' }],
        requestBody: { required: true, content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } },
        responses: {
            200: { description: 'The screenshot kept: `{ id, observation_id, width, height, byte_size, video_position_s, created_at }`.' },
            400: { $ref: '#/components/responses/BadRequestError' },
            404: { $ref: '#/components/responses/NotFoundError' },
        },
        handler: [
            express.raw({ type: 'image/jpeg', limit: '25mb' }),
            asyncHandler(async (req, res) => {
                res.json(await screenshots.save(Number(req.params.id), req.body, { videoPositionS: req.query.at == null ? null : Number(req.query.at), userId: req.user ? req.user.user_id : null }));
            }),
        ],
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'observations:read',
        path: '/api/observations/:id/screenshot',
        summary: "A record's screenshot of the video",
        description: 'The JPEG kept with a 60 second substrate record. 404 when it has none.',
        tags: ['V1 · Sessions'],
        parameters: [idParameter],
        responses: {
            200: { description: 'The screenshot.', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } },
            304: { description: 'Not modified.' },
            404: { $ref: '#/components/responses/NotFoundError' },
        },
        handler: asyncHandler(async (req, res) => { await screenshots.send(req, res, Number(req.params.id)); }),
    });

    registerVersionedRoute(app, {
        method: 'get',
        permission: 'sessions:read',
        path: '/api/screenshots',
        summary: 'The screenshots of a project, dive, line or session',
        description: 'Every 60 second record\'s screenshot matching the filters, in order along each line. At least one filter is needed.',
        tags: ['V1 · Sessions'],
        parameters: [
            { in: 'query', name: 'project', schema: { type: 'integer' }, description: 'project_id' },
            { in: 'query', name: 'dive', schema: { type: 'string' }, description: 'The dive, as sessions name it.' },
            { in: 'query', name: 'line', schema: { type: 'string' }, description: 'The line, as sessions name it.' },
            { in: 'query', name: 'session', schema: { type: 'integer' }, description: 'session_id' },
        ],
        responses: {
            200: { description: 'The screenshots, with their record, session, project, dive and line.' },
            400: { $ref: '#/components/responses/BadRequestError' },
        },
        handler: asyncHandler(async (req, res) => {
            const q = req.query;
            res.json(await screenshots.list({ projectId: q.project ?? null, dive: q.dive ?? null, line: q.line ?? null, sessionId: q.session ?? null }));
        }),
    });
}

module.exports = registerSessionRoutes;
