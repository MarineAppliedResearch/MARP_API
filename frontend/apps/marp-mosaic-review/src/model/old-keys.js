/**
 * The old program's video keys (#418), so a biologist's hands keep working: VideoPlayer.xaml.cs
 * OnKeyDownHandler. Q-Y play backwards and U-\ forwards along the speed ladder; J plays back at
 * 1x, K pauses, L plays at the current rate, Down plays at 1x (M did too, and is the record's sex
 * now -- biologists' walkthrough, 2026-12-30). The player already owns
 * Space (play/pause), Left/Right (speed down/up) and A/S (a frame back/forward).
 *
 * Pure, so the unit tier holds the mapping; the page and the other windows ask it.
 */

/* The old ladder, key by key. */
export const LADDER = Object.freeze({
  q: -8, w: -3, e: -1, r: -0.5, t: -0.2, y: -0.08,
  u: 0.08, i: 0.2, o: 0.5, p: 1, '[': 2.5, ']': 6, '\\': 16,
});

/* Keys the player handles itself when it has the focus; passed to it from other windows. */
export const PLAYER_KEYS = Object.freeze([' ', 'ArrowLeft', 'ArrowRight', 'a', 's']);

/**
 * What a key does to the video, or null for a key that is not the video's.
 *
 * @param {string} key - `event.key`.
 * @returns {{action: string, rate?: number}|null}
 */
export function videoKey(key) {
  if (typeof key !== 'string') return null;
  const k = key.length === 1 ? key.toLowerCase() : key;
  if (Object.prototype.hasOwnProperty.call(LADDER, k)) return { action: 'rate', rate: LADDER[k] };
  if (k === 'j') return { action: 'rate', rate: -1 };
  if (k === 'ArrowDown') return { action: 'rate', rate: 1 };
  if (k === 'k') return { action: 'pause' };
  if (k === 'l') return { action: 'play' };
  if (k === ' ') return { action: 'playPause' };
  if (k === 'ArrowLeft') return { action: 'slower' };
  if (k === 'ArrowRight') return { action: 'faster' };
  if (k === 'a') return { action: 'step', frames: -1 };
  if (k === 's') return { action: 'step', frames: 1 };
  return null;
}
