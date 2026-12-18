/**
 * Highlight routes: a session's highlights as one video (#396).
 *
 * The annotation GUI records highlights as observations of the Highlight item and
 * downloads them through here, to a file the person chooses. The cutting is
 * `service/highlight-export.service.js`.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Highlight export route and its OpenAPI documentation.
 * @module routes/highlight.routes
 */

const highlightExport = require('../service/highlight-export.service');
const logger = require('../logger/api.logger');
const { asyncHandler } = require('../middleware/error-contract.middleware');
const { registerOpenApiRoute } = require('../docs/openapi-route-registry');
const { requirePermission } = require('../middleware/require-permission.middleware');

/** Tag these operations group under in the API documentation. */
const TAG = 'V2 · Highlights';

/**
 * Registers the highlight routes.
 *
 * @param {Object} app - Express app.
 * @returns {void}
 */
function registerHighlightRoutes(app) {
    registerOpenApiRoute(app, {
        method: 'get',
        path: '/api/v2/sessions/:sessionId/highlights/video',
        summary: 'Download every highlight in a session as one video',
        description:
            'Every observation of the Highlight item in the session is cut from its video, from its TC to its ETC, '
            + 'and the clips are joined in time order into one MP4. Each cut is a stream copy, so a clip starts at the '
            + 'keyframe before its TC -- up to ten seconds early on video whose keyframes are that far apart -- and ends '
            + 'at its ETC; audio is kept where the video has it. Only video on the media server can be cut: the item the '
            + 'highlight was recorded in, else a file matching `video_source` exactly. A highlight with no ETC, or one that '
            + 'ends before it starts, refuses the whole export and is named. Requires `observations:read`.',
        tags: [TAG],
        parameters: [
            { in: 'path', name: 'sessionId', required: true, schema: { type: 'integer' }, description: 'The session.' },
        ],
        responses: {
            200: {
                description: 'The highlights, joined. `Content-Disposition` suggests a file name from the dive and line.',
                content: { 'video/mp4': { schema: { type: 'string', format: 'binary' } } },
            },
            400: { $ref: '#/components/responses/BadRequestError' },
            401: { $ref: '#/components/responses/UnauthorizedError' },
            403: { $ref: '#/components/responses/ForbiddenError' },
            404: { $ref: '#/components/responses/NotFoundError' },
            502: { description: 'The media server or ffmpeg failed.' },
            503: { description: 'ffmpeg is not installed where the API runs.' },
        },
        handler: [
            requirePermission('observations:read'),
            asyncHandler(async (req, res) => {
                const exported = await highlightExport.exportSessionHighlights(req.params.sessionId);

                res.setHeader('X-Highlight-Count', String(exported.clips));

                // The clips and the joined file are temporary; gone once sent, or
                // once the download is abandoned.
                res.download(exported.file, exported.filename, (error) => {
                    exported.cleanup();

                    if (error) {
                        logger.error(`[highlights] sending session ${req.params.sessionId}: ${error.message}`);
                    }
                });
            }),
        ],
    });
}

module.exports = registerHighlightRoutes;
