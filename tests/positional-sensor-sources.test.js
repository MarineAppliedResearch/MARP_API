/**
 * Which sensor readings a dive is processed with (#405, 2026-12-23).
 *
 * A dive processed from its SM file takes depth, heading and the other sensors from the OSD files,
 * and from Hypack only for seconds no OSD file has: a day whose OSD file was not recorded. Hypack
 * logs the same OSD sentences, so this is what the biologists did by hand. Made-up readings (R18).
 */

'use strict';

const { sensorsFor } = require('../service/positional.service');

const T = Date.UTC(2030, 0, 2, 16, 0, 0);
const reading = (fileKind, sec, depth, kind = 'sensors') => ({ file_kind: fileKind, reading_kind: kind, stamped_at: new Date(T + sec * 1000), depth_m: depth });

test('from SM: the OSD files, and Hypack only where they have nothing', () => {
    const readings = [reading('osd', 0, 10), reading('osd', 1, 11), reading('hypack', 1, 99), reading('hypack', 2, 12), reading('hypack', 3, 13), reading('sm', 2, null, 'position')];
    expect(sensorsFor('sm_osd', readings).map((r) => [r.file_kind, r.depth_m])).toEqual([['osd', 10], ['osd', 11], ['hypack', 12], ['hypack', 13]]);
});

test('from SM with every second in an OSD file: Hypack is not used at all', () => {
    const readings = [reading('osd', 0, 10), reading('osd', 1, 11), reading('hypack', 0, 98), reading('hypack', 1, 99)];
    expect(sensorsFor('sm_osd', readings).map((r) => r.file_kind)).toEqual(['osd', 'osd']);
});

test('from Hypack: Hypack and the OSD files, as before', () => {
    const readings = [reading('osd', 0, 10), reading('hypack', 1, 12), reading('sm', 1, null, 'position')];
    expect(sensorsFor('hypack', readings).map((r) => r.file_kind)).toEqual(['osd', 'hypack']);
});
