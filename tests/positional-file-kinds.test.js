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
            .rejects.toThrow('notes.docx is not an SM, OSD or Hypack raw file, so it was left out.');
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
