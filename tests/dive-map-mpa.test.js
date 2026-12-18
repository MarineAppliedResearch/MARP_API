/**
 * The Dive map's MPA lookup (#393): a site with no recorded designation is placed by
 * CDFW's boundaries. A wrong answer is silent -- a site drawn as in an MPA that is not --
 * so each shape the boundaries come in is pinned: a plain polygon, one with a hole cut
 * out of it, and a reserve in several pieces.
 *
 * Pure function; nothing here touches the database or the network.
 */

'use strict';

const { mpaAt } = require('../frontend/apps/dashboard/mpa-at');

const square = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
const fc = {
    type: 'FeatureCollection',
    features: [
        { properties: { NAME: 'Plain', Type: 'SMR' }, geometry: { type: 'Polygon', coordinates: [square(-120, 34, -119, 35)] } },
        { properties: { NAME: 'Holed', Type: 'SMCA' },
          geometry: { type: 'Polygon', coordinates: [square(-118, 33, -117, 34), square(-117.6, 33.4, -117.4, 33.6)] } },
        { properties: { NAME: 'Pieces', Type: 'SMP' },
          geometry: { type: 'MultiPolygon', coordinates: [[square(-122, 36, -121.9, 36.1)], [square(-121, 36, -120.9, 36.1)]] } },
        { properties: { NAME: 'No shape' }, geometry: null },
    ],
};

describe('which MPA a site falls inside', () => {
    test('a point inside a polygon is in that MPA, and one outside every polygon is in none', () => {
        expect(mpaAt(-119.5, 34.5, fc).properties.NAME).toBe('Plain');
        expect(mpaAt(-125, 40, fc)).toBeNull();
    });

    test('a point in a hole is outside the MPA; the rest of it is inside', () => {
        expect(mpaAt(-117.5, 33.5, fc)).toBeNull();
        expect(mpaAt(-117.9, 33.1, fc).properties.NAME).toBe('Holed');
    });

    test('every piece of a reserve in several pieces counts, and the gap between them does not', () => {
        expect(mpaAt(-121.95, 36.05, fc).properties.NAME).toBe('Pieces');
        expect(mpaAt(-120.95, 36.05, fc).properties.NAME).toBe('Pieces');
        expect(mpaAt(-121.5, 36.05, fc)).toBeNull();
    });

    test('no boundaries yet means no MPA, not an error', () => {
        expect(mpaAt(-119.5, 34.5, null)).toBeNull();
        expect(mpaAt(-119.5, 34.5, { features: [] })).toBeNull();
    });
});
