/**
 * Reading a Dive map query (#393): what the position routes and the Mosaic's `map` filter
 * both read. No database: this is parsing and refusing.
 */

'use strict';

const { scopeOf, filtersOf } = require('../service/position-query');

describe('a Dive map query, read (#393)', () => {
    test('reads its filters, a Mosaic question among them', () => {
        const f = filtersOf({ species: '1,2', model: '255', minDepth: '30', mosaic: '{"species":[412],"reviewStatus":["flagged"]}' });
        expect(f.species).toEqual([1, 2]);
        expect(f.models).toEqual([255]);
        expect(f.minDepth).toBe(30);
        expect(f.mosaic).toEqual({ species: [412], reviewStatus: ['flagged'] });
        expect(filtersOf({}).mosaic).toBeNull();
    });

    test('refuses a Mosaic question that is not a JSON object', () => {
        expect(() => filtersOf({ mosaic: 'not json' })).toThrow(/JSON/);
        expect(() => filtersOf({ mosaic: '[1,2]' })).toThrow(/object/);
        expect(() => filtersOf({ mosaic: `{"a":"${'x'.repeat(20001)}"}` })).toThrow(/at most/);
    });

    test('projects are required for the map, and optional for the Mosaic, where none is every project', () => {
        expect(() => scopeOf({})).toThrow(/project/);
        expect(scopeOf({}, { optional: true })).toEqual({ projectIds: null, siteCode: null });
        expect(scopeOf({ project: '72,73', site: 'AI1' })).toEqual({ projectIds: [72, 73], siteCode: 'AI1' });
    });
});
