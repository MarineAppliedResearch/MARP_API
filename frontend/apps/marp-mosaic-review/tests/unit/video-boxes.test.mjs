import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxesAt, contentRect, zoomedArea } from '../../src/model/video-boxes.js';

/* A keyframe. `type` matters: a track whose last keyframe is not an `end` is unfinished, and
   its last box is drawn forward until somebody sets one, as the annotation GUI does. */
const box = (t, x, extra = {}) => ({ t, x, y: 0.5, width: 0.1, height: 0.2, subset: '1', type: 'middle', ...extra });
const done = (t, x, extra = {}) => box(t, x, { type: 'end', ...extra });

const anemone = {
  observation_id: 1,
  comname: 'Fish-eating anemone',
  keyframes: [box(10, 0.2, { type: 'start' }), done(12, 0.6)]
};

test('#181: a box between two keyframes is interpolated, not snapped to either', () => {
  const [drawn] = boxesAt([anemone], 11);
  assert.equal(drawn.observation_id, 1);
  assert.ok(Math.abs(drawn.x - 0.4) < 1e-9);
  assert.equal(drawn.comname, 'Fish-eating anemone');
});

test('#181: a keyframe\'s own time draws its own box', () => {
  assert.equal(boxesAt([anemone], 10)[0].x, 0.2);
  assert.equal(boxesAt([anemone], 12)[0].x, 0.6);
});

test('#181: nothing is drawn outside a track\'s span, where the record says nothing', () => {
  assert.deepEqual(boxesAt([anemone], 9.9), []);
  assert.deepEqual(boxesAt([anemone], 12.1), []);
});

test('#181: a track with no end keyframe keeps drawing its last box forward (2026-10-14)', () => {
  // What the annotation GUI does while an annotation is being made, and what makes a box just
  // added editable on the next frame: before this it vanished there and could not be moved or
  // ended at all.
  const making = { observation_id: 9, comname: 'Rockfish', keyframes: [box(10, 0.2, { type: 'start' })] };
  assert.deepEqual(boxesAt([making], 9.9), [], 'nothing before its start');
  assert.equal(boxesAt([making], 10)[0].x, 0.2);
  const later = boxesAt([making], 40)[0];
  assert.equal(later.x, 0.2, 'the last box held, not interpolated away');
  assert.equal(later.unfinished, true);

  // Setting the end stops it there.
  const ended = { ...making, keyframes: [box(10, 0.2, { type: 'start' }), done(12, 0.6)] };
  assert.deepEqual(boxesAt([ended], 40), []);
});

test('a click with no end shows for about a second around its moment, not to the end of the video (2026-11-23)', () => {
  // The White Sea Pen on Dive 14 line 1890: one keyframe, a dot, never ended.
  const click = { observation_id: 436181, comname: 'White sea pen', keyframes: [box(84, 0.08, { type: 'start', width: 0.001, height: 0.001 })] };
  assert.deepEqual(boxesAt([click], 83.4), [], 'not yet');
  assert.equal(boxesAt([click], 83.6).length, 1, 'just before its moment');
  assert.equal(boxesAt([click], 84).length, 1, 'on its moment');
  assert.equal(boxesAt([click], 84.4).length, 1, 'just after');
  assert.deepEqual(boxesAt([click], 84.6), [], 'gone after about a second');
  assert.deepEqual(boxesAt([click], 421), [], 'and not still there minutes later');

  // A drawn box with no end is still drawn forward: that is a box being made.
  const drawn = { observation_id: 9, comname: 'Rockfish', keyframes: [box(84, 0.2, { type: 'start' })] };
  assert.equal(boxesAt([drawn], 421).length, 1);
});

test('#181: every observation spanning the moment is drawn, each on its own track', () => {
  const rockfish = { observation_id: 2, comname: 'Rockfish', keyframes: [box(11, 0.9, { type: 'start' }), done(14, 0.9)] };
  const split = {
    observation_id: 3,
    comname: 'Two subsets',
    keyframes: [
      box(10, 0.1, { subset: '1', type: 'start' }), done(13, 0.1, { subset: '1' }),
      box(10.5, 0.3, { subset: '2', type: 'start' }), done(12, 0.3, { subset: '2' })
    ]
  };
  const drawn = boxesAt([anemone, rockfish, split], 11);
  // Observation 3 twice: a box per track, which is what a subset is.
  assert.deepEqual(drawn.map((d) => d.observation_id), [1, 2, 3, 3]);
  assert.deepEqual(drawn.filter((d) => d.observation_id === 3).map((d) => d.subset), ['1', '2']);
});

test('#181: keyframes out of order are still read in time order', () => {
  const shuffled = { ...anemone, keyframes: [box(12, 0.6), box(10, 0.2)] };
  assert.ok(Math.abs(boxesAt([shuffled], 11)[0].x - 0.4) < 1e-9);
});

test('#181: a letterboxed picture is centred with bars on the long side', () => {
  // A 16:9 frame in a square box: bars top and bottom.
  assert.deepEqual(contentRect(160, 160, 1920, 1080), { left: 0, top: 35, width: 160, height: 90 });
  // In a wide box: bars left and right.
  assert.deepEqual(contentRect(400, 90, 1920, 1080), { left: 120, top: 0, width: 160, height: 90 });
});

test('#181: an insecure address is named as the reason video cannot play', async () => {
  const { playbackBlocker } = await import('../../src/model/video-boxes.js');
  assert.match(playbackBlocker({ secureContext: false, hasVideoDecoder: false }), /secure address/);
  assert.match(playbackBlocker({ secureContext: true, hasVideoDecoder: false }), /WebCodecs/);
  assert.equal(playbackBlocker({ secureContext: true, hasVideoDecoder: true }), null);
});

test('#181: a desktop keeps the player cache settings it came with; anything else is held small', async () => {
  const { cacheBudgets } = await import('../../src/model/video-boxes.js');
  assert.equal(cacheBudgets({ desktop: true }), null);
  assert.deepEqual(cacheBudgets({ desktop: false }), { rawGiB: 0.125, decodedGiB: 0.25 });
});

test('#181 a phone opens a 720p transcode; a desktop keeps the original file', async () => {
  const { openingQuality } = await import('../../src/model/video-boxes.js');
  assert.equal(openingQuality({ desktop: true }), null);
  // The name is what the player's quality menu matches on, so it must be one of its tiers.
  assert.deepEqual(openingQuality({ desktop: false }),
    { name: '720p, 4 Mbps', maxStreamingBitrate: 4_000_000, maxWidth: 1280, maxHeight: 720 });
});

test('#181 the picture time is the decoded frame\'s own timestamp when there is one', async () => {
  const { pictureTime } = await import('../../src/model/video-boxes.js');
  // Measured on a transcode ten minutes into 20260611_161158_Fwd: the grid said 600, the
  // frame and the burned-in dive clock said 594.
  assert.equal(pictureTime({ mediaTime: 599.993, rawFrameTime: 594.08 }), 594.08);
  assert.equal(pictureTime({ mediaTime: 12.5, rawFrameTime: NaN }), 12.5);
  assert.equal(pictureTime({ mediaTime: 12.5 }), 12.5);
});


test('#181 the first seek is one frame short of the moment, so the player paints and reports', async () => {
  const { firstSeekTarget } = await import('../../src/model/video-boxes.js');
  assert.ok(Math.abs(firstSeekTarget(267.2, 25) - 267.16) < 1e-9);
  // At the very start there is no frame before it, so it goes one after -- the frame after the
  // one the moment is in: 0.02 s is in frame 0, so frame 1 at 0.04 s (it was 0.06 s, a moment
  // plus a frame, before moments were put on their frame on 2026-11-20).
  assert.ok(Math.abs(firstSeekTarget(0.02, 25) - 0.04) < 1e-9);
});

test('#181: a box drawn at 25 on a 29.97 video is drawn on the picture it was made on', async () => {
  const { trackTolerance } = await import('../../src/model/video-boxes.js');
  // Drawn on the picture at 12.5792 s; stored as 25-frame 314, which is 12.56 s -- 19 ms early.
  // Just *before* its own time is where the tolerance decides: the picture at 12.5792 is the
  // one the box was drawn on, and a 25-frame stores it as 12.56. Ended here, so the forward
  // rule above cannot be what draws it.
  const added = { observation_id: 1, comname: 'x', keyframes: [{ keyframe_id: 1, subset: '1', type: 'end', t: 12.56, x: 0.5, y: 0.5, width: 0.1, height: 0.1 }] };
  assert.equal(boxesAt([added], 12.5792).length, 0, 'with no tolerance the box vanished');
  assert.equal(boxesAt([added], 12.5792, trackTolerance(29.97)).length, 1);
  // Between keyframes it interpolates as before, and past the last within the tolerance it is the last box.
  const track = { observation_id: 2, comname: 'y', keyframes: [
    { keyframe_id: 2, subset: '1', type: 'start', t: 10, x: 0.2, y: 0.5, width: 0.1, height: 0.1 },
    { keyframe_id: 3, subset: '1', type: 'end', t: 12, x: 0.6, y: 0.5, width: 0.1, height: 0.1 }] };
  assert.ok(Math.abs(boxesAt([track], 11, trackTolerance(29.97))[0].x - 0.4) < 1e-9);
  assert.equal(boxesAt([track], 12.015, trackTolerance(29.97))[0].x, 0.6);
});

test('a moment a millisecond short of a frame opens on that frame and steps back from it, so the step paints', async () => {
  const { firstSeekTarget, frameTime } = await import('../../src/model/video-boxes.js');
  // 1027.599 s is recorded in milliseconds; the frame it is in starts at 1027.56 s.
  assert.ok(Math.abs(frameTime(1027.599, 25) - 1027.56) < 1e-9);
  assert.ok(Math.abs(frameTime(1027.6, 25) - 1027.6) < 1e-9, 'on a frame already: itself');
  // The step back is a whole frame before that frame, never the frame already shown.
  assert.ok(Math.abs(firstSeekTarget(1027.599, 25) - 1027.52) < 1e-9);
  assert.ok(Math.abs(firstSeekTarget(1027.6, 25) - 1027.56) < 1e-9);
});

test('zoomed in, the picture\'s rectangle is where the player puts it (marp-video-player#44)', () => {
  // A 1600x900 picture letterboxed in a 1600x1000 element, zoomed 2x about the element's centre.
  const whole = contentRect(1600, 1000, 1600, 900);
  assert.deepEqual(whole, { left: 0, top: 50, width: 1600, height: 900 });
  const zoom = { scale: 2, x: -0.5, y: -0.5 };
  assert.deepEqual(zoomedArea(whole, zoom, 1600, 1000), { left: -800, top: -400, width: 3200, height: 1800 });
  // The picture's centre stays at the element's centre.
  const zoomed = zoomedArea(whole, zoom, 1600, 1000);
  assert.equal(zoomed.left + zoomed.width / 2, 800);
  assert.equal(zoomed.top + zoomed.height / 2, 500);
});

test('no zoom, or a player too old to report one, leaves the rectangle alone', () => {
  const whole = { left: 10, top: 20, width: 300, height: 200 };
  assert.deepEqual(zoomedArea(whole, { scale: 1, x: 0, y: 0 }, 320, 240), whole);
  assert.deepEqual(zoomedArea(whole, null, 320, 240), whole);
});
