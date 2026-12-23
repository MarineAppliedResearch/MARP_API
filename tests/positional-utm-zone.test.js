/**
 * The UTM zone a cruise's own files state (#405, 2026-12-23).
 *
 * Hypack writes its project's projection into every raw file's header, so MARP can say which zone
 * the positions are in rather than relying on someone typing it right. Made-up headers only (R18).
 */

'use strict';

const db = require('../model');
const storage = require('../service/positional-storage.service');
const service = require('../service/positional.service');
const { zoneFromHypackHeader } = require('../service/positional-read');

afterEach(() => jest.restoreAllMocks());

const header = (cm, falseN = 0, scale = 0.9996, falseE = 500000) =>
    `FTP NEW 2\r\nVER 20.2.0.0\r\nELL WGS-84 6378137.000 298.257223563\r\nPRO TME ${cm.toFixed(6)} ${scale.toFixed(6)} 0.000000 0.000000 0.000000 ${falseE.toFixed(4)} ${falseN.toFixed(4)}\r\nTND 16:00:00 01/02/2030 0\r\n`;

describe('the zone in a Hypack header', () => {
    test('a UTM projection gives its zone, from the central meridian', () => {
        expect(zoneFromHypackHeader(header(-123))).toEqual({ zone: 10, south: false, centralMeridian: -123 });
        expect(zoneFromHypackHeader(header(-117))).toEqual({ zone: 11, south: false, centralMeridian: -117 });
        expect(zoneFromHypackHeader(header(-177))).toMatchObject({ zone: 1 });
        expect(zoneFromHypackHeader(header(177))).toMatchObject({ zone: 60 });
    });

    test('a false northing of 10,000 km is the southern hemisphere', () => {
        expect(zoneFromHypackHeader(header(-123, 10000000))).toMatchObject({ zone: 10, south: true });
    });

    test('a projection that is not UTM, or no header, states no zone', () => {
        expect(zoneFromHypackHeader(header(-120.5, 0, 1.0, 2000000))).toBeNull(); // a state plane, say
        expect(zoneFromHypackHeader(header(-122))).toBeNull(); // not a zone's central meridian
        expect(zoneFromHypackHeader('POS 0 54739.000 491538.464 4237881.874')).toBeNull();
    });
});

describe("a cruise's files", () => {
    function files(rows) {
        jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options = {}) => {
            if (/FROM projects/.test(sql)) return [{ id: 7, name: 'Made-up cruise' }];
            if (/kind = 'hypack'/.test(sql)) return rows.map((r) => ({ id: r.id, name: r.name }));
            if (/FROM raw_files WHERE id = :fileId/.test(sql)) {
                const r = rows.find((x) => x.id === options.replacements.fileId);
                return [{ id: r.id, project_id: 7, kind: 'hypack', file_name: r.name, storage_key: `k${r.id}` }];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        });
        jest.spyOn(storage, 'read').mockImplementation(async (key) => Buffer.from(rows.find((r) => `k${r.id}` === key).text, 'latin1'));
    }

    test('agreeing Hypack files give one zone', async () => {
        files([{ id: 101, name: 'a.RAW', text: header(-123) }, { id: 102, name: 'b.RAW', text: header(-123) }, { id: 103, name: 'c.RAW', text: 'no header' }]);
        const h = await service.zoneHints(7);
        expect(h.zone).toBe(10);
        expect(h.files.map((f) => f.file)).toEqual(['a.RAW', 'b.RAW']);
    });

    test('files that disagree give no single zone, and say which they are', async () => {
        files([{ id: 111, name: 'a.RAW', text: header(-123) }, { id: 112, name: 'b.RAW', text: header(-117) }]);
        const h = await service.zoneHints(7);
        expect(h.zone).toBeNull();
        expect(h.zones).toEqual([10, 11]);
    });
});
