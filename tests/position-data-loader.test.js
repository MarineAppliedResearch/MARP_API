/**
 * How the position-data loader reads an Access export (#393).
 *
 * The parsing is where a wrong answer is silent: a second off by an hour, a note
 * split at its comma, or `Pull/Off` stored as a type nobody queries for all load
 * without complaint and change what the survey says. These pin each rule to a value
 * taken from the real files.
 *
 * Pure functions only; nothing here touches the database.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    readCsv, headerKey, fromSec, fromAccessDate, fromDateAndTime, endAfter, segmentTypes, gulfProjectName, utmZone, utmToLatLon,
} = require('../scripts/load-position-data');

describe('the clock', () => {
    test('CAMPA Sec is UTC seconds since 2000-01-01', () => {
        // Dive 1 line 1960's first second: 7/27/2024 15:46:56 in the line table.
        expect(fromSec('775410416').toISOString()).toBe('2024-07-27T15:46:56.000Z');
    });

    test('a Sec exported with decimals reads as the same second', () => {
        expect(fromSec('775681760.00').toISOString()).toBe(fromSec('775681760').toISOString());
    });

    test('an Access date-time reads as UTC, not local time', () => {
        expect(fromAccessDate('6/1/2022 15:26:27').toISOString()).toBe('2022-06-01T15:26:27.000Z');
        expect(fromAccessDate('12/30/2025 0:00:00').toISOString()).toBe('2025-12-30T00:00:00.000Z');
    });

    test('a blank or unreadable time is null, not the epoch', () => {
        expect(fromSec('')).toBeNull();
        expect(fromAccessDate('')).toBeNull();
        expect(fromAccessDate('not a date')).toBeNull();
    });
});

describe('the source values', () => {
    test('a combined segment type becomes one type per part, in either order', () => {
        expect(segmentTypes('Pull/Off')).toEqual(['pull', 'off']);
        expect(segmentTypes('Off/Pull')).toEqual(['off', 'pull']);
        expect(segmentTypes('Pull/stop')).toEqual(['pull', 'stop']);
        expect(segmentTypes('Stop')).toEqual(['stop']);
        // NOAA Express and OCNMS spell it out.
        expect(segmentTypes('Off Transect')).toEqual(['off']);
    });

    test('a Gulf cruise name finds its MARP project however it is spaced', () => {
        expect(gulfProjectName('SALT7')).toBe('SALT 7');
        expect(gulfProjectName('SALT 5')).toBe('SALT 5');
        expect(gulfProjectName('MERCI1')).toBe('MERCI 1');
    });

    test('CAMPA eastings get the UTM zone of their longitude', () => {
        // Bodega Bay; X 491599 only makes sense in zone 10.
        expect(utmZone(-123.0960632)).toBe(10);
        expect(utmZone(null)).toBeNull();
    });

    test('headers normalise the same way whichever file they came from', () => {
        expect(headerKey('Height Off Bottom')).toBe('height_off_bottom');
        expect(headerKey('Line_ID')).toBe('line_id');
        expect(headerKey('Stops/Pulls/Off Transect')).toBe('stops_pulls_off_transect');
    });
});

describe('reading an Access CSV', () => {
    test('quoted commas, doubled quotes, a line break in a note, and Windows-1252 text survive', async () => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'marp-csv-')), 't.csv');
        // 0x92 is a Windows-1252 right single quote, as in "Cat's Paw" typed in Access.
        const bytes = Buffer.concat([
            Buffer.from('"ID","Site","Notes"\r\n1,"Cat'), Buffer.from([0x92]), Buffer.from('s Paw","a, b"\r\n'),
            Buffer.from('2,"PE01","said ""stop""\r\nthen pull"\r\n'),
        ]);
        fs.writeFileSync(file, bytes);

        const rows = [];
        for await (const r of readCsv(file)) rows.push(r);

        expect(rows).toEqual([
            { id: '1', site: 'Cat’s Paw', notes: 'a, b' },
            { id: '2', site: 'PE01', notes: 'said "stop"\nthen pull' },
        ]);
    });
});

describe('the three 2013-2019 files', () => {
    // Metres between two positions, near enough at these scales.
    const metres = (a, b) => Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180));

    test('UTM to latitude and longitude matches MBNMS 2013, which stores both', () => {
        // A real MBNMS row: X, Y in zone 10, and the file's own lat/lon.
        const p = utmToLatLon(592098.231209885, 4054381.00626116, 10);
        expect(metres(p, { lat: 36.6305287579, lon: -121.969888946 })).toBeLessThan(0.01);
    });

    test("OCNMS 2019's longitudes are a zone 11 conversion of zone 10 coordinates, and are corrected", () => {
        const x = 348581.811690703, y = 5332778.61139229;
        // The file's own values come back exactly when converted in zone 11 ...
        expect(metres(utmToLatLon(x, y, 11), { lat: 48.1302378454965, lon: -119.035030129594 })).toBeLessThan(0.01);
        // ... and zone 10 puts the ROV off the Olympic coast, not in eastern Washington.
        const fixed = utmToLatLon(x, y, 10);
        expect(fixed.lon).toBeCloseTo(-125.035, 3);
        expect(fixed.lat).toBeCloseTo(48.130, 3);
    });

    test('a date column and a time-of-day column make one UTC moment', () => {
        expect(fromDateAndTime('10/12/2018 0:00:00', '12/30/1899 3:13:03').toISOString()).toBe('2018-10-12T03:13:03.000Z');
        expect(fromDateAndTime('09/13/2019', '15:26:58').toISOString()).toBe('2019-09-13T15:26:58.000Z');
        expect(fromDateAndTime('', '3:13:03')).toBeNull();
    });

    test('an end that reads earlier than its start is the next day', () => {
        const start = fromDateAndTime('9/14/2019', '23:50:00');
        expect(endAfter(start, fromDateAndTime('9/14/2019', '00:10:00')).toISOString()).toBe('2019-09-15T00:10:00.000Z');
        expect(endAfter(start, fromDateAndTime('9/14/2019', '23:59:00')).toISOString()).toBe('2019-09-14T23:59:00.000Z');
    });
});
