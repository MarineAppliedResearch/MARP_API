'use strict';

/**
 * #408: the reports' sampling units and rarefaction, as the MARE/CDFW reports describe them.
 * Pure functions: no database.
 */

const { cutUnits } = require('../service/report-cache.service');
const { rarefy } = require('../service/reports.service');

/** n seconds of one habitat, each covering `area` m² mid-screen and `bottom` m² bottom-screen. */
const secs = (n, hab, { area = 5, bottom = 3, usable = true } = {}) =>
    Array.from({ length: n }, () => ({ usable, hab, area_mid: area, area_bottom: bottom, sub25: null, fish100: null, inv30: null }));
const transects = (rows) => new Set(rows.map((r) => r.fish100).filter((x) => x !== null)).size;

describe('fish transects', () => {
    test('four 25 m² subunits make a 100 m² transect, and the next subunit is a spacer', () => {
        // 5 m² a second: a subunit every 5 seconds. Nine subunits -> one transect, a spacer, then four more -> two.
        const rows = secs(45, 1);
        cutUnits(rows);
        expect(transects(rows)).toBe(2);
        expect(rows.slice(0, 20).every((r) => r.fish100 === 0)).toBe(true);
        expect(rows.slice(20, 25).every((r) => r.fish100 === null)).toBe(true); // the spacer
        expect(rows.slice(25, 45).every((r) => r.fish100 === 1)).toBe(true);
    });

    test('a subunit under half hard or mixed is dropped and breaks the run', () => {
        const rows = [...secs(15, 1), ...secs(5, 3), ...secs(20, 2)];
        cutUnits(rows);
        // Subunits: hard, hard, hard, soft (dropped, breaks), mixed x4 -> one transect from the mixed ones.
        expect(transects(rows)).toBe(1);
        expect(rows.slice(20, 40).every((r) => r.fish100 === 0)).toBe(true);
    });

    test('unusable seconds are taken out and the usable ones either side joined up', () => {
        const rows = [...secs(10, 1), ...secs(30, 1, { usable: false }), ...secs(10, 1)];
        cutUnits(rows);
        expect(transects(rows)).toBe(1);
        expect(rows.slice(10, 40).every((r) => r.fish100 === null && r.sub25 === null)).toBe(true);
    });

    test('invertebrate transects are 30 m² of bottom-screen area, whatever the habitat', () => {
        const rows = secs(30, 3); // 3 m² a second -> a unit every 10 seconds
        cutUnits(rows);
        expect(new Set(rows.map((r) => r.inv30)).size).toBe(3);
    });
});

describe('rarefied richness', () => {
    test('drawing every unit gives every taxon; drawing one gives the mean share of units each was in', () => {
        const freqs = [10, 5, 1];
        expect(rarefy(freqs, 10, 10)).toBeCloseTo(3, 6);
        expect(rarefy(freqs, 10, 1)).toBeCloseTo(1 + 0.5 + 0.1, 6);
    });
});
