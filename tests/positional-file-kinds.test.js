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
        // A power log with old Mac-style line endings: not one long SM line.
        expect(kindOf('Power_1_2_2030.txt', '2030/01/02 16:00:00 : 0\r2030/01/02 16:00:01 : 875\r2030/01/02 16:00:02 : 876\r'.repeat(20))).toBeNull();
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
