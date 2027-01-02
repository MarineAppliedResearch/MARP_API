/**
 * Raw files recognised by what is in them (#405, 2026-12-23), so a biologist can drop in files or
 * whole folders and MARP sorts out what is what, leaving anything else out. Made-up contents (R18).
 */

'use strict';

const db = require('../model');
const storage = require('../service/positional-storage.service');
const service = require('../service/positional.service');
const { kindOf } = require('../service/positional-read');

afterEach(() => jest.restoreAllMocks());

const SM = '01/02/2030 C:\\HYPACK\\x.ini 1 16:00:00.000 _ 400000.00 4000000.00 0.00 0.10 0.68 3600.0000 12000.0000\r\n'.repeat(5);
const OSD = 'some preamble\r\n$PDOEC,16:00:00,30.1,120,11.0,2.5,-1,-6,-40,0,0,0,1.2,1/2/2030\r\n'.repeat(3);
const HYPACK = 'FTP NEW 2\r\nVER 20.2.0.0\r\nINF "" "" "A cruise" "" 0 0 0\r\nDEV 1 4 "Tracking" 8\r\nPOS 1 57600.000 400000.0 4000000.0\r\n';

describe('what kind of raw file this is', () => {
    test('SM, OSD and Hypack are told apart by their contents, whatever their names', () => {
        expect(kindOf('Dive1.out', SM)).toBe('sm');
        expect(kindOf('renamed.txt', SM)).toBe('sm');
        expect(kindOf('1_2_2030.txt', OSD)).toBe('osd');
        expect(kindOf('0000_1600.RAW', HYPACK)).toBe('hypack');
        expect(kindOf('copy of hypack', HYPACK)).toBe('hypack');
    });

    test('anything else is none of them, and an empty file only counts as an empty SM file', () => {
        expect(kindOf('notes.txt', 'Dive 1 went well.\r\nCamera fogged on line 2.')).toBeNull();
        expect(kindOf('setup.ini', '[HYPACK]\r\nDevice=1')).toBeNull();
        expect(kindOf('log.csv', 'Dive,Line,Start\r\n1,100,16:00:00')).toBeNull();
        expect(kindOf('blank.txt', '')).toBeNull();
        // A power log with old Mac-style line endings: a power log, not one long SM line.
        expect(kindOf('Power_1_2_2030.txt', '2030/01/02 16:00:00 : 0\r2030/01/02 16:00:01 : 875\r2030/01/02 16:00:02 : 876\r'.repeat(20))).toBe('power');
        expect(kindOf('Dive4b.out', '')).toBe('sm');
    });
});

describe('uploading a file that is not a raw file', () => {
    test('it is left out with its name, and nothing is stored', async () => {
        const sqls = [];
        jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql) => {
            sqls.push(sql);
            if (/FROM projects/.test(sql)) return [{ id: 7, name: 'Made-up cruise' }];
            return [];
        });
        const keep = jest.spyOn(storage, 'keep');
        await expect(service.addFile(7, { name: 'notes.docx', buffer: Buffer.from('not a raw file at all') }, 1))
            .rejects.toThrow('notes.docx is not an SM, OSD, Hypack raw, CTD or Bridge project file, so it was left out.');
        expect(keep).not.toHaveBeenCalled();
        expect(sqls.some((s) => /INSERT/.test(s))).toBe(false);
    });
});

describe('power and error logs', () => {
    const { readPowerText, readErrorText } = require('../service/positional-read');

    test('power records written with no line breaks are each read, with their volts', () => {
        const text = '2030/01/02 16:00:00 : 02030/01/02 16:00:01 : 8752030/01/02 16:00:02 : 876';
        expect(kindOf('Power_1_2_2030.txt', text)).toBe('power');
        const r = readPowerText(text);
        expect(r.readings.map((x) => [x.stamped_at.toISOString().slice(11, 19), x.power_v])).toEqual([['16:00:00', 0], ['16:00:01', 875], ['16:00:02', 876]]);
    });

    test("an error log takes its day from its name, rolls past midnight, and an empty one is kept", () => {
        const text = '23:59:58 No communication from power module.\r\n00:00:03 Thruster fault.\r\n';
        expect(kindOf('Error_1_2_2030.txt', text)).toBe('errors');
        expect(kindOf('Error_1_3_2030.txt', '')).toBe('errors');
        expect(readErrorText(text, 'Error_1_2_2030.txt').readings.map((x) => [x.stamped_at.toISOString(), x.message]))
            .toEqual([['2030-01-02T23:59:58.000Z', 'No communication from power module.'], ['2030-01-03T00:00:03.000Z', 'Thruster fault.']]);
    });
});

describe('an SM file whose lines start with a stray dot', () => {
    const { fieldsOf } = require('../service/positional-read');
    test('is still an SM file, and its first field is the date without the dot', () => {
        const line = '.06/11/2030 6 15:48:56.753 4 0.00 0.00 155.00 0.40 0.10 0.00 0.0175 0000.0000 00000.0000 730667.00 3814000.00 12.00 9 2';
        expect(kindOf('Dive06.out', `${line}\n${line}\n`)).toBe('sm');
        expect(fieldsOf(line, 'spaces')[0]).toBe('06/11/2030');
        expect(fieldsOf('.5 is a value', 'comma')[0]).toBe('.5 is a value'); // only space-separated lines lose it
    });
});

describe('SM files of older cruises', () => {
    const { smShape, readText, layoutFromHeaderConfig, DEFAULT_HEADER_CONFIG, smHeaderFor, readCtdText } = require('../service/positional-read');
    const rest = ['400000.25', '4000000.50', '90.00', '40.10', '1.20', '0.50', '3600.0000', '12000.0000', '400010.00', '4000020.00', '12.30', '9', '1', '0.00', '0.00'];
    // A project folder with a space in its name, and a second line with no Hypack file: as Hypack 2013 wrote them.
    const COMMA = [['01/02/2030', 'D:\\HYPACK 2013\\x.ini', '7', '16:00:00.241', 'D:\\HYPACK 2013\\Raw\\100.RAW', '100', ...rest], ['01/02/2030', 'D:\\HYPACK 2013\\x.ini', '7', '16:00:01.241', ' ', '100', ...rest]].map((f) => f.join(',')).join('\r\n');
    const LINE_FIRST = ['16:00:00.241', '16:00:01.241'].map((t) => ['1390', '01/02/2030', 'C:\\HYPACK\\x.ini', '7', t, '_', ...rest].join(' ')).join('\r');
    const START = { dive: '7', x: 400000.25, y: 4000000.5, stamped_at: new Date('2030-01-02T16:00:00.241Z'), line_number: 1 };

    test('comma-separated: known for what it is, and read with the usual columns', () => {
        expect(kindOf('7.out', COMMA)).toBe('sm');
        expect(smShape(COMMA)).toEqual({ separator: 'comma', dateField: 1 });
        const { layout } = layoutFromHeaderConfig(DEFAULT_HEADER_CONFIG.sm, 'sm');
        const r = readText('sm', COMMA, { ...layout, separator: 'comma' });
        expect(r.problems).toEqual([]);
        expect(r.readings).toHaveLength(2);
        expect(r.readings[0]).toMatchObject(START);
    });

    test('the line number before the date, and old Mac line endings', () => {
        expect(kindOf('Dive7.out', LINE_FIRST)).toBe('sm');
        expect(kindOf('7sm.out', `\r\n\r\n${LINE_FIRST}`)).toBe('sm'); // PRNS 2009 starts with blank lines
        expect(smShape(LINE_FIRST)).toEqual({ separator: 'spaces', dateField: 2 });
        const r = readText('sm', LINE_FIRST, layoutFromHeaderConfig(smHeaderFor(LINE_FIRST, 21), 'sm').layout);
        expect(r.problems).toEqual([]);
        expect(r.readings).toHaveLength(2);
        expect(r.readings[0]).toMatchObject(START);
    });

    test('the starting mapping names the ship and the rest; the 2009-2012 files have the GPS mode first', () => {
        const read = (text, separator) => readText('sm', text, { ...layoutFromHeaderConfig(smHeaderFor(text, 21), 'sm').layout, separator }).readings[0];
        const all = { heading: 90, depth_m: 40.1, forward_range_m: 1.2, speed: 0.5, ship_x: 400010, ship_y: 4000020, ship_heading: 12.3 };
        expect(read(COMMA, 'comma')).toMatchObject({ ...START, ...all, hypack_line: '100', ship_satellites: 9, ship_gps_mode: 1 });
        expect(read(LINE_FIRST, 'spaces')).toMatchObject({ ...START, ...all, hypack_line: '1390', ship_satellites: 1, ship_gps_mode: 9 });
    });

    test("a converted CTD file is placed by its start time, and a raw one or one with no time is not", () => {
        const names = ['tv290C: Temperature [ITS-90, deg C]', 'prdM: Pressure, Strain Gauge [db]', 'sbeox0PS: Oxygen, SBE 43 [% saturation]', 'timeS: Time, Elapsed [seconds]', 'flag:  0.000e+00'];
        const head = (zone) => ['* Sea-Bird SBE 19plus V2 Data File:', ...names.map((n, i) => `# name ${i} = ${n}`), '# interval = seconds: 0.25', `# start_time = Jan 02 2030 16:00:00 [${zone}, header]`, '# bad_flag = -9.990e-29', '*END*'].join('\r\n');
        const file = `${head('System UTC')}\r\n  11.5  40.2  95.5  0.000  0.000e+00\r\n  11.6  -9.990e-29  95.6  0.250  0.000e+00\r\n`;
        expect(kindOf('DIVE7.txt', file)).toBe('ctd');
        const r = readCtdText(file);
        expect(r.problems).toEqual([]);
        expect(r.readings).toMatchObject([{ stamped_at: new Date('2030-01-02T16:00:00Z'), temperature: 11.5, pressure: 40.2, o2_saturation: 95.5 },
            { stamped_at: new Date('2030-01-02T16:00:00.250Z'), temperature: 11.6, pressure: null }]);
        expect(readCtdText(file.replace('System UTC', "Instrument's time stamp")).problems[0]).toMatch('does not say it is UTC');
        expect(kindOf('DIVE7.hex', '* Sea-Bird SBE 19plus V2 Data File:\r\n*END*\r\n041FB818385608192B41398CE3\r\n')).toBeNull();
        const table = 'Time, System [seconds]\tScan Count\tTemperature [ITS-90, deg C]\r\n1893600000\t1\t11.5\r\n';
        expect(kindOf('7.txt', table)).toBe('ctd');
        expect(readCtdText(table).readings).toMatchObject([{ stamped_at: new Date(1893600000000), temperature: 11.5 }]);
        expect(kindOf('7.txt', table.replace('Time, System [seconds]\t', ''))).toBeNull();
    });

    test('a processed CSV with a heading line, and a dive table, are not SM files', () => {
        const row = `01/02/2030,1,16:00:00.369,0.00,0.00,775329833${','.repeat(14)}`;
        expect(kindOf('SM.csv', `Date,Dive,Time,X,Y,Sec${','.repeat(14)}\r\n${row}\r\n${row}\r\n`)).toBeNull();
        expect(kindOf('dives.txt', '7 01/02/2030 16:00:00 17:00:00 SITE-1 good\r\n'.repeat(3))).toBeNull();
    });
});
