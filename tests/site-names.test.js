'use strict';

/**
 * #408: California site names from the published reports. The migration names sites already
 * in a database; seed-data/position-data/sites.json names them for its loader, which rewrites
 * a site's name from that file -- so the two must agree, or a load would undo the migration.
 * No database.
 */

const { NAMES } = require('../migrations/20261224030000-california-site-names');
const seed = require('../seed-data/position-data/sites.json');

describe('California site names', () => {
    test('every name the migration sets is the name sites.json gives that code', () => {
        const byCode = new Map(seed.sites.map((s) => [s.code, s.name]));
        const differ = NAMES.filter(([code, name]) => byCode.has(code) && byCode.get(code) !== name);
        expect(differ).toEqual([]);
    });

    test('each code is named once, and no name is blank or carries stray whitespace', () => {
        const codes = NAMES.map(([code]) => code);
        expect(new Set(codes).size).toBe(codes.length);
        for (const [, name] of NAMES) expect(name).toBe(name.trim().replace(/\s+/g, ' '));
    });

    test('Channel Islands sites carry their own names, North Coast sites their study area and side', () => {
        const name = new Map(NAMES);
        expect(name.get('SMI-1')).toBe('Harris Point SMR');
        expect(name.get('AI1')).toBe('Anacapa Island SMCA');
        expect(name.get('TM2')).toBe('Ten Mile Reference');
        expect(name.get('PSG1')).toBe('Point St. George SMCA');
    });
});
