'use strict';

/**
 * Test reports (#408): MARE/CDFW MPA report tables regenerated from MARP's records.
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
    const route = (method, path, summary, description, handler) => registerVersionedRoute(app, {
        method, permission: 'projects:read', path, summary, description, tags: TAGS, responses: { 200: { description: summary } }, handler,
    });

    route('get', '/api/reports', 'The test reports',
        'Each report with its presets (the query that regenerates a published table), what it can be grouped by, and the cruises with survey lines.',
        step(() => service.catalogue()));

    route('post', '/api/reports/:key', 'Run a test report',
        'Body: projects (cruise ids), groupBy (up to three of cruise, year, status, protection, site, dive, line), status (all, MPA or Reference), type (Fish or Invert, for species). People\'s records only.',
        step((req) => service.run(req.params.key, req.body)));
};
