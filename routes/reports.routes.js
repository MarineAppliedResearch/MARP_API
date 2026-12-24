'use strict';

/**
 * Test reports (#408): MARE/CDFW MPA report tables and figures regenerated from MARP's records.
 *
 * @module routes/reports.routes
 */

const service = require('../service/reports.service');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

const TAGS = ['V1 · Reports'];

const step = (fn) => asyncHandler(async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (error) {
        if (error instanceof service.ReportError) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, error.message);
        throw error;
    }
});

module.exports = function registerReportRoutes(app) {
    const route = (method, permission, path, summary, description, handler) => registerVersionedRoute(app, {
        method, permission, path, summary, description, tags: TAGS, responses: { 200: { description: summary } }, handler,
    });

    route('get', 'projects:read', '/api/reports', 'The test reports',
        'Each report with its presets (the query that regenerates a published table or figure), what it can be grouped by, what MARP cannot make, and the cruises with survey lines.',
        step(() => service.catalogue()));

    route('post', 'projects:read', '/api/reports/:key', 'Run a test report',
        'Body: projects, groupBy (up to three), and the report\'s own choices (type, level, unit, source, sideBy, status, value, minDensity, c, bin, taxon, line, l50, a, b). Worked out from the records as they are; nothing is stored.',
        step((req) => service.run(req.params.key, req.body)));
};
