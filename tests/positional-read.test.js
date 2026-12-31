/**
 * Reading raw ROV files with a biologist's column mapping (#405, R2, R6, R7).
 *
 * Every line here is made up in the formats the Beagle writes; no survey data is in this file
 * (R18). Pure functions only; nothing here touches the database.
 */

'use strict';

const {
    stamp, layoutProblems, readText, readHypackText, numberedFields, DEFAULT_HEADER_CONFIG, layoutFromHeaderConfig,
} = require('../service/positional-read');

// An SM layout with 18 fields: date, dive, time, line, X, Y, then twelve not used.
const SM18 = { separator: 'spaces', fieldCount: 18, fields: { date: 1, dive: 2, time: 3, x: 5, y: 6 } };
// An OSD layout with CTD fields after the date; temperature is the CTD's (field 15).
const OSD21 = {
    separator: 'comma', lineStartsWith: '$PDOEC', fieldCount: 21,
    fields: {
        time: 2, depth_m: 3, heading: 4, forward_range_m: 6, pitch: 7, roll: 8, camera_tilt: 9,
        altitude_m: 13, date: 14, temperature: 15, conductivity: 16, total_dissolved_solids: 17,
        salinity: 18, specific_gravity: 19, dissolved_oxygen: 20, o2_saturation: 21,
    },
};
const smLine = (time, x, y, line = '300') => `01/02/2030 7 ${time} ${line} ${x} ${y} 90.00 40.10 1.20 0.50 0.0000 3600.0000 12000.0000 500010.00 4000020.00 12.30 6 2`;
const osdLine = (time) => `$PDOEC,${time},45.5,180,9.5,2.1,1,-3,-10,0,0,2.1,1.4,1/2/2030,11.25,41000,22000,26.5,1.02,5.5,60.1`;

describe('the clock as the files stamp it', () => {
    test('month/day/year and year/month/day read as the same moment, in UTC', () => {
        expect(stamp('01/02/2030', '16:47:14').toISOString()).toBe('2030-01-02T16:47:14.000Z');
        expect(stamp('2030/1/2', '16:47:14').toISOString()).toBe('2030-01-02T16:47:14.000Z');
    });
    test('milliseconds are kept, not rounded to the second', () => {
        expect(stamp('1/2/2030', '16:47:14.746').toISOString()).toBe('2030-01-02T16:47:14.746Z');
    });
    test("Access's 12/30/1899 prefix on a time is dropped", () => {
        expect(stamp('1/2/2030', '12/30/1899 16:47:14').toISOString()).toBe('2030-01-02T16:47:14.000Z');
    });
    test('an impossible date or time is refused, not rolled over', () => {
        expect(stamp('2/30/2030', '10:00:00')).toBeNull();
        expect(stamp('1/2/2030', '25:00:00')).toBeNull();
        expect(stamp('', '10:00:00')).toBeNull();
    });
});

describe('a column mapping a biologist sets', () => {
    test('a usable mapping has no problems', () => {
        expect(layoutProblems(SM18, 'position')).toEqual([]);
        expect(layoutProblems(OSD21, 'sensors')).toEqual([]);
    });
    test('a position mapping must say where the time, X and Y are', () => {
        const p = layoutProblems({ separator: 'spaces', fields: { date: 1 } }, 'position');
        expect(p).toEqual(expect.arrayContaining([
            'Say which field is the time.', 'Say which field is the X (easting).', 'Say which field is the Y (northing).',
        ]));
    });
    test('one field used twice, or past the end of the line, is caught', () => {
        const p = layoutProblems({ ...SM18, fields: { ...SM18.fields, y: 5, depth_m: 19 } }, 'position');
        expect(p).toContain('Field 5 is used for both X (easting) and Y (northing).');
        expect(p).toContain('Depth is field 19, but lines have only 18 fields.');
    });
    test('the separator has to be chosen', () => {
        expect(layoutProblems({ fields: SM18.fields }, 'position'))
            .toContain('Choose whether fields are separated by commas or by spaces.');
    });
    test('a sample line is shown with its fields numbered from 1', () => {
        expect(numberedFields('1/2/2030 7 16:47:14.746', 'spaces')).toEqual([
            { number: 1, value: '1/2/2030' }, { number: 2, value: '7' }, { number: 3, value: '16:47:14.746' },
        ]);
    });
});

describe('an SM file', () => {
    test('each line becomes a position reading, as recorded, with its line number', () => {
        const { readings, problems } = readText('sm', `${smLine('16:47:14.746', '500000.25', '4000000.50')}\n`, SM18);
        expect(problems).toEqual([]);
        expect(readings).toEqual([{
            reading_kind: 'position', stamped_at: new Date('2030-01-02T16:47:14.746Z'),
            dive: '7', x: 500000.25, y: 4000000.5, line_number: 1,
        }]);
    });
    test('a line one field short (an empty field) is reported, not read into the wrong columns', () => {
        const short = smLine('16:47:15.746', '500000.25', '4000000.50').replace(' 300 ', ' ');
        const text = [smLine('16:47:14.746', '1', '2'), short, short].join('\n');
        const { readings, problems } = readText('sm', text, SM18);
        expect(readings).toHaveLength(1);
        expect(problems).toEqual(['2 lines have 17 fields; this mapping expects 18 (lines 2, 3).']);
    });
    test('a mapping that cannot be used reads nothing and says why', () => {
        const { readings, problems } = readText('sm', smLine('16:47:14', '1', '2'), { separator: 'spaces', fields: {} });
        expect(readings).toEqual([]);
        expect(problems[0]).toBe('Say which field is the date.');
    });
});

describe('an OSD file', () => {
    test('a $PDOEC line becomes a sensor reading, CTD fields included', () => {
        const { readings } = readText('osd', osdLine('16:47:14'), OSD21);
        expect(readings[0]).toMatchObject({
            reading_kind: 'sensors', stamped_at: new Date('2030-01-02T16:47:14.000Z'), depth_m: 45.5, heading: 180,
            forward_range_m: 2.1, altitude_m: 1.4, temperature: 11.25, dissolved_oxygen: 5.5, o2_saturation: 60.1,
        });
    });
    test('lines that are not $PDOEC are skipped, not reported', () => {
        const { readings, problems, skipped } = readText('osd', ['header text', '', osdLine('16:47:14')].join('\n'), OSD21);
        expect(readings).toHaveLength(1);
        expect(problems).toEqual([]);
        expect(skipped).toBe(2);
    });
    test('a value that is not a number is reported with its line', () => {
        const { problems } = readText('osd', osdLine('16:47:14').replace(',45.5,', ',4x.5,'), OSD21);
        expect(problems).toEqual(['1 line has "…" where Depth should be a number (line 1).']);
    });
});

describe('a Hypack raw file', () => {
    const OSD13 = {
        fieldCount: 14,
        fields: { time: 2, depth_m: 3, heading: 4, temperature: 5, forward_range_m: 6, pitch: 7, roll: 8, camera_tilt: 9, altitude_m: 13, date: 14 },
    };
    const text = [
        'FTP NEW 2',
        'TND 23:59:50 01/02/2030 0',
        'DEV 1 4 "ROV tracking" 8',
        'POS 0 86395.100 500100.000 4000100.000',
        'POS 1 86395.200 500000.500 4000000.250',
        'MSG 2 86396.000 $PDOEC,23:59:56,45.5,180,9.5,2.1,1,-3,-10,0,0,2.1,1.4,1/2/2030',
        'GYR 3 86396.100 180.100',
        'POS 1 3.400 500001.000 4000001.000',
    ].join('\n');

    test("only the ROV's device is read, timed from the file's date", () => {
        const { readings } = readHypackText(text, { rovDevice: 1 });
        expect(readings.map((r) => [r.line_number, r.x])).toEqual([[5, 500000.5], [8, 500001]]);
        expect(readings[0].stamped_at.toISOString()).toBe('2030-01-02T23:59:55.200Z');
    });
    test("when Hypack's clock wraps past midnight the fix moves to the next day", () => {
        const { readings } = readHypackText(text, { rovDevice: 1 });
        expect(readings[1].stamped_at.toISOString()).toBe('2030-01-03T00:00:03.400Z');
    });
    test('the OSD sentences are read too, when a mapping for them is given', () => {
        const { readings } = readHypackText(text, { rovDevice: 1, osd: OSD13 });
        const sensors = readings.filter((r) => r.reading_kind === 'sensors');
        expect(sensors).toHaveLength(1);
        expect(sensors[0]).toMatchObject({ line_number: 6, depth_m: 45.5, stamped_at: new Date('2030-01-02T23:59:56.000Z') });
    });
    test('a fix before the date line is reported', () => {
        const { problems } = readHypackText('POS 1 10.0 1 2\nTND 00:00:00 01/02/2030 0', { rovDevice: 1 });
        expect(problems).toEqual(["1 line comes before the file's date line (TND) (line 1)."]);
    });
    test('without a device number nothing is read', () => {
        expect(readHypackText(text, {}).problems).toEqual(["Say which Hypack device number is the ROV's tracking system."]);
    });
});

describe("a 5.8 header config file as the starting mapping", () => {
    test("5.8's own OSD header becomes a usable mapping, NA fields left out", () => {
        const { layout, notes } = layoutFromHeaderConfig(DEFAULT_HEADER_CONFIG.osd, 'osd');
        expect(notes).toEqual([]);
        expect(layout).toEqual({
            separator: 'comma', lineStartsWith: '$PDOEC', fieldCount: 14,
            fields: {
                time: 2, depth_m: 3, heading: 4, temperature: 5, forward_range_m: 6, pitch: 7, roll: 8,
                camera_tilt: 9, altitude_m: 13, date: 14,
            },
        });
        expect(layoutProblems(layout, 'sensors')).toEqual([]);
    });
    test("5.8's own SM header becomes a usable mapping, read on spaces", () => {
        const { layout } = layoutFromHeaderConfig(DEFAULT_HEADER_CONFIG.sm, 'sm');
        expect(layout).toEqual({ separator: 'spaces', fieldCount: 21, fields: { date: 1, dive: 3, time: 4, x: 7, y: 8 } });
        expect(layoutProblems(layout, 'position')).toEqual([]);
    });
    test("a cruise's own header, with the CTD fields after the date, maps them too", () => {
        const header = 'NA1,TC,Depth,Heading,NA5,Forward_Range,Pitch,Roll,Tilt,NA2,NA3,NA4,Down_Range,Date,Temperature,Conductivity,TDS,Salinity,SpecificGravity,DO,O2Saturation';
        const { layout } = layoutFromHeaderConfig(header, 'osd');
        expect(layout.fields).toMatchObject({ temperature: 15, conductivity: 16, total_dissolved_solids: 17, dissolved_oxygen: 20, o2_saturation: 21 });
        expect(readText('osd', osdLine('16:47:14'), layout).readings[0].temperature).toBe(11.25);
    });
    test('a name MARP does not keep is left out and said so, not guessed at', () => {
        const { layout, notes } = layoutFromHeaderConfig('Date Dive Time X Y Project', 'sm');
        expect(layout.fields).toEqual({ date: 1, dive: 2, time: 3, x: 4, y: 5 });
        expect(notes).toEqual(['"Project" (field 6) is not a reading MARP keeps, so it is left out.']);
    });
});
