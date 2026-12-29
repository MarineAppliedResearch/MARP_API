/**
 * The video page's side panel and ShuttleXpress rules (#415).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { annotationRows, foundBy, isWrite, saveState, infoLines } from '../../src/model/video-panel.js';
import { readReport, jogClicks, ringSpeed, pressed, buttonSetup, DEFAULT_BUTTONS } from '../../src/model/shuttle.js';

test('the list is the video\'s annotations, earliest first, without the habitat stretches', () => {
  const rows = [
    { observation_id: 3, start_s: 50 }, { observation_id: 1, start_s: 10 },
    { observation_id: 2, start_s: 10 }, { observation_id: 9, start_s: 5 }
  ];
  const listed = annotationRows(rows, { isHabitat: (id) => id === 9 });
  assert.deepEqual(listed.map((r) => r.observation_id), [1, 2, 3]);
  // A kind of box hidden is left out of the list too.
  assert.deepEqual(annotationRows(rows, { isHabitat: () => false, shown: (id) => id !== 1 }).map((r) => r.observation_id), [9, 2, 3]);
});

test('who found it: the model and how sure, or the person by name', () => {
  assert.equal(foundBy({ machine: true, model_name: 'rockfish-v3', confidence: 0.873 }), 'Model rockfish-v3 · 87% sure');
  assert.equal(foundBy({ machine: true, model_name: null, confidence: null }), 'A model');
  assert.equal(foundBy({ machine: false, recorded_by: 'Aris Ownsbey' }), 'Aris Ownsbey');
  // The record names nobody.
  assert.equal(foundBy({ machine: false, recorded_by: null }), 'A person');
});

test('a write is anything but a read, and the Mosaic\'s POSTed queries are reads', () => {
  assert.equal(isWrite('GET', '/videos/clock'), false);
  assert.equal(isWrite('POST', '/mosaic/observations/pages'), false);
  assert.equal(isWrite('POST', '/mosaic/video/observations'), false);
  assert.equal(isWrite('POST', '/mosaic/video/keyframes'), false);
  assert.equal(isWrite('POST', '/mosaic/video/keyframe'), true);
  assert.equal(isWrite('PUT', '/videos/clock'), true);
  assert.equal(isWrite('DELETE', '/mosaic/video/keyframe/4'), true);
  assert.equal(isWrite('POST', '/mosaic/video/observation/4/cut'), true);
});

test('the save indicator', () => {
  assert.equal(saveState({ inFlight: 0, failed: false, any: false }), 'idle');
  assert.equal(saveState({ inFlight: 2, failed: true, any: true }), 'saving');
  assert.equal(saveState({ inFlight: 0, failed: true, any: true }), 'failed');
  assert.equal(saveState({ inFlight: 0, failed: false, any: true }), 'saved');
});

test('a ShuttleXpress report: the ring signed, the jog counter, five buttons', () => {
  assert.deepEqual(readReport([0xfd, 200, 0, 0x10 | 0x80, 0x01]), { ring: -3, jog: 200, buttons: [true, false, false, true, true] });
  assert.deepEqual(readReport(new Uint8Array([7, 0, 0, 0, 0])).buttons, [false, false, false, false, false]);
  assert.equal(readReport([1, 2, 3]), null);
});

test('the jog wheel counts clicks across its wrap', () => {
  assert.equal(jogClicks(null, 10), 0);
  assert.equal(jogClicks(10, 12), 2);
  assert.equal(jogClicks(12, 10), -2);
  assert.equal(jogClicks(255, 1), 2);
  assert.equal(jogClicks(1, 255), -2);
});

test('the ring is a speed both ways, and at rest it pauses', () => {
  assert.equal(ringSpeed(0), 0);
  assert.equal(ringSpeed(4), 1);
  assert.equal(ringSpeed(-1), -0.08);
  assert.equal(ringSpeed(7), 8);
  assert.equal(ringSpeed(-7), -8);
});

test('a button counts once, when it goes down', () => {
  assert.deepEqual(pressed(null, [true, false, false, false, false]), [0]);
  assert.deepEqual(pressed([true, false, false, false, false], [true, true, false, false, false]), [1]);
  assert.deepEqual(pressed([true, true, false, false, false], [false, false, false, false, false]), []);
});

test('a saved set-up is made whole with the defaults, and an unknown action is ignored', () => {
  assert.deepEqual(buttonSetup(null), DEFAULT_BUTTONS);
  assert.deepEqual(buttonSetup({ buttons: ['toMap', 'bogus'] }), ['toMap', DEFAULT_BUTTONS[1], ...DEFAULT_BUTTONS.slice(2)]);
});

test('the default buttons: previous, slower, play or pause, faster, next', () => {
  assert.deepEqual(DEFAULT_BUTTONS, ['previous', 'slower', 'playPause', 'faster', 'next']);
});

test('an observation\'s lines read as the Dive map\'s pop-up', () => {
  const placed = {
    observationId: 4418723, scientific: 'Cucumaria miniata', sessionType: 'Invert', count: 1, transect: '900',
    observedUtc: '2021-06-24T20:04:55.000Z', depth: 44.7, altitude: 1, recordedBy: 'Paul Lauermann', modelName: null
  };
  const info = infoLines(placed, { observation_id: 4418723 });
  assert.equal(info.scientific, 'Cucumaria miniata');
  assert.deepEqual(info.lines.map((l) => l.text), [
    'Invert · count 1 · transect 900',
    '2021-06-24 20:04:55 UTC · depth 44.7 m · altitude 1.00 m',
    'recorded by Paul Lauermann',
    'observation 4418723'
  ]);
  // A model's find says the model; not on a transect, it says what the video's row knows.
  assert.equal(infoLines(null, { observation_id: 9, session_type: 'Fish', count: 2, machine: true, model_name: 'rf', confidence: 0.5 }).lines[1].text, 'Model rf · 50% sure');
});
