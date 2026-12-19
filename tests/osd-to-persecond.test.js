/**
 * How the Beagle's raw OSD and Hypack SM logs become a per-second CSV (#393).
 *
 * Every line here is from the real 2026-11-09 logs. What goes wrong silently is which
 * seconds are kept -- the logger repeats its last reading for ten hours after the dive,
 * which loads as a ROV parked at 87.6 m -- and which easting is the ROV's rather than
 * the boat's.
 *
 * Pure functions only; nothing here touches the database.
 */

'use strict';

const {
    osdMoment, parseOsdLine, withoutFrozenTail, stretches, videoAt, suspectAttitude, smPositions, readVideos, buildRows,
} = require('../scripts/osd-to-persecond');

const LIVE = [
    '$PDOEC,19:11:33,87.5,94,23.9,0.1,6,11,-30,0,0,0.1,0.0,11/9/2026,0.00,56890,30723,37.86,1.028,8.35,-1,94.1,32.0,347.9',
    '$PDOEC,19:11:34,87.6,94,23.9,0.1,0,4,-41,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.35,-1,94.1,31.2,347.0',
    '$PDOEC,19:11:35,87.6,77,24.0,0.1,-2,2,-43,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.41,-1,77.2,31.6,347.1',
];
const FROZEN = [
    '$PDOEC,19:11:36,87.6,77,24.0,0.1,-2,1,-43,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.41,-1,77.2,31.6,347.1',
    '$PDOEC,19:11:37,87.6,77,24.0,0.1,-2,1,-43,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.41,-1,,,',
    '$PDOEC,19:11:38,87.6,77,24.0,0.1,-2,1,-43,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.41,-1,,,',
    '$PDOEC,19:11:39,87.6,77,24.0,0.1,-2,1,-43,0,0,0.1,0.0,11/9/2026,0.00,56880,30718,37.85,1.028,8.41,-1,,,',
];
const SM_LINE = '11/09/2026 C:\\HYPACK_2020\\projects\\Baja_2026\\Baja_2026.ini 1 17:30:01.118 '
    + 'C:\\HYPACK_2020\\projects\\Baja_2026\\Raw\\0000_1541.RAW 549189.79 2777161.55 180.00 77.50 4.60 1.24 '
    + '2506.5700 11030.7264 549211.32 2777168.40 235.40 10 0.0000 2 0.0000';
const VIDEOS = '\uFEFFfilename,date_time_from_filename,video_length,ocr_dive,ocr_date,ocr_line,notes\n'
    + 'Output video filename.,Recording start date and time parsed from the original filename.,Video duration reported by ffprobe.,,,,COLUMN DESCRIPTIONS\n'
    + '20261109_162645_Fwd.mp4,2026-11-09 16:26:45,6539.947,,,,\n'
    + '20261109_181647_Fwd.mp4,2026-11-09 18:16:47,3428.075,Dive01,2026-11-09,Start Line 2,\n';

const rows = (lines) => lines.map(parseOsdLine);

describe('the Beagle OSD log', () => {
    test('a line is timed by its own date and time, as UTC', () => {
        expect(osdMoment('11/9/2026', '16:26:45').toISOString()).toBe('2026-11-09T16:26:45.000Z');
        expect(parseOsdLine(LIVE[0]).at.toISOString()).toBe('2026-11-09T19:11:33.000Z');
        expect(parseOsdLine('15:37:00 No communication from power module.')).toBeNull();
    });

    test('the reading the logger goes on repeating after the ROV stops reporting is dropped', () => {
        // The log runs to 05:10 the next morning on one reading; it is not the ROV parked at 87.6 m.
        const kept = withoutFrozenTail(rows([...LIVE, ...FROZEN]));
        // Its last change is 19:11:37, where the three angles go blank; from 19:11:38 on it only repeats.
        expect(kept.map((r) => r.fields[1])).toEqual(['19:11:33', '19:11:34', '19:11:35', '19:11:36', '19:11:37']);
    });

    test('a file that never changes at all is dropped whole', () => {
        // 11_10_2026.txt: eighteen thousand lines of one reading.
        expect(withoutFrozenTail(rows(FROZEN.slice(1)))).toEqual([]);
    });

    test('only stretches that overlap a video are the dive', () => {
        const videos = readVideos(VIDEOS);
        // Five seconds on deck at 13:21, three hours before the first video, are a stretch of their own.
        const deck = rows([
            '$PDOEC,13:21:44,16.6,335,25.0,0.1,-3,4,-44,0,0,0.1,0.0,11/9/2026,0.00,50240,27134,32.92,1.025,10.72,-1,335.1,318.8,307.8',
            '$PDOEC,13:21:45,12.1,335,25.6,0.1,-2,4,-44,0,0,0.1,0.0,11/9/2026,0.00,0.00,0,0.00,1.000,12.02,-1,335.3,318.9,307.9',
        ]);
        const s = stretches([...rows(LIVE), ...deck]);
        expect(s.length).toBe(2);
        expect(s.filter((x) => x.some((r) => videoAt(videos, r.at))).flat().map((r) => r.fields[1]))
            .toEqual(['19:11:33', '19:11:34', '19:11:35']);
    });

    test('an impossible attitude is marked, not changed', () => {
        expect(suspectAttitude('$PDOEC,19:11:30,87.6,97,23.7,0.1,458,778,626'.split(','))).toBe(true);
        expect(suspectAttitude(LIVE[0].split(','))).toBe(false);
    });
});

describe('the Hypack SM log and the videos', () => {
    test("the ROV's position is columns 6-7, not the boat's GPS in 14-15", () => {
        // Hypack's RAW file at 17:30:01: POS 1 (the Trackpoint) 549189.785 2777161.554; POS 0 (GPS) 549210.480 2777168.025.
        const p = smPositions(SM_LINE, '1').get(Date.UTC(2026, 10, 9, 17, 30, 1));
        expect(p).toEqual({ easting: '549189.79', northing: '2777161.55' });
    });

    test("a line logged under Hypack's test, not the dive, is not a position", () => {
        expect(smPositions(SM_LINE.replace('.ini 1 ', '.ini Test '), '1').size).toBe(0);
    });

    test('the video list skips its description row, and a second is placed in its video', () => {
        const videos = readVideos(VIDEOS);
        expect(videos.map((v) => v.file)).toEqual(['20261109_162645_Fwd.mp4', '20261109_181647_Fwd.mp4']);
        expect(videoAt(videos, new Date('2026-11-09T17:30:01Z'))).toEqual({ file: '20261109_162645_Fwd.mp4', second: 3796 });
        expect(videoAt(videos, new Date('2026-11-09T18:16:00Z'))).toBeNull();
    });
});

describe('a row of the CSV', () => {
    test('names each reading as the import reads it, from the field the scripts give it', () => {
        const line = '$PDOEC,17:30:01,77.7,151,26.5,6.7,0,8,-42,0,0,6.7,1.4,11/9/2026,0.00,59390,32071,39.75,1.030,10.36,-1,151.3,146.7,215.9';
        const [r] = buildRows([{ name: '11_9_2026.txt', text: `${line}\n${line.replace('17:30:01', '17:30:02').replace('77.7', '77.8')}` }],
            smPositions(SM_LINE, '1'), readVideos(VIDEOS), 'Dive01');
        expect(r).toEqual({
            dive: 'Dive01', osd_datetime: '2026-11-09 17:30:01', video_file: '20261109_162645_Fwd.mp4', video_second: 3796,
            easting: '549189.79', northing: '2777161.55',
            depth_m: '77.7', heading_deg: '151', water_temp_c: '26.5', forward_range_m: '6.7',
            pitch_deg: '0', roll_deg: '8', camera_angle_deg: '-42', altitude_m: '1.4',
            conductivity: '59390', total_dissolved_solids: '32071', salinity: '39.75', specific_gravity: '1.030',
            dissolved_oxygen: '10.36', suspect: 'false', source_file: '11_9_2026.txt', source_line: 1,
        });
    });
});
