/**
 * Pure rules for the video page (#181): which keyframe windows to hold around the
 * playhead, which observations a window needs, and the colour a species is drawn in.
 *
 * The page loads every observation the Mosaic's query matches in the video once, each with
 * the span its keyframes cover, and asks for keyframes a window of seconds at a time
 * (A9, 2026-10-05): the busiest video holds 47,736 keyframes, too many to load at once on
 * a phone. A 20-second window of it is about 700 keyframes and 100 KB.
 */

/**
 * The video window's name and its channel's, one for both so they cannot drift. Here rather
 * than in `ui/video-window.js` so the video page can name it without loading the Mosaic.
 */
export const VIDEO_WINDOW = 'marp-mosaic-video';

/**
 * The colour a box is drawn in once it has been reviewed (#337), the Mosaic's own colours for
 * the two decisions: green for reviewed, amber for flagged. Undecided boxes keep their
 * species colour. Reviewing while the video plays only works if what is done shows.
 *
 * @param {string|null} decision - `review_decision`.
 * @returns {string|null} A colour, or null to keep the species colour.
 */
export function reviewColour(decision) {
  return decision === 'reviewed' ? '#a7ec35' : decision === 'flagged' ? '#f6c453' : null;
}

/** Seconds per keyframe window. */
export const WINDOW_SECONDS = 20;

/**
 * The windows to hold for a playhead at `t`: its own and the next, so playing forward finds
 * the next one already loaded, and the previous, so a step back does too.
 *
 * @param {number} t - Seconds.
 * @param {number} [size] - Window length in seconds.
 * @returns {Array<number>} Window indices, the playhead's own first.
 */
export function windowsAround(t, size = WINDOW_SECONDS) {
  const own = Math.max(0, Math.floor(t / size));
  return own > 0 ? [own, own + 1, own - 1] : [own, own + 1];
}

/**
 * A window's time range in seconds, `[from, to)`.
 *
 * @param {number} index - Window index.
 * @param {number} [size] - Window length in seconds.
 * @returns {{from: number, to: number}}
 */
export function windowRange(index, size = WINDOW_SECONDS) {
  return { from: index * size, to: (index + 1) * size };
}

/**
 * The observations whose keyframe span reaches into a window -- the ones to ask for its
 * keyframes. An observation spanning the whole window is included even though it has no
 * keyframe inside it: the API returns its keyframes either side, so its box is drawn.
 *
 * @param {Array<{observation_id: number, start_s: number, end_s: number}>} observations
 * @param {{from: number, to: number}} range - The window.
 * @returns {Array<number>} Observation ids, ascending.
 */
export function observationsIn(observations, { from, to }) {
  return (observations || [])
    // An observation with no end keyframe is unfinished and is drawn forward from its last
    // box, so every window from its start onwards wants its keyframes (2026-10-14).
    .filter((observation) => observation.start_s < to && (observation.open_ended || observation.end_s >= from))
    .map((observation) => observation.observation_id)
    .sort((a, b) => a - b);
}

/**
 * Keyframe windows the playhead has moved away from, to let go of: anything more than one
 * window from those it should hold. A phone holds a few hundred keyframes, not a dive's.
 *
 * @param {Iterable<number>} loaded - Windows currently held.
 * @param {Array<number>} wanted - From {@link windowsAround}.
 * @returns {Array<number>}
 */
export function windowsToDrop(loaded, wanted) {
  const keep = new Set(wanted);
  return [...loaded].filter((index) => !keep.has(index));
}

/** The golden angle, so successive names land far apart on the colour circle. */
const GOLDEN_ANGLE_DEGREES = 137.50776405003785;

/**
 * The colour a species is drawn in -- the annotation GUI's `speciesColor`, ported exactly
 * (`AnnotationRectangle.xaml.cs`), so a species looks the same in both: FNV-1a over the
 * trimmed, lower-cased name, the hue spread by the golden angle, then HSL(h, 0.72, 0.58).
 * C#'s `Math.Round` rounds a half to even, and so does this.
 *
 * @param {string|null} name - The species name.
 * @returns {string} `rgb(r, g, b)`; white for no name.
 */
export function speciesColour(name) {
  if (!name || !String(name).trim()) return 'rgb(255, 255, 255)';
  let hash = 2166136261;
  for (const ch of String(name).trim().toLowerCase()) {
    for (let i = 0; i < ch.length; i += 1) {
      hash = Math.imul((hash ^ ch.charCodeAt(i)) >>> 0, 16777619) >>> 0;
    }
  }
  let hue = (hash % 3600) / 10;
  hue = (hue * GOLDEN_ANGLE_DEGREES) % 360;
  const [r, g, b] = fromHsl(hue, 0.72, 0.58);
  return `rgb(${r}, ${g}, ${b})`;
}

/* The GUI's HSL conversion, rounding as C# does. */
function fromHsl(hue, saturation, lightness) {
  const c = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - c / 2;
  let r = 0; let g = 0; let b = 0;
  if (hue < 60) { r = c; g = x; }
  else if (hue < 120) { r = x; g = c; }
  else if (hue < 180) { g = c; b = x; }
  else if (hue < 240) { g = x; b = c; }
  else if (hue < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [r, g, b].map((v) => roundHalfEven((v + m) * 255));
}

/* C#'s default Math.Round. */
function roundHalfEven(value) {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (Math.abs(fraction - 0.5) > 1e-9) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * What the page is anchored on once the observation it was opened on is deleted or merged
 * away: the nearest one in time in the same session, else the nearest in the video. The page
 * names its opened observation to the server when it adds one, so anchored on a deleted one
 * every new observation was refused and its box left behind (Isaac, 2026-11-23).
 *
 * @param {Array<{observation_id: number, session_id: number, start_s: number}>} remaining -
 *   What the page still holds, the gone one already left out.
 * @param {?number} session - The session the page was opened in.
 * @param {number} moment - Where the gone one started, in seconds.
 * @returns {?number} The observation to anchor on, or null when none is left.
 */
export function anchorAfter(remaining, session, moment) {
  const near = (observations) => observations.reduce((best, observation) => (best == null
    || Math.abs(observation.start_s - moment) < Math.abs(best.start_s - moment) ? observation : best), null);
  const pick = near((remaining || []).filter((observation) => observation.session_id === session)) || near(remaining || []);
  return pick ? pick.observation_id : null;
}

/**
 * Which session the page is on, as it reads by the timecode (#372): its dive, its line and its
 * id. A dive is recorded as "Dive 2" by some and "21" by others, so a bare number gets the word.
 *
 * @param {?{session_id: number, dive: ?string, line: ?string}} session
 * @returns {string} Empty when there is no session.
 */
export function sessionLine(session) {
  if (!session) return '';
  const dive = session.dive == null || String(session.dive).trim() === '' ? null : String(session.dive).trim();
  const line = session.line == null || String(session.line).trim() === '' ? null : String(session.line).trim();
  // The project first, so the line can be told from the same dive and line of another cruise (#415).
  const project = session.project_name == null || String(session.project_name).trim() === '' ? null : String(session.project_name).trim();
  return [
    project,
    dive && (/^dive\b/i.test(dive) ? dive : `Dive ${dive}`),
    line && `line ${line}`,
    `session ${session.session_id}`
  ].filter(Boolean).join(' · ');
}

/**
 * What the video page draws (#287, A7): the observations the Mosaic's query matches, and on a
 * habitat video every stretch of the opened session too, so its boxes and its habitat timeline
 * show the same stretches. The query's default hides reviewed ones, which left a reviewed
 * stretch on the timeline with no box.
 *
 * @param {Array<Object>} observations - The query's matches in this video.
 * @param {?{stretches: Array<Object>}} habitat - The opened session's stretches, or null.
 * @returns {Array<Object>} Each observation once, by id.
 */
export function withSession(observations, habitat) {
  const byId = new Map((observations || []).map((row) => [row.observation_id, row]));
  for (const stretch of (habitat && habitat.stretches) || []) {
    if (!byId.has(stretch.observation_id)) byId.set(stretch.observation_id, { ...stretch });
  }
  return [...byId.values()].sort((a, b) => a.observation_id - b.observation_id);
}
