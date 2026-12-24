'use strict';
/**
 * Reading the dive, line and stop tables (#405, R9a): a dive that ran past midnight with its end
 * written on the start's date (2026-12-22). Made-up rows; no database.
 */
const { parseTable } = require('../service/positional-tables');

const table = 'Dive,BDate,BTC,EDate,ETC,Notes\n1,10/7/2025,22:40:00,10/7/2025,01:10:00,\n2,10/8/2025,16:00:00,10/8/2025,19:00:00,';

describe('a dive past midnight', () => {
    test('a row ending before it starts on the same date is asked about, not read', () => {
        // The import saves nothing while any row has a problem; the parser names it and leaves it out.
        const r = parseTable('dives', table);
        expect(r.rows.map((x) => x.dive)).toEqual(['2']);
        expect(r.pastMidnight).toEqual([2]);
        expect(r.problems).toEqual(['Row 2: ends 01:10 before it starts 22:40 on the same date. Past midnight?']);
    });

    test('when the person says so, the end moves to the next day and the row says why', () => {
        const r = parseTable('dives', table, { pastMidnight: true });
        expect(r.problems).toEqual([]);
        expect(r.rows[0].end.toISOString()).toBe('2025-10-08T01:10:00.000Z');
        expect(r.rows[0].notes).toBe('End moved to the next day: ran past midnight.');
        // A row that did not cross midnight is left exactly as it was.
        expect(r.rows[1].end.toISOString()).toBe('2025-10-08T19:00:00.000Z');
        expect(r.rows[1].notes).toBeNull();
    });

    test('an end on a later date that is still before the start is refused outright, not moved', () => {
        const r = parseTable('dives', 'Dive,BDate,BTC,EDate,ETC\n1,10/8/2025,10:00:00,10/7/2025,11:00:00', { pastMidnight: true });
        expect(r.problems).toEqual(['Row 2: ends before it starts.']);
    });
});

describe('a site column', () => {
    test('a dive or line table reads its Site as written; a table without one has none', () => {
        const dives = parseTable('dives', 'Dive,Site,BDate,BTC,EDate,ETC\n61, PSG-2 ,9/4/2026,21:10:00,9/5/2026,00:30:00\n62,,9/6/2026,14:30:00,9/6/2026,19:18:30');
        expect(dives.problems).toEqual([]);
        expect(dives.rows.map((r) => r.site)).toEqual(['PSG-2', null]);
        const lines = parseTable('lines', 'Dive,Line,Survey Site,BDate,BTC,EDate,ETC\n61,450,PSG-2,9/5/2026,00:00:25,9/5/2026,00:26:23');
        expect(lines.rows[0].site).toBe('PSG-2');
        expect(parseTable('dives', 'Dive,BDate,BTC,EDate,ETC\n61,9/4/2026,21:10:00,9/5/2026,00:30:00').rows[0].site).toBeUndefined();
    });
});
