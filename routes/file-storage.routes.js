/**
 * The admin page's File storage section: the MARP File Server's state, and how browsers get
 * files from it (MARP#40).
 *
 * @fileoverview File server settings and state.
 * @module routes/file-storage
 */

'use strict';

const { registerVersionedRoute } = require('./lib/register-versioned-route');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const fileServer = require('../service/file-server.service');

const TAGS = ['File storage'];

module.exports = function registerFileStorageRoutes(app) {
    registerVersionedRoute(app, {
        method: 'get',
        permission: 'admin',
        path: '/api/admin/file-server',
        summary: 'The file server: whether it is set up and answering, and its disk',
        description: 'Answers even when the file server does not, with `answering` false and why. The key MARP and the file server share is never included.',
        tags: TAGS,
        responses: { 200: { description: '`setUp`, `answering`, `address`, `publicUrl`, and when it answers `version`, `startedAt`, `storage` and `disk`.' } },
        handler: asyncHandler(async (req, res) => {
            res.json(await fileServer.status());
        }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'admin',
        path: '/api/admin/file-server',
        summary: 'Choose who sends files to browsers',
        description: '`publicUrl` is the https address where browsers can reach the file server, which then sends them files itself. Null has MARP pass files on.',
        tags: TAGS,
        requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['publicUrl'], properties: { publicUrl: { type: 'string', nullable: true } } } } },
        },
        responses: { 200: { description: 'The new state.' }, 400: { description: 'Not a usable address.' } },
        handler: asyncHandler(async (req, res) => {
            const { publicUrl } = req.body || {};
            if (publicUrl !== null && typeof publicUrl !== 'string') throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'publicUrl must be an address, or null.');
            const userId = req.principal && req.principal.type === 'user' ? req.principal.id : null;
            try {
                await fileServer.setPublicUrl(publicUrl, userId);
            } catch (error) {
                if (error instanceof TypeError) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, error.message);
                throw error;
            }
            res.json(await fileServer.status());
        }),
    });
};
