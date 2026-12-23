/**
 * Positional processing of one dive (#405, R10, R11).
 *
 * PositionalProcessingScript 5.8's main run and its post-cleaning fill, as plain functions over
 * one dive's readings. Every step follows 5.8's code except three places its author decided were
 * not what he designed (spec, 2026-12-21), and one decided later (2026-12-22):
 *
 * - **Heading across north.** 5.8 computes the unwrapped heading and then discards it, so a gap
 *   from 350 to 10 is filled the long way round, through 180. Here it is filled the short way.
 * - **The last second of a dive's OSD.** 5.8's heading fill rebuilds the seconds with
 *   `range(first, last)` and loses the last one. Here it is kept.
 * - **The outlier step.** 5.8 measures each second from the one before it, so the good second
 *   after a spike is dropped too. Here each second is measured from the last second kept, and is
 *   dropped when it is further than the limit times the seconds elapsed since then.
 * - **Sub-second times.** 5.8 cuts the fraction off a reading's time and keeps the first reading in
 *   each second, so a reading at 16:47:14.746 stands for 16:47:14. Here every reading keeps its full
 *   time, and each whole second's values are interpolated from the readings either side of that
 *   exact second (`atEachSecond`). 5.8's way is kept as the `timing: '5.8'` setting, for the R17
 *   comparison with 5.8 only.
 *
 * 5.8 processed one dive at a time in practice; run over a whole cruise its outlier step deletes by
 * index labels that repeat in every dive. Processing here is always one dive.
 *
 * The track is one row per whole second since 2000-01-01 00:00:00 UTC, as 5.8's `Sec`.
 *
 * @fileoverview Positional processing steps.
 * @module service/positional-process
 */

'use strict';

const { utmToLatLon } = require('../scripts/load-position-data');

/** 2000-01-01T00:00:00Z, the origin of 5.8's Sec. */
const EPOCH_2000_MS = Date.UTC(2000, 0, 1);

/** 5.8's defaults (CONFIG.csv and PositionalProcessing2.py). */
const DEFAULTS = { outlierLimitM: 3, smoothWindow: 21, outlierRule: 'agreed', reanchorCount: 5, timing: 'interpolate' };

/** The OSD readings 5.8 fills; heading is filled across north. */
const SENSOR_FIELDS = [
    'depth_m', 'heading', 'pitch', 'roll', 'camera_tilt', 'forward_range_m', 'altitude_m', 'temperature',
    'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation',
];

/** A moment as 5.8's Sec. */
const secondOf = (date) => Math.floor((date.getTime() - EPOCH_2000_MS) / 1000);
/** 5.8's Sec back to a moment. */
const momentOf = (second) => new Date(EPOCH_2000_MS + second * 1000);
/** A moment as seconds since 2000, fraction kept. */
const exactOf = (date) => (date.getTime() - EPOCH_2000_MS) / 1000;

/** Readings in time order, then line order; of readings stamped at the same moment, the first. */
function inTimeOrder(readings) {
    const sorted = [...readings].sort((a, b) => (a.stamped_at - b.stamped_at) || (a.line_number - b.line_number));
    return sorted.filter((r, i) => i === 0 || r.stamped_at.getTime() !== sorted[i - 1].stamped_at.getTime());
}

/**
 * Readings to their values at each whole second (R10, decided 2026-12-22): every field is
 * interpolated in a straight line between the readings either side of that exact second, heading
 * the short way round across north, whatever the gap -- as 5.8's fill does between seconds. A
 * field missing from a reading is taken from the readings either side that have it.
 *
 * A second is `measured` when a reading lies within half a second of it; the others between two
 * readings are filled by the interpolation. Nothing is invented before the first reading or after
 * the last.
 *
 * @param {object[]} readings - Each with stamped_at (Date, to the millisecond) and line_number.
 * @param {string[]} fields
 * @param {Set<string>} [circular] - Fields in degrees.
 * @returns {{rows: Map<number, object>, measured: Set<number>}}
 */
function atEachSecond(readings, fields, circular = new Set()) {
    const rs = inTimeOrder(readings);
    const rows = new Map();
    const measured = new Set();
    if (!rs.length) return { rows, measured };
    // Milliseconds since 2000, whole numbers, so the arithmetic stays exact.
    const t = rs.map((r) => r.stamped_at.getTime() - EPOCH_2000_MS);
    const first = Math.ceil(t[0] / 1000);
    const last = Math.floor(t[t.length - 1] / 1000);
    for (let s = first; s <= last; s++) rows.set(s, {});
    // Measured: a reading within half a second.
    let k = 0;
    for (let s = first; s <= last; s++) {
        const ms = s * 1000;
        while (k + 1 < t.length && t[k + 1] <= ms) k++;
        if (Math.abs(t[k] - ms) <= 500 || (k + 1 < t.length && Math.abs(t[k + 1] - ms) <= 500)) measured.add(s);
    }
    for (const f of fields) {
        const has = [];
        for (let i = 0; i < rs.length; i++) if (rs[i][f] !== null && rs[i][f] !== undefined) has.push(i);
        if (!has.length) continue;
        let j = 0; // has[j] is the last reading at or before the second
        for (let s = Math.max(first, Math.ceil(t[has[0]] / 1000)); s <= last && s * 1000 <= t[has[has.length - 1]]; s++) {
            const ms = s * 1000;
            while (j + 1 < has.length && t[has[j + 1]] <= ms) j++;
            const a = has[j];
            const va = rs[a][f];
            if (t[a] === ms || j + 1 >= has.length) { rows.get(s)[f] = va; continue; }
            const b = has[j + 1];
            const w = (ms - t[a]) / (t[b] - t[a]);
            const step = circular.has(f) ? headingStep(va, rs[b][f]) : rs[b][f] - va;
            let x = va + step * w;
            if (circular.has(f)) x = ((x % 360) + 360) % 360;
            rows.get(s)[f] = x;
        }
    }
    return { rows, measured };
}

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
 * @param {number|Function} limitM - Metres per second; or (second) => metres, for a limit set on a stretch.
 * @param {number} [reanchorCount]
 * @param {{repeats: number[], jumps: number[]}} [notes] - Filled with the keys dropped, by why.
 * @returns {Map<number, object>}
 */
function dropOutliers(rows, limitM, reanchorCount = DEFAULTS.reanchorCount, notes = null) {
    const limitAt = typeof limitM === 'function' ? limitM : () => limitM;
    const out = new Map();
    const repeats = [];
    let kept = null; // [second, row]
    let run = []; // rejected fresh fixes that agree with each other: [second, row]
    const far = (a, b) => Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y);
    for (const [s, r] of rows) {
        if (!kept) { out.set(s, r); kept = [s, r]; continue; }
        const d = far(kept, [s, r]);
        if (d <= 1e-11) { repeats.push(s); continue; }
        if (d <= limitAt(s) * (s - kept[0])) { out.set(s, r); kept = [s, r]; run = []; continue; }
        // Rejected. Does it carry on the run of rejected fixes, or start a new one?
        const last = run[run.length - 1];
        if (last && far(last, [s, r]) <= 1e-11) { repeats.push(s); continue; } // the log repeating a rejected fix
        if (last && far(last, [s, r]) <= limitAt(s) * (s - last[0])) run.push([s, r]);
        else run = [[s, r]];
        if (run.length >= reanchorCount) {
            for (const [rs, rr] of run) out.set(rs, rr);
            kept = run[run.length - 1];
            run = [];
        }
    }
    if (notes) {
        // A repeat that was later kept by a re-anchoring run is not dropped.
        notes.repeats = repeats.filter((k) => !out.has(k));
        const rep = new Set(notes.repeats);
        notes.jumps = [...rows.keys()].filter((k) => !out.has(k) && !rep.has(k));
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
 * Smoothing where the window is set per stretch: each second takes its value from the smoothing
 * with its own window, so a stretch smoothed differently does not change the rest of the dive.
 */
function smoothAlong(values, seconds, windowOf) {
    if (typeof windowOf !== 'function') return smooth(values, windowOf);
    const wins = seconds.map((s) => windowOf(s));
    const by = new Map([...new Set(wins)].map((w) => [w, smooth(values, w)]));
    return values.map((_, i) => by.get(wins[i])[i]);
}

/** Consecutive keys (no more than `gap` apart) as stretches: [{start, end, n}]. */
function stretchesIn(keys, gap = 1) {
    const sorted = [...keys].sort((a, b) => a - b);
    const out = [];
    for (const k of sorted) {
        const last = out[out.length - 1];
        if (last && k - last.end <= gap) { last.end = k; last.n += 1; } else out.push({ start: k, end: k, n: 1 });
    }
    return out;
}

/** The longest stretch, as {start (whole second), seconds}; null when there is none. */
function longest(stretches) {
    if (!stretches.length) return null;
    const l = stretches.reduce((a, b) => ((b.end - b.start) > (a.end - a.start) ? b : a));
    return { start: Math.floor(l.start), seconds: Math.round((l.end - l.start + 1) * 10) / 10, n: l.n };
}

/**
 * One dive's main run: SM (or Hypack) positions and OSD sensors to a smoothed per-second track.
 *
 * @param {object} input
 * @param {object[]} input.positions - Position readings, corrections already applied to stamped_at.
 * @param {object[]} input.sensors - Sensor readings, the same.
 * @param {{start: number, end: number}} input.window - The dive's first and last second (5.8's crop).
 * @param {object} [input.settings] - {outlierLimitM, smoothWindow, outlierRule, reanchorCount, timing}; outlierRule '5.8'
 *   and timing '5.8' are for the R17 check only. outlierLimitM and smoothWindow may be (second) => value,
 *   for a setting changed on a stretch.
 * @param {object} [input.report] - When given, filled with what each stage did (the Process page's stages).
 * @returns {Map<number, object>} By second: x/y (smoothed), x_raw/y_raw (filled, before smoothing),
 *   the OSD readings, and origin ('measured' or 'filled').
 */
function processDive({ positions, sensors, window, settings = {}, report = null }) {
    const { outlierLimitM, smoothWindow, outlierRule, reanchorCount, timing } = { ...DEFAULTS, ...settings };
    const parts = timing === '5.8'
        ? perSecond58({ positions, sensors, window, outlierLimitM, outlierRule, reanchorCount })
        : perSecondExact({ positions, sensors, window, outlierLimitM, outlierRule, reanchorCount, report });
    const { osd, track, filled } = parts;
    const seconds = [...track.keys()];
    const xs = smoothAlong(seconds.map((s) => track.get(s).x), seconds, smoothWindow);
    const ys = smoothAlong(seconds.map((s) => track.get(s).y), seconds, smoothWindow);
    if (report) {
        // Fill: how much of the dive is made up, and the longest stretch made up in one go.
        report.fill = { seconds: seconds.length, filled: filled.size, filledPct: seconds.length ? Math.round((filled.size / seconds.length) * 1000) / 10 : 0,
            longestGap: longest(stretchesIn(filled)) };
        // Smooth: the furthest smoothing moved any second from the filled track.
        let far = { m: 0, second: null }; let over = 0;
        seconds.forEach((s, i) => { const d = Math.hypot(xs[i] - track.get(s).x, ys[i] - track.get(s).y); if (d > 5) over += 1; if (d > far.m) far = { m: d, second: s }; });
        report.smooth = { maxShiftM: Math.round(far.m * 100) / 100, at: far.second, over };
        // Sensors: the seconds with a position and no sensor readings.
        const missing = seconds.filter((s) => { const o = osd.get(s); return !o || o.heading === null || o.heading === undefined; });
        report.sensors = { missing: missing.length, longestGap: longest(stretchesIn(missing)) };
    }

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

/** 5.8's way to one row a second: the fraction cut off, the first reading in each second kept. */
function perSecond58({ positions, sensors, window, outlierLimitM, outlierRule, reanchorCount }) {
    // OSD: one a second, cropped, filled -- heading across north, last second kept.
    const osd = fill(crop(oneASecond(sensors), window.start, window.end), SENSOR_FIELDS, new Set(['heading'])).rows;
    // SM: one a second, cropped, filled, outliers dropped, filled again.
    const first = fill(crop(oneASecond(positions), window.start, window.end), ['x', 'y']).rows;
    const kept = outlierRule === '5.8' ? dropOutliers58(first, outlierLimitM) : dropOutliers(first, outlierLimitM, reanchorCount);
    const { rows: track, filled } = fill(kept, ['x', 'y']);
    return { osd, track, filled };
}

/**
 * MARP's way (2026-12-22): the outlier step runs on the readings at their own times -- the SM log
 * repeating its last fix and the jumps dropped, as before -- and the readings left are interpolated
 * to each exact second. A reading up to a second outside the window still shapes the seconds at its
 * edges.
 */
function perSecondExact({ positions, sensors, window, outlierLimitM, outlierRule, reanchorCount, report = null }) {
    const near = (rs) => rs.filter((r) => { const e = exactOf(r.stamped_at); return e >= window.start - 1 && e <= window.end + 1; });
    const o = atEachSecond(near(sensors), SENSOR_FIELDS, new Set(['heading']));
    const osd = fill(crop(o.rows, window.start, window.end), SENSOR_FIELDS, new Set(['heading'])).rows;

    const inside = near(positions);
    const withXY = inTimeOrder(inside).filter((r) => r.x !== null && r.x !== undefined && r.y !== null && r.y !== undefined);
    const byTime = new Map(withXY.map((r) => [exactOf(r.stamped_at), r]));
    const notes = { repeats: [], jumps: [] };
    const kept = outlierRule === '5.8' ? dropOutliers58(byTime, outlierLimitM) : dropOutliers(byTime, outlierLimitM, reanchorCount, notes);
    if (report) {
        const times = inside.map((r) => exactOf(r.stamped_at));
        report.crop = { readings: positions.length, inside: inside.length, outside: positions.length - inside.length, windowSeconds: window.end - window.start + 1,
            firstReading: times.length ? Math.floor(Math.min(...times)) : null, lastReading: times.length ? Math.floor(Math.max(...times)) : null };
        report.repeats = { readings: withXY.length, sameTime: withXY.length - byTime.size, noXY: inside.length - withXY.length, repeated: notes.repeats.length,
            repeatedPct: withXY.length ? Math.round((notes.repeats.length / withXY.length) * 1000) / 10 : 0 };
        const jumpStretches = stretchesIn(notes.jumps, 2);
        report.jumps = { removed: notes.jumps.length, removedPct: byTime.size ? Math.round((notes.jumps.length / byTime.size) * 1000) / 10 : 0,
            stretches: jumpStretches.length, longest: longest(jumpStretches),
            where: jumpStretches.slice(0, 200).map((x) => [Math.floor(x.start), Math.ceil(x.end)]) };
    }
    const p = atEachSecond([...kept.values()], ['x', 'y']);
    const { rows: track, filled } = fill(crop(p.rows, window.start, window.end), ['x', 'y']);
    for (const s of track.keys()) if (!p.measured.has(s)) filled.add(s);
    return { osd, track, filled };
}

/**
 * Cleaning (R11): the seconds a person marked as tracking errors are taken out of the smoothed
 * track and refilled with a straight line between the good seconds either side, as 5.8's post-GIS
 * pass did -- whatever the gap's length. Their origin becomes 'cleaned'. Readings other than the
 * position are left as they were.
 *
 * @param {Map<number, object>} track - processDive's result.
 * A removal with `via` points is refilled along a smooth curve through them instead, its seconds
 * spread evenly along it.
 *
 * @param {{start: number, end: number, via?: {x: number, y: number}[]}[]} removals - Seconds, inclusive.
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
    for (const rm of removals) {
        if (!rm.via?.length) continue;
        // Joined to the track as it now stands: inside an earlier removal that is that removal's fill.
        const from = out.get(rm.start - 1); const to = out.get(rm.end + 1);
        // With nothing to join at either end, the bends cannot be drawn: the plain fill stands.
        if (!from || !to || from.x === null || to.x === null || from.x === undefined || to.x === undefined) continue;
        const steps = rm.end - rm.start + 2;
        const at = alongCurve([from, ...rm.via, to], Array.from({ length: steps - 1 }, (_, i) => (i + 1) / steps));
        for (let s = rm.start; s <= rm.end; s += 1) {
            const r = out.get(s);
            if (r) out.set(s, { ...r, x: at[s - rm.start].x, y: at[s - rm.start].y, origin: 'cleaned' });
        }
    }
    return out;
}

/**
 * Points at the given fractions of the way along a smooth curve (centripetal Catmull-Rom, so it
 * never loops) through `pts`, measured by distance along it.
 *
 * @param {{x: number, y: number}[]} pts - At least two.
 * @param {number[]} fractions - Each 0..1.
 * @returns {{x: number, y: number}[]}
 */
function alongCurve(pts, fractions, perSegment = 32) {
    const P = [pts[0], ...pts, pts[pts.length - 1]];
    const dense = [pts[0]];
    for (let i = 1; i < P.length - 2; i += 1) {
        const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]];
        const knot = (a, b) => Math.max(Math.hypot(b.x - a.x, b.y - a.y) ** 0.5, 1e-6);
        const t1 = knot(p0, p1); const t2 = t1 + knot(p1, p2); const t3 = t2 + knot(p2, p3);
        const lerp = (a, b, ta, tb, t) => ({ x: ((tb - t) * a.x + (t - ta) * b.x) / (tb - ta), y: ((tb - t) * a.y + (t - ta) * b.y) / (tb - ta) });
        for (let k = 1; k <= perSegment; k += 1) {
            const t = t1 + ((t2 - t1) * k) / perSegment;
            const a1 = lerp(p0, p1, 0, t1, t); const a2 = lerp(p1, p2, t1, t2, t); const a3 = lerp(p2, p3, t2, t3, t);
            const b1 = lerp(a1, a2, 0, t2, t); const b2 = lerp(a2, a3, t1, t3, t);
            dense.push(lerp(b1, b2, t1, t2, t));
        }
    }
    const len = [0];
    for (let i = 1; i < dense.length; i += 1) len.push(len[i - 1] + Math.hypot(dense[i].x - dense[i - 1].x, dense[i].y - dense[i - 1].y));
    const total = len[len.length - 1];
    let j = 1;
    return fractions.map((fr) => {
        const want = fr * total;
        while (j < dense.length - 1 && len[j] < want) j += 1;
        const span = len[j] - len[j - 1] || 1;
        const u = Math.min(1, Math.max(0, (want - len[j - 1]) / span));
        return { x: dense[j - 1].x + (dense[j].x - dense[j - 1].x) * u, y: dense[j - 1].y + (dense[j].y - dense[j - 1].y) * u };
    });
}

/**
 * Compass to track: over each stretch, the heading becomes the direction the track is moving,
 * measured across `windowS` seconds centred on the second. A second where the ROV moved less than
 * `minMoveM` over that window has no direction of its own, so it takes the nearest one in its
 * stretch; a stretch with none at all is left as it was. Everything else is untouched.
 *
 * @param {Map<number, object>} track - After any removals.
 * @param {{start: number, end: number}[]} stretches - Seconds, inclusive.
 * @returns {Map<number, object>} A new track.
 */
function compassToTrack(track, stretches, { windowS = 10, minMoveM = 0.5 } = {}) {
    const out = new Map(track);
    const half = Math.floor(windowS / 2);
    for (const st of stretches) {
        const bearing = new Map();
        for (let s = st.start; s <= st.end; s += 1) {
            const a = track.get(s - half); const b = track.get(s + half);
            if (!track.has(s) || !a || !b || a.x === null || b.x === null || a.x === undefined || b.x === undefined) continue;
            const dx = b.x - a.x; const dy = b.y - a.y;
            if (Math.hypot(dx, dy) < minMoveM) continue;
            bearing.set(s, ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360);
        }
        if (!bearing.size) continue;
        const known = [...bearing.keys()];
        for (let s = st.start; s <= st.end; s += 1) {
            if (!track.has(s)) continue;
            const near = bearing.has(s) ? s : known.reduce((best, k) => (Math.abs(k - s) < Math.abs(best - s) ? k : best), known[0]);
            out.set(s, { ...track.get(s), heading: Math.round(bearing.get(near) * 10) / 10 });
        }
    }
    return out;
}

/**
 * Points moved by hand on the map: each named second is put where it was dragged ({x, y}, UTM).
 * Applied before removals, so a line redrawn beside a moved point joins it.
 *
 * @param {Map<number, object>} track
 * @param {{second: number, to: {x: number, y: number}}[]} moves
 * @returns {Map<number, object>} A new track.
 */
function movePoints(track, moves) {
    const out = new Map(track);
    for (const m of moves) {
        const r = out.get(m.second);
        if (r && m.to && Number.isFinite(m.to.x) && Number.isFinite(m.to.y)) out.set(m.second, { ...r, x: m.to.x, y: m.to.y, origin: 'cleaned' });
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
    DEFAULTS, SENSOR_FIELDS, secondOf, momentOf, exactOf, atEachSecond, oneASecond, crop, headingStep, fill, distances, dropOutliers, dropOutliers58,
    rollingMean, smooth, smoothAlong, stretchesIn, longest, processDive, applyCleaning, alongCurve, compassToTrack, movePoints, withLatLon,
};
