'use strict';

/**
 * Test reports (#408): MARE/CDFW MPA report tables and figures regenerated from MARP's records.
 *
 * @module routes/reports.routes
 */

const service = require('../service/reports.service');
const pins = require('../service/report-pins.service');
const templates = require('../service/report-templates');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

const TAGS = ['V1 · Reports'];

const step = (fn) => asyncHandler(async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (error) {
        if (error instanceof service.ReportError && error.status === 404) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, error.message);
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

    // Whole reports (#408): a template's sections, each with its tables and figures as queries and
    // its prose as a prompt with named inputs. Text a prompt produced is read from local files only.
    route('get', 'projects:read', '/api/reports/templates', 'The report templates',
        'Whole reports MARP can draw: each template\'s key, title, the published report it follows, and the cruises it was made for.',
        step(() => templates.list()));
    route('get', 'projects:read', '/api/reports/templates/:key', 'One report template',
        'Its writing brief, line kinds, query defaults and sections. Each section has a prompt with the named report queries it is given, its tables and figures as report queries with their views, and any text written for it on this machine.',
        step((req) => templates.get(req.params.key)));
    route('get', 'projects:read', '/api/reports/templates/:key/sections/:id/prompt', 'What a section\'s writer is given',
        'The template\'s writing brief, the section\'s prompt and its version, and every named input already run against MARP\'s records (columns and rows). Hand this to whoever, or whatever, writes the section.',
        step((req) => templates.promptFor(req.params.key, req.params.id)));

    route('post', 'projects:read', '/api/reports/:key', 'Run a test report',
        'Body: projects, groupBy (up to three), and the report\'s own choices (type, level, unit, source, sideBy, status, value, minDensity, c, bin, taxon, line, l50, a, b). Worked out from the records as they are; nothing is stored.',
        step((req) => service.run(req.params.key, req.body)));

    // The shared dashboard (#408). Pinning is open to anyone who can run reports, as Isaac asked:
    // the same permission as running one, since a pin is a report kept to run again.
    const userOf = (req) => (req.principal && req.principal.type === 'user' ? req.principal.id : null);
    route('get', 'projects:read', '/api/report-pins', 'The pinned reports',
        'The shared dashboard\'s pins in order: each a report, its query and the table or figure drawn from it. Each is run again by the page.',
        step(() => pins.list()));
    route('post', 'projects:read', '/api/report-pins', 'Pin a report',
        'Body: title, report (a report key), query (the body that runs it), view, preset, wide. The query is checked as running it would be.',
        step((req) => pins.create(req.body, userOf(req))));
    route('put', 'projects:read', '/api/report-pins/order', 'Order the pinned reports',
        'Body: ids, in the order they go on the dashboard.',
        step((req) => pins.reorder(req.body?.ids)));
    route('patch', 'projects:read', '/api/report-pins/:id', 'Change a pinned report',
        'Body: any of title, view, wide.',
        step((req) => pins.update(Number(req.params.id), req.body)));
    route('delete', 'projects:read', '/api/report-pins/:id', 'Unpin a report', 'Takes it off the dashboard.',
        step((req) => pins.remove(Number(req.params.id))));
};
