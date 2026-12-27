'use strict';

/**
 * #408: the test reports' pure pieces -- rarefied richness, and which MPA a point lies in.
 * No database.
 */

const { rarefy } = require('../service/reports.service');
const { mpaAt } = require('../service/report-mpa');

describe('rarefied richness', () => {
    test('drawing every unit gives every taxon; drawing one gives the mean share of units each was in', () => {
        const freqs = [10, 5, 1];
        expect(rarefy(freqs, 10, 10)).toBeCloseTo(3, 6);
        expect(rarefy(freqs, 10, 1)).toBeCloseTo(1 + 0.5 + 0.1, 6);
    });
});

describe('the MPA a point lies in', () => {
    test('a point inside Reading Rock SMR is in it, with its region and year; one well offshore is in none', () => {
        expect(mpaAt(41.31, -124.2)).toEqual({ name: 'Reading Rock SMR', type: 'SMR', region: 'NCSR', year: 2012 });
        expect(mpaAt(41.31, -125.5)).toBeNull();
    });
});
