/**
 * Pure rules for the Contour ShuttleXpress on the video page (#415): reading its reports,
 * turning the jog wheel into frames and the shuttle ring into a speed, and the actions its
 * five buttons can be given.
 *
 * The device sends five bytes on every change: the ring's position as a signed byte (-7 to 7,
 * 0 at rest), the jog wheel as a counter that wraps at 256, a byte that is always 0, and the
 * buttons as bits -- the first four in the top half of the fourth byte, the fifth in the low
 * bit of the last.
 */

/** Contour's USB vendor id, and the ShuttleXpress's product id. */
export const CONTOUR_VENDOR = 0x0b33;
export const SHUTTLE_XPRESS = 0x0020;

/* Speeds for the ring's seven positions each way. The player's own speed keys run
   0.08x to 6x forward and to 8x back; the ring's last step goes to 8x both ways. */
const RING_SPEEDS = [0.08, 0.2, 0.5, 1, 2.5, 6, 8];

/** What a button can be set to do, in the order the set-up lists them. */
export const SHUTTLE_ACTIONS = [
  { id: 'none', label: 'Nothing' },
  { id: 'playPause', label: 'Play / pause' },
  { id: 'previous', label: 'Previous annotation' },
  { id: 'next', label: 'Next annotation' },
  { id: 'stepBack', label: 'Back one frame' },
  { id: 'stepForward', label: 'Forward one frame' },
  { id: 'slower', label: 'One speed slower / backward' },
  { id: 'faster', label: 'One speed faster / forward' },
  { id: 'normalSpeed', label: 'Play at normal speed' },
  { id: 'setEnd', label: 'Set end here' },
  { id: 'picture', label: 'Use this frame for the Mosaic picture' },
  { id: 'rename', label: 'Change species' },
  { id: 'toMap', label: 'Show on map' },
  { id: 'fish', label: 'Show or hide fish boxes' },
  { id: 'invert', label: 'Show or hide invertebrate boxes' },
  { id: 'habitat', label: 'Show or hide habitat boxes' },
  { id: 'panel', label: 'Show or hide the side panel' }
];

/** Until a person sets their own (Isaac, 2026-12-29). */
export const DEFAULT_BUTTONS = ['previous', 'slower', 'playPause', 'faster', 'next'];

/**
 * One report, read.
 *
 * @param {DataView|Uint8Array|Array<number>} data
 * @returns {{ring: number, jog: number, buttons: boolean[]}|null} Null for a report too short.
 */
export function readReport(data) {
  const byte = (i) => (data instanceof DataView ? data.getUint8(i) : Number(data[i]) & 0xff);
  const length = data instanceof DataView ? data.byteLength : data.length;
  if (length < 5) return null;
  const raw = byte(0);
  const ring = raw > 127 ? raw - 256 : raw;
  const bits = byte(3) | (byte(4) << 8);
  return {
    ring: Math.max(-7, Math.min(7, ring)),
    jog: byte(1),
    buttons: [0x10, 0x20, 0x40, 0x80, 0x100].map((mask) => Boolean(bits & mask))
  };
}

/**
 * How many clicks the jog wheel turned between two reports, with its sign: the counter wraps
 * at 256, so 255 to 1 is two forward, not 254 back.
 *
 * @param {number|null} before - The last counter, or null for the first report.
 * @param {number} now
 * @returns {number}
 */
export function jogClicks(before, now) {
  if (before == null) return 0;
  const step = (((now - before) % 256) + 256) % 256;
  return step > 127 ? step - 256 : step;
}

/**
 * The ring's position as a playback speed: 0 at rest, which pauses.
 *
 * @param {number} position - -7 to 7.
 * @returns {number}
 */
export function ringSpeed(position) {
  if (!position) return 0;
  const speed = RING_SPEEDS[Math.min(Math.abs(position), RING_SPEEDS.length) - 1];
  return position < 0 ? -speed : speed;
}

/**
 * The buttons that went down in this report, as their positions 0 to 4.
 *
 * @param {boolean[]|null} before
 * @param {boolean[]} now
 * @returns {number[]}
 */
export function pressed(before, now) {
  return now.map((down, i) => (down && !(before && before[i]) ? i : -1)).filter((i) => i >= 0);
}

/**
 * A saved set-up, made whole: five known actions, the defaults where it has none.
 *
 * @param {*} saved - The stored preference's value.
 * @returns {string[]}
 */
export function buttonSetup(saved) {
  const known = new Set(SHUTTLE_ACTIONS.map((a) => a.id));
  const given = saved && Array.isArray(saved.buttons) ? saved.buttons : [];
  return DEFAULT_BUTTONS.map((fallback, i) => (known.has(given[i]) ? given[i] : fallback));
}
