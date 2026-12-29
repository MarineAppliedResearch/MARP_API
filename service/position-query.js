/**
 * Reading a Dive map query: its projects, its site and its filters (#393).
 *
 * The routes read one from a request's query; the Mosaic reads one from its `map` filter, the
 * Dive map's query carried over whole. One reader, so the two cannot mean different things.
 *
 * @fileoverview Parse and check the Dive map's query parameters.
 * @module service/position-query
 */

'use strict';

const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');

const bad = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);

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
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name} must be a whole number from ${min} to ${max}.`);
    return n;
}

/**
 * The projects (`project=1,2`) and optional site (`site=AI1`) a map view opens, or a 400.
 *
 * @param {Object} query
 * @param {Object} [options] - `optional`: no projects is every project, `projectIds` null.
 * @returns {{projectIds: (Array<number>|null), siteCode: (string|null)}}
 */
function scopeOf(query, { optional = false } = {}) {
    const parts = String(query.project ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    if ((!parts.length && !optional) || parts.length > 200) {
        throw bad('project must list from 1 to 200 project ids, comma separated.');
    }
    const site = String(query.site ?? '').trim();
    return { projectIds: parts.length ? parts.map((p) => wholeNumber(p, 'project')) : null, siteCode: site || null };
}

/** Longest Mosaic question taken, as JSON: a filter is a few hundred characters. */
const MOSAIC_MAX = 20000;

/**
 * The query panel's filters, or a 400. Every one is optional; together they narrow what a scope
 * opens to the transects, and the observations on them, that match. `mosaic` is a Mosaic
 * question, the filters object its page query takes, as JSON: only the observations it shows.
 *
 * @param {Object} query
 * @returns {{species: Array<number>, types: Array<string>, models: Array<number>, users: Array<number>,
 *     designation: (string|null), from: (string|null), to: (string|null), minDepth: (number|null),
 *     maxDepth: (number|null), mosaic: (Object|null)}}
 */
function filtersOf(query) {
    const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const species = list(query.species);
    const types = list(query.type);
    const models = list(query.model);
    const users = list(query.user);
    const transects = list(query.transect);
    if (species.length > 200) throw bad('species must list at most 200 species ids.');
    if (models.length > 50) throw bad('model must list at most 50 model ids.');
    if (users.length > 200) throw bad('user must list at most 200 user ids.');
    if (transects.length > 200) throw bad('transect must list at most 200 transect ids.');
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
    let mosaic = null;
    if (query.mosaic !== undefined && query.mosaic !== '') {
        const text = String(query.mosaic);
        if (text.length > MOSAIC_MAX) throw bad(`mosaic must be at most ${MOSAIC_MAX} characters.`);
        try { mosaic = JSON.parse(text); } catch (e) { throw bad('mosaic must be the Mosaic\'s filters, as JSON.'); }
        if (!mosaic || typeof mosaic !== 'object' || Array.isArray(mosaic)) throw bad('mosaic must be a JSON object of filters.');
    }
    return {
        species: species.map((s) => wholeNumber(s, 'species')), types, designation,
        // `none` among the models is "found by no model": recorded by a person.
        models: models.filter((m) => m !== 'none').map((m) => wholeNumber(m, 'model')), noModel: models.includes('none'),
        users: users.map((u) => wholeNumber(u, 'user')), transects: transects.map((t) => wholeNumber(t, 'transect')),
        from: day(query.from, 'from'), to: day(query.to, 'to'),
        minDepth: metres(query.minDepth, 'minDepth'), maxDepth: metres(query.maxDepth, 'maxDepth'),
        // Only records measured from the stereo cameras.
        sized: ['1', 'true', 'yes'].includes(String(query.sized ?? '').toLowerCase()),
        // Only records that name their video, so they can be watched.
        video: ['1', 'true', 'yes'].includes(String(query.video ?? '').toLowerCase()),
        mosaic,
    };
}

module.exports = { wholeNumber, scopeOf, filtersOf };
