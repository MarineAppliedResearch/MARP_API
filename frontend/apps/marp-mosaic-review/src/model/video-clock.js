/**
 * A video's clock on the video page (#76): what to say about it, what to offer in the box,
 * and what a reading off the picture is sent as.
 *
 * Isaac, 2026-11-09: the clock is set the way the annotation GUI's Sync Time is -- pause on a
 * frame showing the clock burnt into the picture and type its date and time -- and it belongs
 * to the video, so setting it corrects every observation in it. All of it is UTC, and the
 * `datetime-local` box carries no zone, so the `Z` is added and removed here and nowhere else.
 */

/* Two digits, three for milliseconds. */
const pad = (value, width = 2) => String(value).padStart(width, '0');

/** `2021-06-14T16:40:41.000Z` as `2021-06-14 16:40:41 UTC`. */
export function clockText(iso) {
  return `${String(iso).slice(0, 10)} ${String(iso).slice(11, 19)} UTC`;
}

/**
 * The line under the title: when this video's recording started, or that it has no clock
 * and its times are positions in the video -- said, so nobody reads them as clock times.
 *
 * @param {Object|null} clock - `GET /videos/clock`'s answer, or null when it could not be read.
 * @returns {{text: string, unset: boolean}}
 */
export function clockLine(clock) {
  if (!clock) return { text: 'Clock unknown', unset: true };
  if (!clock.recorded_start) return { text: 'No clock set: times are positions in the video', unset: true };
  const how = { 'file-name': 'from the file name', entered: 'entered', synced: 'read off the picture' }[clock.start_source];
  return { text: `Recording started ${clockText(clock.recorded_start)}${how ? ` (${how})` : ''}`, unset: false };
}

/**
 * A position in the video as the API takes it, `hh:mm:ss.fff`.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function positionText(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

/**
 * What the box offers at a position: the clock time there by the clock already set, or else
 * by the file name's, or nothing to offer.
 *
 * @param {Object|null} clock
 * @param {number} seconds - Where the picture is.
 * @returns {string} A `datetime-local` value, UTC, or ''.
 */
export function readingOffered(clock, seconds) {
  const start = clock && (clock.recorded_start || clock.suggested_start);
  if (!start) return '';
  return new Date(Date.parse(start) + Math.round(seconds * 1000)).toISOString().slice(0, 23);
}

/**
 * A typed reading as the request body, or null when nothing usable was typed.
 *
 * `source` is `file-name` when the reading is the one the file name offered, left as it
 * was -- accepting it -- and `synced` otherwise, a reading off the picture.
 *
 * @param {string} typed - The box's value, UTC.
 * @param {number} seconds - The position it was read at.
 * @param {Object|null} clock
 * @returns {{clock: string, at_media_position: string, source: string}|null}
 */
export function readingBody(typed, seconds, clock) {
  const value = String(typed || '').trim();
  if (!value) return null;
  const at = Date.parse(value.length === 16 ? `${value}:00Z` : `${value}Z`);
  if (!Number.isFinite(at)) return null;
  const offered = clock && !clock.recorded_start && clock.suggested_start
    ? Date.parse(clock.suggested_start) + Math.round(seconds * 1000)
    : null;
  return {
    clock: new Date(at).toISOString(),
    at_media_position: positionText(seconds),
    source: at === offered ? 'file-name' : 'synced'
  };
}

/**
 * The clock time of the frame on screen (#351), `19:01:14 UTC`, or null when the video has
 * no clock. Shown beside the picture so it can be held up against the time stamped on it,
 * which is how anyone can see whether the clock is right.
 *
 * @param {Object|null} clock - `GET /videos/clock`'s answer.
 * @param {number} seconds - Where the picture is in the video.
 * @returns {?string}
 */
export function clockAt(clock, seconds) {
  if (!clock || !clock.recorded_start || !Number.isFinite(seconds)) return null;
  const iso = new Date(Date.parse(clock.recorded_start) + Math.round(seconds * 1000)).toISOString();
  // To the millisecond, so each frame has its own time: a clock synced to the second could
  // still be most of a second out, and frames are 40 ms apart (Isaac, 2026-11-20).
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)} UTC`;
}

/**
 * A moment as the page tells it to the reviewer (#365, #366): the time on the video's clock,
 * to the millisecond, where it has one -- `19:12:59.440 UTC` -- and its position in the video
 * where it has none. The day is left to the readout of the frame on screen, which carries it.
 *
 * @param {Object|null} clock - `GET /videos/clock`'s answer.
 * @param {number} seconds - Where it is in the video.
 * @returns {string}
 */
export function timeText(clock, seconds) {
  const at = clockAt(clock, seconds);
  return at ? at.slice(11) : positionText(seconds);
}

/*
 * The clock read off the picture as it is burned in (biologists' walkthrough, 2026-12-30): a
 * date, a 24-hour time to the second, and the frame of that second -- the old program's Sync Time
 * fields. The video shows no fraction of a second, so the moment is worked out from the frame and
 * the video's frame rate: frame f of second S is S + f / rate.
 */

/* Frame `f`'s place within its second, as a number of milliseconds. */
const frameMs = (frame, rate) => (Number(frame) * 1000) / rate;

/**
 * The frame of its second the clock puts a moment in, and that second, as the burned-in clock
 * counts them: 0 up to the frame rate. Rounded to the nearest frame, so a clock a millisecond
 * out either way still names the frame on screen (frames are 40 ms apart at 25 fps).
 *
 * @param {Object|null} clock
 * @param {number} seconds - Where the picture is in the video.
 * @param {number} rate - Frames per second.
 * @returns {{time: string, frame: number, day: string}|null} `time` is `HH:MM:SS`.
 */
export function frameClock(clock, seconds, rate) {
  if (!(rate > 0) || !Number.isFinite(seconds)) return null;
  const base = clock && clock.recorded_start ? Date.parse(clock.recorded_start) : 0;
  const ms = base + seconds * 1000;
  const perSecond = Math.round(rate);
  // Half a frame on, then down to the frame: the nearest frame, counted within its own second.
  const near = ms + 500 / rate;
  const second = Math.floor(near / 1000);
  let frame = Math.floor(((near - second * 1000) * rate) / 1000);
  if (frame >= perSecond) frame = perSecond - 1;
  const iso = new Date(second * 1000).toISOString();
  return { day: iso.slice(0, 10), time: iso.slice(11, 19), frame };
}

/**
 * What the Set clock fields offer at a position: the clock there by the clock already set, or
 * by the file name's, as a date, a time and a frame; blanks when there is nothing to offer.
 *
 * @param {Object|null} clock
 * @param {number} seconds
 * @param {number} rate
 * @returns {{date: string, time: string, frame: string}}
 */
export function readingParts(clock, seconds, rate) {
  const start = clock && (clock.recorded_start || clock.suggested_start);
  if (!start || !(rate > 0)) return { date: '', time: '', frame: '' };
  const at = frameClock({ recorded_start: start }, seconds, rate);
  return at ? { date: at.day, time: at.time, frame: String(at.frame) } : { date: '', time: '', frame: '' };
}

/**
 * The fields read off the picture as the request body, or null when they do not make a time.
 *
 * @param {{date: string, time: string, frame: string|number}} parts - `YYYY-MM-DD`, `H:MM:SS`
 *   (24-hour), and the frame shown after the seconds.
 * @param {number} rate - Frames per second.
 * @param {number} seconds - The position the picture is at.
 * @param {Object|null} clock
 * @returns {{clock: string, at_media_position: string, source: string}|null}
 */
export function partsBody(parts, rate, seconds, clock) {
  const date = String(parts && parts.date || '').trim();
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(parts && parts.time || '').trim());
  const frame = Number(String((parts && parts.frame) ?? '').trim() || 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !m || !(rate > 0)) return null;
  const [h, mi, s] = m.slice(1).map(Number);
  if (h > 23 || mi > 59 || s > 59 || !Number.isInteger(frame) || frame < 0 || frame >= Math.ceil(rate)) return null;
  const second = Date.parse(`${date}T${pad(h)}:${pad(mi)}:${pad(s)}Z`);
  if (!Number.isFinite(second)) return null;
  const at = Math.round(second + frameMs(frame, rate));
  const offered = clock && !clock.recorded_start && clock.suggested_start
    ? readingParts(clock, seconds, rate)
    : null;
  const same = offered && offered.date === date && offered.time === `${pad(h)}:${pad(mi)}:${pad(s)}` && Number(offered.frame) === frame;
  return {
    clock: new Date(at).toISOString(),
    at_media_position: positionText(seconds),
    source: same ? 'file-name' : 'synced'
  };
}
