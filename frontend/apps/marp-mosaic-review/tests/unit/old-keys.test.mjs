import { test } from 'node:test';
import assert from 'node:assert/strict';
import { videoKey, LADDER } from '../../src/model/old-keys.js';

test('#418: the old speed ladder, Q to \\ (VideoPlayer.xaml.cs)', () => {
  assert.deepEqual(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']', '\\'].map((k) => videoKey(k).rate),
    [-8, -3, -1, -0.5, -0.2, -0.08, 0.08, 0.2, 0.5, 1, 2.5, 6, 16]);
  assert.equal(videoKey('Q').rate, LADDER.q);
});

test('#418: J back at 1x, K pause, L play, M or Down 1x, and the player\'s own keys', () => {
  assert.deepEqual(videoKey('j'), { action: 'rate', rate: -1 });
  assert.deepEqual(videoKey('k'), { action: 'pause' });
  assert.deepEqual(videoKey('l'), { action: 'play' });
  assert.deepEqual(videoKey('ArrowDown'), { action: 'rate', rate: 1 });
  assert.deepEqual(videoKey(' '), { action: 'playPause' });
  assert.deepEqual(videoKey('a'), { action: 'step', frames: -1 });
  assert.equal(videoKey('x'), null);
  assert.equal(videoKey('5'), null);
});
