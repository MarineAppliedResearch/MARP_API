/**
 * The video page's pure rules (#181): keyframe windows around the playhead, which
 * observations a window needs, and the colour a species is drawn in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WINDOW_SECONDS, windowsAround, windowRange, observationsIn, windowsToDrop, speciesColour, reviewColour, withSession,
  sessionLine, anchorAfter
} from '../../src/model/video-review.js';

test('after the opened observation is deleted, the page anchors on the nearest in its session, else in the video (2026-11-23)', () => {
  const kept = [
    { observation_id: 1, session_id: 9, start_s: 100 },
    { observation_id: 2, session_id: 4377, start_s: 10 },
    { observation_id: 3, session_id: 4377, start_s: 80 }
  ];
  assert.equal(anchorAfter(kept, 4377, 95), 3, 'same session, nearest in time, over a nearer one elsewhere');
  assert.equal(anchorAfter(kept.filter((o) => o.session_id === 9), 4377, 95), 1, 'none left in the session: the nearest in the video');
  assert.equal(anchorAfter([], 4377, 95), null);
});

test('#337: a reviewed box is green, a flagged one amber, an undecided one keeps its species colour', () => {
  assert.equal(reviewColour('reviewed'), '#a7ec35');
  assert.equal(reviewColour('flagged'), '#f6c453');
  assert.equal(reviewColour(null), null);
  assert.equal(reviewColour(undefined), null);
});

test('#181: the windows held are the playhead\'s own, the next, and the one before', () => {
  assert.equal(WINDOW_SECONDS, 20);
  assert.deepEqual(windowsAround(267), [13, 14, 12]);
  // At the start there is nothing before.
  assert.deepEqual(windowsAround(5), [0, 1]);
  assert.deepEqual(windowRange(13), { from: 260, to: 280 });
});

test('#181: a window needs every observation whose span reaches into it, even one with no keyframe inside', () => {
  const rows = [
    { observation_id: 3, start_s: 250, end_s: 262 },   // ends inside
    { observation_id: 1, start_s: 100, end_s: 900 },   // spans the whole window
    { observation_id: 2, start_s: 279, end_s: 300 },   // starts inside
    { observation_id: 4, start_s: 280, end_s: 290 },   // starts at the window's end: not in it
    { observation_id: 5, start_s: 200, end_s: 259.9 }  // ends before it
  ];
  assert.deepEqual(observationsIn(rows, { from: 260, to: 280 }), [1, 2, 3]);
});

test('#181: windows the playhead has moved away from are let go', () => {
  assert.deepEqual(windowsToDrop([10, 11, 12, 13, 14], windowsAround(267)), [10, 11]);
});

test('#181: a species is the annotation GUI\'s colour, checked against its own C#', () => {
  // From the GUI's speciesColor, run verbatim in .NET on 2026-10-05.
  assert.equal(speciesColour('Red sea star'), 'rgb(71, 124, 225)');
  assert.equal(speciesColour('Cookie star'), 'rgb(85, 71, 225)');
  assert.equal(speciesColour('Rockfish'), 'rgb(71, 225, 133)');
  assert.equal(speciesColour('  Plumose Anemone '), 'rgb(225, 180, 71)');
  assert.equal(speciesColour('Bat Star'), 'rgb(71, 91, 225)');
  assert.equal(speciesColour('Sunflower star'), 'rgb(155, 71, 225)');
  assert.equal(speciesColour(''), 'rgb(255, 255, 255)');
  assert.equal(speciesColour(null), 'rgb(255, 255, 255)');
});

test('#287 A7: on a habitat video the boxes are the whole session, the same stretches as the timeline', () => {
  const matched = [{ observation_id: 5, review_decision: null }, { observation_id: 9, comname: 'Sea star' }];
  const habitat = { stretches: [
    { observation_id: 3, review_decision: 'reviewed' },
    { observation_id: 5, review_decision: null }
  ] };
  const drawn = withSession(matched, habitat);
  assert.deepEqual(drawn.map((row) => row.observation_id), [3, 5, 9],
    'the reviewed stretch the default filter hides, the matched one once, and the rest of the video as the filter has it');
  assert.equal(drawn[1], matched[0], 'a stretch the query matched keeps its own row');
  assert.deepEqual(withSession(matched, null), matched, 'not a habitat video: the query alone');
});

test('#372: the video page names its session by dive, line and id, whichever way the dive was recorded', () => {
  assert.equal(sessionLine({ session_id: 4377, dive: 'Dive 2', line: '370' }), 'Dive 2 · line 370 · session 4377');
  assert.equal(sessionLine({ session_id: 4297, dive: '21', line: '620' }), 'Dive 21 · line 620 · session 4297');
  assert.equal(sessionLine({ session_id: 9, dive: null, line: '' }), 'session 9');
  assert.equal(sessionLine(undefined), '');
  // The project leads, when the session names one (#415).
  assert.equal(sessionLine({ session_id: 28133, project_name: 'CAMPA 2021', dive: '130', line: '1300' }), 'CAMPA 2021 · Dive 130 · line 1300 · session 28133');
});
