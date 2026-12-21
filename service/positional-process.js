/**
 * Positional processing of one dive (#405, R10, R11).
 *
 * PositionalProcessingScript 5.8's main run and its post-cleaning fill, as plain functions over
 * one dive's readings. Every step follows 5.8's code except three places its author decided were
 * not what he designed (spec, 2026-12-21):
 *
 * - **Heading across north.** 5.8 computes the unwrapped heading and then discards it, so a gap
 *   from 350 to 10 is filled the long way round, through 180. Here it is filled the short way.
 * - **The last second of a dive's OSD.** 5.8's heading fill rebuilds the seconds with
 *   `range(first, last)` and loses the last one. Here it is kept.
 * - **The outlier step.** 5.8 measures each second from the one before it, so the good second
 *   after a spike is dropped too. Here each second is measured from the last second kept, and is
 *   dropped when it is further than the limit times the seconds elapsed since then.
 *
 * 5.8 processed one dive at a time in practice; run over a whole cruise its outlier step deletes by
 * index labels that repeat in every dive. Processing here is always one dive.
 *
 * Times are whole seconds since 2000-01-01 00:00:00 UTC, as 5.8's `Sec`; a reading stamped
 * 16:47:14.746 belongs to second ...:14, as `int()` made it.
 *
 * @fileoverview Positional processing steps.
 * @module service/positional-process
 */

'use strict';

const { utmToLatLon } = require('../scripts/load-position-data');

/** 2000-01-01T00:00:00Z, the origin of 5.8's Sec. */
const EPOCH_2000_MS = Date.UTC(2000, 0, 1);

/** 5.8's defaults (CONFIG.csv and PositionalProcessing2.py). */
const DEFAULTS = { outlierLimitM: 3, smoothWindow: 21, outlierRule: 'agreed', reanchorCount: 5 };

/** The OSD readings 5.8 fills; heading is filled across north. */
const SENSOR_FIELDS = [
    'depth_m', 'heading', 'pitch', 'roll', 'camera_tilt', 'forward_range_m', 'altitude_m', 'temperature',
    'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation',
];

/** A moment as 5.8's Sec. */
const secondOf = (date) => Math.floor((date.getTime() - EPOCH_2000_MS) / 1000);
/** 5.8's Sec back to a moment. */
const momentOf = (second) => new Date(EPOCH_2000_MS + second * 1000);

/**
 * One reading per second: the first one stamped in it (earliest by time, then by line), as 5.8's
 * drop_duplicates(keep='first') kept the first after sorting by Sec.
 *
 * @param {object[]} readings - Each with stamped_at (Date) and line_number.
 * @returns {Map<number, object>} By second, in time order.
 */
function oneASecond(readings) {
    const sorted = [...readings].sort((a, b) => (a.stamped_at - b.stamped_at) || (a.line_number - b.line_number));
    const out = new Map();
    for (const r of sorted) {
        const s = secondOf(r.stamped_at);
        if (!out.has(s)) out.set(s, r);
    }
    return out;
}

/** Seconds of a map that fall inside [start, end], both whole seconds and inclusive, as 5.8 cropped. */
function crop(bySecond, start, end) {
    return new Map([...bySecond].filter(([s]) => s >= start && s <= end));
}

/** Heading b - a the short way round, in (-180, 180]. */
function headingStep(a, b) {
    const d = ((b - a) % 360 + 540) % 360 - 180;
    return d === -180 ? 180 : d;
}

/**
 * Every second from the first to the last present filled in by straight lines, as 5.8's
 * interpolate: a field missing on both sides of a gap stays missing; heading goes the short way
 * round. A field that is null at a second it was recorded is filled from its neighbours too, as
 * pandas did.
 *
 * @param {Map<number, object>} bySecond
 * @param {string[]} fields
 * @param {Set<string>} [circular] - Fields in degrees, filled across north.
 * @returns {{rows: Map<number, object>, filled: Set<number>}} `filled` holds the seconds that were added.
 */
function fill(bySecond, fields, circular = new Set()) {
    const seconds = [...bySecond.keys()].sort((a, b) => a - b);
    const rows = new Map();
    const filled = new Set();
    if (!seconds.length) return { rows, filled };
    for (let s = seconds[0]; s <= seconds[seconds.length - 1]; s++) {
        if (bySecond.has(s)) rows.set(s, { ...bySecond.get(s) });
        else { rows.set(s, {}); filled.add(s); }
    }
    const all = [...rows.keys()];
    for (const f of fields) {
        let prev = null; // index into all of the last second with a value
        for (let i = 0; i < all.length; i++) {
            const v = rows.get(all[i])[f];
            if (v === null || v === undefined) continue;
            if (prev !== null && i - prev > 1) {
                const a = rows.get(all[prev])[f];
                const step = circular.has(f) ? headingStep(a, v) : v - a;
                for (let k = prev + 1; k < i; k++) {
                    const w = (k - prev) / (i - prev);
                    let x = a + step * w;
                    if (circular.has(f)) x = ((x % 360) + 360) % 360;
                    rows.get(all[k])[f] = x;
                }
            }
            prev = i;
        }
        // After the last value pandas' linear fill repeats it; before the first it leaves a gap.
        if (prev !== null) for (let k = prev + 1; k < all.length; k++) rows.get(all[k])[f] = rows.get(all[prev])[f];
    }
    return { rows, filled };
}

/** Straight-line distance from each second's X/Y to the previous second's; the first is 0, as 5.8. */
function distances(rows, xField = 'x', yField = 'y') {
    const out = new Map();
    let last = null;
    for (const [s, r] of rows) {
        out.set(s, last ? Math.hypot(r[xField] - last[xField], r[yField] - last[yField]) : 0);
        last = r;
    }
    return out;
}

/**
 * The outlier step, as decided with 5.8's author: each second is measured from the last second
 * kept, and dropped when it moved further than `limitM` per second elapsed since then, or did not
 * move at all (the SM log repeating its last fix). The dive's first second is always kept.
 *
 * Re-anchoring: if `reanchorCount` fresh fixes in a row are all rejected against the last kept
 * second but agree with each other (each within the limit of the one before), the track restarts
 * from them and they are kept. Without it a bad first second, or a real jump, would drop the rest
 * of the dive (it did, on an aborted dive in the test survey). A lone spike is still dropped.
 *
 * @param {Map<number, object>} rows - In time order, with x and y.
 * @param {number} limitM
 * @param {number} [reanchorCount]
 * @returns {Map<number, object>}
 */
function dropOutliers(rows, limitM, reanchorCount = DEFAULTS.reanchorCount) {
    const out = new Map();
    let kept = null; // [second, row]
    let run = []; // rejected fresh fixes that agree with each other: [second, row]
    const far = (a, b) => Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y);
    for (const [s, r] of rows) {
        if (!kept) { out.set(s, r); kept = [s, r]; continue; }
        const d = far(kept, [s, r]);
        if (d <= 1e-11) continue;
        if (d <= limitM * (s - kept[0])) { out.set(s, r); kept = [s, r]; run = []; continue; }
        // Rejected. Does it carry on the run of rejected fixes, or start a new one?
        const last = run[run.length - 1];
        if (last && far(last, [s, r]) <= 1e-11) continue; // the log repeating a rejected fix
        if (last && far(last, [s, r]) <= limitM * (s - last[0])) run.push([s, r]);
        else run = [[s, r]];
        if (run.length >= reanchorCount) {
            for (const [rs, rr] of run) out.set(rs, rr);
            kept = run[run.length - 1];
            run = [];
        }
    }
    return new Map([...out].sort((a, b) => a[0] - b[0]));
}

/**
 * 5.8's original outlier step, kept only so a check can show MARP reproduces 5.8 (R17): each
 * second measured from the second before it, dropped when further than `limitM` or not moved;
 * the first second kept. Never the default.
 */
function dropOutliers58(rows, limitM) {
    const out = new Map();
    let prev = null;
    for (const [s, r] of rows) {
        const d = prev ? Math.hypot(r.x - prev.x, r.y - prev.y) : null;
        prev = r;
        if (d === null || (d > 1e-11 && d <= limitM)) out.set(s, r);
    }
    return out;
}

/** A centred rolling mean over `w` values; null where the window runs off either end, as pandas. */
function rollingMean(values, w) {
    const half = Math.floor(w / 2);
    return values.map((_, i) => {
        if (i - half < 0 || i + (w - 1 - half) >= values.length) return null;
        let sum = 0;
        for (let k = i - half; k <= i + (w - 1 - half); k++) sum += values[k];
        return sum / w;
    });
}

/**
 * 5.8's smoothing, edges and all, as its author designed it: a centred running average over
 * `window` seconds; then for the first `edge + 1` and last `edge` seconds a 3-second average, where
 * edge starts at int(window / 1.05) (or half the dive if that is shorter) and the loop that shrinks
 * it rewrites the same 3-second values; then the very first and last seconds as recorded.
 *
 * @param {number[]} values
 * @param {number} window
 * @returns {number[]}
 */
function smooth(values, window) {
    const n = values.length;
    if (!n) return [];
    const avg = rollingMean(values, window);
    const three = rollingMean(values, 3);
    let edge = Math.trunc(window / 1.05);
    if (n < edge) edge = Math.trunc(n / 2);
    while (edge >= 3) {
        for (let i = 0; i < Math.min(edge + 1, n); i++) avg[i] = three[i];
        for (let i = Math.max(0, n - edge); i < n; i++) avg[i] = three[i];
        edge = Math.trunc(edge / 1.05);
    }
    avg[0] = values[0];
    avg[n - 1] = values[n - 1];
    return avg;
}

/**
 * One dive's main run: SM (or Hypack) positions and OSD sensors to a smoothed per-second track.
 *
 * @param {object} input
 * @param {object[]} input.positions - Position readings, corrections already applied to stamped_at.
 * @param {object[]} input.sensors - Sensor readings, the same.
 * @param {{start: number, end: number}} input.window - The dive's first and last second (5.8's crop).
 * @param {object} [input.settings] - {outlierLimitM, smoothWindow, outlierRule, reanchorCount}; outlierRule '5.8' is
 *   for the R17 check only.
 * @returns {Map<number, object>} By second: x/y (smoothed), x_raw/y_raw (filled, before smoothing),
 *   the OSD readings, and origin ('measured' or 'filled').
 */
function processDive({ positions, sensors, window, settings = {} }) {
    const { outlierLimitM, smoothWindow, outlierRule, reanchorCount } = { ...DEFAULTS, ...settings };

    // OSD: one a second, cropped, filled -- heading across north, last second kept.
    const osd = fill(crop(oneASecond(sensors), window.start, window.end), SENSOR_FIELDS, new Set(['heading'])).rows;

    // SM: one a second, cropped, filled, outliers dropped, filled again, smoothed.
    const first = fill(crop(oneASecond(positions), window.start, window.end), ['x', 'y']).rows;
    const kept = outlierRule === '5.8' ? dropOutliers58(first, outlierLimitM) : dropOutliers(first, outlierLimitM, reanchorCount);
    const { rows: track, filled } = fill(kept, ['x', 'y']);
    const seconds = [...track.keys()];
    const xs = smooth(seconds.map((s) => track.get(s).x), smoothWindow);
    const ys = smooth(seconds.map((s) => track.get(s).y), smoothWindow);

    // Joined by second; a second with no OSD keeps its position and has no readings.
    const out = new Map();
    seconds.forEach((s, i) => {
        const o = osd.get(s) ?? {};
        const row = { x: xs[i], y: ys[i], x_raw: track.get(s).x, y_raw: track.get(s).y, origin: filled.has(s) ? 'filled' : 'measured' };
        for (const f of SENSOR_FIELDS) row[f] = o[f] ?? null;
        out.set(s, row);
    });
    return out;
}

/**
 * Cleaning (R11): the seconds a person marked as tracking errors are taken out of the smoothed
 * track and refilled with a straight line between the good seconds either side, as 5.8's post-GIS
 * pass did -- whatever the gap's length. Their origin becomes 'cleaned'. Readings other than the
 * position are left as they were.
 *
 * @param {Map<number, object>} track - processDive's result.
 * @param {{start: number, end: number}[]} removals - Seconds, inclusive.
 * @returns {Map<number, object>} A new track.
 */
function applyCleaning(track, removals) {
    const gone = (s) => removals.some((r) => s >= r.start && s <= r.end);
    const kept = new Map([...track].filter(([s]) => !gone(s)));
    const refilled = fill(new Map([...kept].map(([s, r]) => [s, { x: r.x, y: r.y }])), ['x', 'y']).rows;
    const out = new Map();
    for (const [s, r] of track) {
        if (!gone(s)) { out.set(s, r); continue; }
        const p = refilled.get(s);
        // A removal at the very start or end of the track has nothing to draw a line from.
        out.set(s, p && p.x !== undefined ? { ...r, x: p.x, y: p.y, origin: 'cleaned' } : { ...r, x: null, y: null, origin: 'cleaned' });
    }
    return out;
}

/** Latitude and longitude for each second of a track, from its smoothed UTM position. */
function withLatLon(track, utmZone) {
    for (const r of track.values()) {
        const p = r.x === null ? null : utmToLatLon(r.x, r.y, utmZone);
        r.latitude = p ? p.lat : null;
        r.longitude = p ? p.lon : null;
    }
    return track;
}

module.exports = {
    DEFAULTS, SENSOR_FIELDS, secondOf, momentOf, oneASecond, crop, headingStep, fill, distances, dropOutliers, dropOutliers58,
    rollingMean, smooth, processDive, applyCleaning, withLatLon,
};
