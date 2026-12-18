/**
 * The Dive map's depth range (#393): the tracks are coloured by the depths of what is being
 * looked at. A whole selection spanning 20-476 m made a 30 m dive one colour; these pin that a
 * dive or a line in view gets its own range, and that too little in view falls back.
 *
 * Pure function; nothing here touches the database or a browser.
 */

'use strict';

const { depthRangeOf, MIN_IN_VIEW } = require('../frontend/apps/dashboard/depth-range');

// A track along a line of longitude, one point per depth.
const track = (lon, depths) => ({
    geometry: { coordinates: depths.map((_, i) => [lon, 34 + i * 0.0001]) },
    properties: { depths },
});
const ramp = (from, to, n = 100) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

describe('the depth range the map colours by', () => {
    const shallow = track(-120, ramp(20, 50));
    const deep = track(-119, ramp(400, 476));

    test('everything drawn: the range of every track', () => {
        const r = depthRangeOf([shallow, deep], null);
        expect(r.min).toBeLessThan(25);
        expect(r.max).toBeGreaterThan(470);
    });

    test('only the shallow dive in view: its own 20-50 m, not the selection\'s', () => {
        const r = depthRangeOf([shallow, deep], (lat, lon) => lon === -120);
        expect(r.inView).toBe(true);
        expect(r.min).toBeGreaterThanOrEqual(20);
        expect(r.max).toBeLessThanOrEqual(50);
    });

    test('one bad reading does not stretch the range', () => {
        const spiked = track(-120, [...ramp(100, 130), 900]);
        expect(depthRangeOf([spiked], null).max).toBeLessThanOrEqual(130);
    });

    test('too few points in view: the whole tracks instead', () => {
        const few = (lat, lon) => lon === -120 && lat < 34 + (MIN_IN_VIEW - 1) * 0.0001;
        const r = depthRangeOf([shallow, deep], few);
        expect(r.inView).toBe(false);
        expect(r.max).toBeGreaterThan(470);
    });

    test('a flat stretch still has a range, and no depths at all is null', () => {
        const flat = depthRangeOf([track(-120, ramp(80, 80))], null);
        expect(flat.max).toBeGreaterThan(flat.min);
        expect(depthRangeOf([track(-120, [null, null])], null)).toBeNull();
        expect(depthRangeOf([], null)).toBeNull();
    });
});
