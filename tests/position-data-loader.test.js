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
    timeOfDay, loose, personName, fileKey, archiveObservation, ObservationImporter, utmZoneOf,
    realSec, DayRollover, ontoDive, span, isTransitLabel,
    lineHaves,
    takeSize,
    rowHaves,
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

    test("a row's UTM zone is the one its easting and northing are in, not its longitude's", () => {
        // CIMPA 2005, west of 120 W (zone 10 by longitude): its X/Y are zone 11.
        expect(utmZoneOf(193277.708095238, 3775533.99238095, 34.0756703019405, -120.323632012518)).toBe(11);
        // NOAA Express 2018, east of 120 W (zone 11 by longitude): its X/Y are zone 10.
        expect(utmZoneOf(795716.923326118, 3757939.98923665, 33.9204063971071, -119.801404857869)).toBe(10);
        // CAMPA 2025, well inside zone 10: the longitude's zone.
        expect(utmZoneOf(383113.0243, 4635405.347, 41.86192942, -124.408322)).toBe(10);
        // Nothing to check against: the longitude's zone.
        expect(utmZoneOf(null, null, 34.07, -120.32)).toBe(10);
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

describe('the archived surveys and their observations', () => {
    test('NCMPA\'s adult market squid, written with the eggs\' code, is the squid, not the eggs', () => {
        // NCMPA has market squid's two codes the other way round from MARP (106 adults, 82371 eggs).
        const m = new ObservationImporter(null, null);
        const sp = (id, taxserial, comname) => ({ id, taxserial, comname });
        const inverts = [sp(1, 106, 'California market squid eggs'), sp(2, 82371, 'California market squid'), sp(3, 567420, 'Giant rock-scallop')];
        m.species = new Map([['Inverts', { byCode: new Map(inverts.map((s) => [s.taxserial, s])), byName: new Map(inverts.map((s) => [loose(s.comname), s])) }]]);
        expect(m.match('Invert', 106, 'Market squid (adult)').id).toBe(2);
        expect(m.match('Invert', 106, 'California market squid eggs').id).toBe(1);
        // Rock scallop is the giant rock scallop under its old code.
        expect(m.match('Invert', 79763, 'Rock scallop').id).toBe(3);
        expect(m.match('Invert', 1, 'Nothing like it')).toBeNull();
    });
    test("an Access time field is MARP's tc: the time of day, without Access's 1899 date", () => {
        expect(timeOfDay('12/30/1899 18:15:16')).toBe('18:15:16');
        expect(timeOfDay('12/30/1899 9:05:01')).toBe('09:05:01');
        expect(timeOfDay('')).toBeNull();
    });

    test('CCMPA 2007 writes a snag as "Snagged" and an off as "Off Transect"', () => {
        expect(segmentTypes('Snagged')).toEqual(['snag']);
        expect(segmentTypes('Off Transect')).toEqual(['off']);
    });

    test("a file in the folder matches the manifest however it is spaced, and the export's own name for it", () => {
        expect(fileKey('CAMPA 2024_Submit.accdb')).toBe(fileKey('CAMPA2024_Submit.accdb'));
        expect(fileKey('NCMPA2014-15.mdb')).not.toBe(fileKey('NCMPA2014_15_Archived.mdb'));
    });

    test('a substrate written without a space finds the MARP habitat class with one', () => {
        expect(loose('OffTransect')).toBe(loose('Off Transect'));
    });

    test('a processor name with a stray line break is the same person', () => {
        expect(personName('Example\r\n')).toBe('Example');
        expect(personName('  Ann   Example ')).toBe('Ann Example');
    });

    test('a fish row keeps its time, real UTC moment, code, count and review flags', () => {
        // CCMPA 2007, Data_VideoFish id 85.
        const o = archiveObservation({ tc: '12/30/1899 18:15:16', sec: '239912116', taxserial: '30', commonname: 'Olive/Yellowtail Rockfish complex',
            speciesname: 'Sebastes serranoides or flavidus', count: '1', sex: 'U', taxreview: '0', sizereview: '0', downcamera: '0', frame: '0' },
        { type: 'Fish' });
        expect(o.tc).toBe('18:15:16');
        expect(o.observedAt.toISOString()).toBe('2007-08-08T18:15:16.000Z');
        expect(o).toMatchObject({ taxserial: 30, count: 1, sex: 'U', taxReview: '0', sizereview: 0, downcamera: '0', frame: '0' });
        expect(o.extra.file_speciesname).toBe('Sebastes serranoides or flavidus');
    });

    test('a habitat row is a range named by its substrate', () => {
        // CCMPA 2007, Data_VideoHabitat id 2641.
        const o = archiveObservation({ substrate: 'Rock', btc: '12/30/1899 17:29:13', etc: '12/30/1899 17:35:19', bsec: '239909353' },
            { type: 'Habitat', habitat: true });
        expect(o).toMatchObject({ comname: 'Rock', taxserial: null, count: 1, tc: '17:29:13', etc: '17:35:19' });
        expect(o.observedAt.toISOString()).toBe('2007-08-08T17:29:13.000Z');
    });

    test("an invertebrate patch's cover class is MARP's coarse size, whichever file spelled the column", () => {
        const spec = { type: 'Habitat', patch: true };
        expect(archiveObservation({ taxserial: '52467', invert_patch_cover: '3', bsec: '1' }, spec).coarsesize).toBe(3);
        expect(archiveObservation({ taxserial: '52467', invert_patch_covert: '2', bsec: '1' }, spec).coarsesize).toBe(2);
        // CIMPA 2005: the species is invertid and the cover is col.
        expect(archiveObservation({ invertid: '157325', col: '1', sec: '1' }, spec)).toMatchObject({ taxserial: 157325, coarsesize: 1 });
    });

    test('a row with no seconds takes its time from the dive date and its time of day', () => {
        // CCMPA 2008's second fish table has a tc but no Sec.
        const o = archiveObservation({ tc: '12/30/1899 20:01:02', taxserial: '1', count: '2' }, { type: 'Fish' }, '10/3/2008 0:00:00');
        expect(o.observedAt.toISOString()).toBe('2008-10-03T20:01:02.000Z');
    });
});

describe('the position-only surveys (tracks)', () => {
    test('seconds since 2000 are a moment; seconds since midnight in the same column are not', () => {
        // SCI 2012's stop list: Bsec 406490811 with BTC 18:06:51 on 11/17/2012.
        expect(realSec('406490811').toISOString()).toBe('2012-11-17T18:06:51.000Z');
        // OSUWE 2011 and SCMPA 2011 count from midnight: January 2000 is not a survey date.
        expect(realSec('64546')).toBeNull();
        expect(realSec('')).toBeNull();
    });

    test('a dive that runs past midnight under one date goes on to the next day', () => {
        // OSUWE 2011 dive 9: 23:59:59 then 00:00:00, both dated 9/1/2011.
        const clock = new DayRollover();
        expect(clock.at('9', '9/1/2011 0:00:00', '12/30/1899 23:59:59').toISOString()).toBe('2011-09-01T23:59:59.000Z');
        expect(clock.at('9', '9/1/2011 0:00:00', '12/30/1899 0:00:00').toISOString()).toBe('2011-09-02T00:00:00.000Z');
        // Out-of-order rows within the same day are not moved.
        expect(clock.at('9', '9/1/2011 0:00:00', '12/30/1899 23:58:00').toISOString()).toBe('2011-09-01T23:58:00.000Z');
        // Another dive keeps its own clock.
        expect(clock.at('10', '9/1/2011 0:00:00', '12/30/1899 0:00:05').toISOString()).toBe('2011-09-01T00:00:05.000Z');
    });

    test('a time of day under a local date moves to the day its dive was recorded on', () => {
        const recorded = { min: new Date('2011-08-29T00:10:00Z'), max: new Date('2011-08-29T03:00:00Z') };
        // 01:00 read against the local date 8/28 is 25 hours early: it belongs on the 29th.
        expect(ontoDive(new Date('2011-08-28T01:00:00Z'), recorded).toISOString()).toBe('2011-08-29T01:00:00.000Z');
        // Already inside the dive: unchanged.
        expect(ontoDive(new Date('2011-08-29T02:00:00Z'), recorded).toISOString()).toBe('2011-08-29T02:00:00.000Z');
        // Nowhere near the dive on any day: unchanged, for the loader to report.
        expect(ontoDive(new Date('2011-08-28T12:00:00Z'), recorded).toISOString()).toBe('2011-08-28T12:00:00.000Z');
        // A dive with no recorded seconds: unchanged.
        expect(ontoDive(new Date('2011-08-28T01:00:00Z'), undefined).toISOString()).toBe('2011-08-28T01:00:00.000Z');
    });

    test('a label is a transit when it is a bare t or a line number followed by t, and not a transect starting with T', () => {
        // GFNMS 2012's "6t", "48t" and "t"; MBNMS 2012's "IP_3t4".
        for (const l of ['t', 'T', '6t', '48t', 'IP_3t4']) expect(isTransitLabel(l)).toBe(true);
        // Hawaii 2021's transects are T1, T2 ...: they were once read as transits, and lost their sites.
        for (const l of ['T1', 'T-1', 'BS1', 'PT1', 'SS-A3-b', '', null]) expect(isTransitLabel(l)).toBe(false);
    });

    test("a line's span prefers its seconds, and its end is after its start", () => {
        expect(span({ bsec: '406490811', esec: '406490994', btc: '12/30/1899 1:00:00', bdate: '1/1/2010' }).end.toISOString())
            .toBe('2012-11-17T18:09:54.000Z');
        const s = span({ bdate: '8/28/2011', btc: '12/30/1899 23:50:00', etc: '12/30/1899 0:10:00' });
        expect(s.start.toISOString()).toBe('2011-08-28T23:50:00.000Z');
        expect(s.end.toISOString()).toBe('2011-08-29T00:10:00.000Z');
    });
});

describe('the Stingray survey (persecond)', () => {
    const { diveNumberOf, pictureTime } = require('../scripts/load-position-data');

    test('Dive01 is dive 1', () => {
        expect(diveNumberOf('Dive01')).toBe('1');
        expect(diveNumberOf('Dive12')).toBe('12');
    });

    test("a second is timed by the picture's clock, as written in UTC", () => {
        const r = { osd_datetime: '2026-11-11 15:41:09', filename_datetime: '2026-11-11 15:41:07' };
        expect(pictureTime(r, 2000).toISOString()).toBe('2026-11-11T15:41:09.000Z');
    });

    test("a second with no picture time takes the file name's, moved by its video's usual difference", () => {
        const r = { osd_datetime: '', filename_datetime: '2026-11-11 15:41:07' };
        expect(pictureTime(r, 2000).toISOString()).toBe('2026-11-11T15:41:09.000Z');
    });

    test("the Beagle's easting and northing become its latitude and longitude in the manifest's zone", () => {
        const { perSecondPosition } = require('../scripts/load-position-data');
        // 17:30:01 on 2026-11-09; Hypack's SM log prints the same point as 2506.5700 N 11030.7264 W.
        const p = perSecondPosition({ easting: '549189.79', northing: '2777161.55' }, 12);
        expect(p.latitude).toBeCloseTo(25 + 6.57 / 60, 5);
        expect(p.longitude).toBeCloseTo(-(110 + 30.7264 / 60), 5);
        expect(p).toMatchObject({ easting: 549189.79, northing: 2777161.55, utm_zone: 12 });
    });

    test("the Stingray's latitude and longitude are kept as written, and a second with neither has no position", () => {
        const { perSecondPosition } = require('../scripts/load-position-data');
        expect(perSecondPosition({ latitude: '25.1102', longitude: '-110.5089' }, undefined)).toEqual({ latitude: 25.1102, longitude: -110.5089 });
        expect(perSecondPosition({ easting: '', northing: '' }, 12)).toEqual({ latitude: null, longitude: null });
    });

    test('a video with no picture times at all keeps its file-name time', () => {
        const r = { osd_datetime: '', filename_datetime: '2026-11-10 09:57:50' };
        expect(pictureTime(r, null).toISOString()).toBe('2026-11-10T09:57:50.000Z');
        expect(pictureTime({ osd_datetime: '', filename_datetime: '' }, null)).toBeNull();
    });
});

describe('the MPA survey database, against what MARP already has (#393)', () => {
    // MARP's seconds are Unix seconds, as `extract(epoch ...)` gives them.
    const E = 946684800;
    const at = (sec) => new Date((sec + E) * 1000);
    // MARP holds Fish on dive 16 line S4, and on line R1 at second 1000 (an Access copy's label).
    const has = lineHaves([
        { type: 'Fish', dive: '16', line: 'S4', at: E + 900 },
        { type: 'Fish', dive: '16', line: 'R1', at: E + 1000 },
        { type: 'Invert', dive: '16', line: 'S4', at: null },
    ]);
    test('a line MARP has of that kind adds nothing, whatever the second', () => {
        expect(has('Fish', { dive: '16', line: 'S4', observedAt: at(5000) })).toBe(true);
        expect(has('Invert', { dive: '16', line: 'S4', observedAt: null })).toBe(true);
    });
    test('a line MARP labelled differently is found by the dive and the time', () => {
        expect(has('Fish', { dive: '16', line: 'X9', observedAt: at(1020) })).toBe(true);
    });
    test('a line MARP has nothing of, of that kind, is added', () => {
        expect(has('Fish', { dive: '16', line: 'X9', observedAt: at(2000) })).toBe(false);
        expect(has('Habitat', { dive: '16', line: 'S4', observedAt: at(900) })).toBe(false);
        expect(has('Fish', { dive: '17', line: 'S4', observedAt: at(900) })).toBe(false);
    });
});

describe('the unlabelled rows, matched record by record (#393)', () => {
    const E = 946684800;
    const at = (sec) => new Date((sec + E) * 1000);
    // MARP holds one Leather star at second 1000 (boxed in the video page), and nothing else on the line.
    const fresh = () => rowHaves([{ type: 'Invert', dive: '19', at: E + 1000, taxserial: null, comname: 'Leather star' }]);
    test('the record MARP has is found within a second, once', () => {
        const has = fresh();
        expect(has('Invert', { dive: '19', line: '250', observedAt: at(1001), comname: 'Leather star' })).toBe(true);
        // A second Leather star at that moment is a second animal.
        expect(has('Invert', { dive: '19', line: '250', observedAt: at(1001), comname: 'Leather star' })).toBe(false);
    });
    test('the rest of its line is not held back by it', () => {
        const has = fresh();
        expect(has('Invert', { dive: '19', line: '250', observedAt: at(1001), comname: 'Bat star' })).toBe(false);
        expect(has('Invert', { dive: '19', line: '250', observedAt: at(1300), comname: 'Leather star' })).toBe(false);
        expect(has('Habitat', { dive: '19', line: '250', observedAt: at(1000), comname: 'Leather star' })).toBe(false);
    });
});

describe('stereo sizes and the fish they measure', () => {
    test('two fish of a species at one second get one size each, not both on the first', () => {
        const a = { id: 1, count: 1, sizes: 0 }, b = { id: 2, count: 1, sizes: 0 };
        expect([takeSize([a, b]).id, takeSize([a, b]).id]).toEqual([1, 2]);
    });
    test('a count of three takes three sizes before the next fish takes any', () => {
        const a = { id: 1, count: 3, sizes: 0 }, b = { id: 2, count: 1, sizes: 0 };
        expect([1, 2, 3, 4].map(() => takeSize([a, b]).id)).toEqual([1, 1, 1, 2]);
    });
    test('more sizes than fish: the first match takes the extra; no match, no fish', () => {
        const a = { id: 1, count: 1, sizes: 1 }, b = { id: 2, count: 1, sizes: 1 };
        expect(takeSize([a, b]).id).toBe(1);
        expect(takeSize([])).toBeUndefined();
    });
});
