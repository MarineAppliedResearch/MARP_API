/**
 * The species picker's default layouts (#418): read a list's layout version, and promote a
 * person's layout to be everybody's default. See service/species-layout.service.js.
 */
const { asyncHandler } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');
const service = require('../service/species-layout.service');

const TAG = 'Species';
const listParameter = [{ in: 'path', name: 'list', required: true, schema: { type: 'string' }, description: 'The species list, e.g. Fish.' }];

module.exports = function speciesLayoutRoutes(app) {
    registerVersionedRoute(app, {
        method: 'get',
        permission: 'species:read',
        path: '/api/species/list/:list/layout',
        summary: "A species list's default picker layout version",
        description: 'The version of the default layout, bumped each time a layout is promoted, and when and by whom. 0 for a list nobody has promoted a layout for.',
        tags: [TAG],
        parameters: listParameter,
        responses: { 200: { description: 'The layout version.' } },
        handler: asyncHandler(async (req, res) => { res.json(await service.layoutOf(req.params.list)); }),
    });

    registerVersionedRoute(app, {
        method: 'put',
        permission: 'species:write',
        path: '/api/species/list/:list/layout',
        summary: "Promote a layout to a species list's default",
        description: "Writes each named species' tabs, order, shown name and default picture to its gui_* columns and pictures, and bumps the list's layout version. Body: `{ tiles: { <speciesId>: { places: [{ tab, sub, order }], name, picture } } }`.",
        tags: [TAG],
        parameters: listParameter,
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['tiles'], properties: { tiles: { type: 'object' } } } } } },
        responses: { 200: { description: 'The new layout version.' } },
        handler: asyncHandler(async (req, res) => {
            const userId = req.principal && req.principal.type === 'user' ? req.principal.id : null;
            res.json(await service.promote(req.params.list, req.body || {}, userId));
        }),
    });
};
