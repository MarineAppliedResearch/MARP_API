import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clockAt, clockLine, positionText, readingOffered, readingBody, timeText } from '../../src/model/video-clock.js';

const unset = { recorded_start: null, start_source: null, suggested_start: '2021-06-14T16:40:41.000Z' };
const set = { recorded_start: '2021-06-14T16:40:46.000Z', start_source: 'synced', suggested_start: '2021-06-14T16:40:41.000Z' };

test('#76: a video with no clock says its times are positions, not clock times', () => {
  assert.deepEqual(clockLine(unset), { text: 'No clock set: times are positions in the video', unset: true });
  assert.equal(clockLine(null).unset, true);
});

test('#76: a set clock says when the recording started, in UTC, and how it was learned', () => {
  assert.deepEqual(clockLine(set), { text: 'Recording started 2021-06-14 16:40:46 UTC (read off the picture)', unset: false });
});

test('#76: a position is sent as hh:mm:ss.fff', () => {
  assert.equal(positionText(298.04), '00:04:58.040');
  assert.equal(positionText(7200), '02:00:00.000');
});

test('#76: the box offers the set clock\'s time at the picture, else the file name\'s, else nothing', () => {
  assert.equal(readingOffered(set, 60.4), '2021-06-14T16:41:46.400');
  assert.equal(readingOffered(unset, 60.4), '2021-06-14T16:41:41.400');
  assert.equal(readingOffered({ recorded_start: null, suggested_start: null }, 60.4), '');
});

test('#76: the file name\'s reading left as offered is accepting it; anything else is read off the picture', () => {
  assert.deepEqual(readingBody('2021-06-14T16:41:41.400', 60.4, unset),
    { clock: '2021-06-14T16:41:41.400Z', at_media_position: '00:01:00.400', source: 'file-name' });
  assert.equal(readingBody('2021-06-14T16:41:45', 60.4, unset).source, 'synced');
  // With a clock already set, a reading is always a sync, even if it agrees with the name.
  assert.equal(readingBody('2021-06-14T16:41:41.400', 60.4, set).source, 'synced');
});

test('#76: nothing typed, or nothing a date, is not a reading', () => {
  assert.equal(readingBody('', 60, unset), null);
  assert.equal(readingBody('yesterday', 60, unset), null);
});

test('#351: the frame on screen has a clock time, the start plus where the picture is', () => {
  assert.equal(clockAt(set, 0), '2021-06-14 16:40:46.000 UTC');
  assert.equal(clockAt(set, 74.6), '2021-06-14 16:42:00.600 UTC', 'to the millisecond, so each frame has its own time');
  assert.equal(clockAt(set, 74.64), '2021-06-14 16:42:00.640 UTC', 'the next frame, 40 ms on');
  assert.equal(clockAt(set, 3600 * 8), '2021-06-15 00:40:46.000 UTC', 'past midnight is the next day');
  assert.equal(clockAt(unset, 10), null, 'no clock, no clock time: a suggested start is not one');
  assert.equal(clockAt(null, 10), null);
  assert.equal(clockAt(set, NaN), null, 'before the video knows where it is');
});

test('#365 #366: a moment is told on the clock to the millisecond, or as its position without one', () => {
  assert.equal(timeText(set, 74.64), '16:42:00.640 UTC');
  assert.equal(timeText(unset, 74.64), positionText(74.64));
  assert.equal(timeText(null, 74.64), positionText(74.64));
});

/* ---- the biologists' walkthrough, 2026-12-30: the clock read as it is burned in ---- */
import { frameClock, readingParts, partsBody } from '../../src/model/video-clock.js';

test('#418: Set clock takes a date, a 24-hour time and the frame, and the frame is worked out with the frame rate', () => {
  const body = partsBody({ date: '2021-06-22', time: '23:35:49', frame: '10' }, 25, 30.04, null);
  assert.equal(body.clock, '2021-06-22T23:35:49.400Z');
  assert.equal(body.at_media_position, '00:00:30.040');
  assert.equal(body.source, 'synced');
  // No AM or PM: 23 is an hour, 24 is not; a frame past the rate is refused.
  assert.equal(partsBody({ date: '2021-06-22', time: '24:00:00', frame: '0' }, 25, 1, null), null);
  assert.equal(partsBody({ date: '2021-06-22', time: '23:00:00', frame: '25' }, 25, 1, null), null);
  assert.equal(partsBody({ date: '', time: '23:00:00', frame: '0' }, 25, 1, null), null);
});

test('#418: the frame of a second counts from 0, as the burned-in clock does, and survives a millisecond either way', () => {
  const clock = { recorded_start: new Date(Date.parse('2021-06-22T23:35:49.400Z') - 30040).toISOString() };
  assert.deepEqual(frameClock(clock, 30.04, 25), { day: '2021-06-22', time: '23:35:49', frame: 10 });
  assert.equal(frameClock(clock, 30.0395, 25).frame, 10);
  assert.equal(frameClock(clock, 30.0405, 25).frame, 10);
  assert.deepEqual(frameClock(clock, 30.64, 25), { day: '2021-06-22', time: '23:35:50', frame: 0 });
  // 29.97: the second's first frame is 0 and its last 29.
  const ntsc = { recorded_start: '2021-06-22T23:35:19.000Z' };
  assert.equal(frameClock(ntsc, 0, 29.97).frame, 0);
  assert.equal(frameClock(ntsc, 29 / 29.97, 29.97).frame, 29);
  assert.equal(frameClock(ntsc, 30 / 29.97, 29.97).time, '23:35:20');
});

test('#418: Set clock offers the clock already there, as its fields', () => {
  const clock = { recorded_start: '2021-06-22T23:35:19.000Z' };
  assert.deepEqual(readingParts(clock, 30.4, 25), { date: '2021-06-22', time: '23:35:49', frame: '10' });
  assert.deepEqual(readingParts(null, 1, 25), { date: '', time: '', frame: '' });
});
