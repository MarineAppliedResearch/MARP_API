'use strict';
/**
 * Places to look (#405, R19, 2026-12-22): seconds where independent evidence disagrees with the
 * processed track, marked for a biologist to check on the cleaning map. A mark never changes the
 * data, and it is worked out again every time it is asked for.
 *
 * The rules are the ones scored against CAMPA 2025's hand cleaning (the video-flow feasibility
 * study, report.md, "Scored against the hand-cleaned track"):
 *
 * - track: the track slower than 0.15 m/s, or its direction more than 60° off the compass, over
 *   10 s, for 10 s or more, on a line and outside stops, pulls and offs. The compass is compared
 *   with a 5-minute local reference, which follows each line's own crab and the camera's offset.
 *   It caught most of the large cleaned stretches on the dives scored.
 * - video: where the video's motion (forward and sideways speed, scaled by the altimeter, turned
 *   by the compass) and the track disagree by more than 6 m over 10 s, for 5 s or more, on
 *   seconds where the video can be trusted (on the bottom, enough points, a good fit).
 * - bottom: the altimeter reading 0, which means the ROV lost the bottom. Shown for information:
 *   it did not predict cleaning.
 *
 * Pure functions only; reading the track and the video motion is positional.service.js.
 *
 * @fileoverview Places to look on a processed dive.
 * @module service/positional-marks
 */

/** The rules' numbers, as scored; changeable here in one place (A23). */
const MARK_LIMITS = {
    windowS: 10,           // the track's direction and speed are measured over this many seconds
    slowMPerS: 0.15,       // slower than this is "slow"
    offCompassDeg: 60,     // further than this from the compass's local reference is "off"
    referenceS: 301,       // the local reference: a centred median over this many seconds
    trackMinS: 10,         // a track mark lasts at least this long
    mergeGapS: 3,          // runs this close together are one mark
    videoMismatchM: 6,     // video and track further apart than this over the window. 4 m (the study's
                           // clips) gave many false marks over a whole dive; 6 m gave a few, all cleaned
    videoMinS: 5,          // a video mark lasts at least this long
    videoMaxAltM: 2,       // the video is trusted for motion only this close to the bottom...
    videoMaxFitPx: 0.8,    // ...with a fit this good...
    videoMinPoints: 150,   // ...and this many points followed
};

const wrap = (a) => ((a + 180) % 360 + 360) % 360 - 180;
const rad = (d) => (d * Math.PI) / 180;

/** Runs of true in a boolean array, merged across short gaps, at least `minLen` long: [[i0, i1]]. */
function runsOf(flags, minLen = 1, mergeGap = 0) {
    const out = [];
    for (let i = 0; i < flags.length; i++) {
        if (!flags[i]) continue;
        let j = i;
        while (j + 1 < flags.length && flags[j + 1]) j++;
        const last = out[out.length - 1];
        if (last && i - last[1] - 1 <= mergeGap) last[1] = j; else out.push([i, j]);
        i = j;
    }
    return out.filter(([a, b]) => b - a + 1 >= minLen);
}

/** A centred median of the defined values within `w` seconds, needing at least `minN` of them. */
function rollingMedian(values, w, minN) {
    const half = Math.floor(w / 2);
    const out = new Array(values.length).fill(null);
    for (let i = 0; i < values.length; i++) {
        const win = [];
        for (let k = Math.max(0, i - half); k <= Math.min(values.length - 1, i + half); k++) if (values[k] !== null) win.push(values[k]);
        if (win.length < minN) continue;
        win.sort((a, b) => a - b);
        out[i] = win[Math.floor(win.length / 2)];
    }
    return out;
}

/**
 * The track's direction and speed over the window, and its direction against the compass.
 *
 * @param {Array<{second, x, y, heading}>} rows - The dive's seconds, consecutive.
 * @returns {{speed: number[], angle: Array<number|null>, offRef: Array<number|null>}}
 */
function trackSignals(rows, L = MARK_LIMITS) {
    const n = rows.length; const half = Math.floor(L.windowS / 2);
    const speed = new Array(n).fill(null); const angle = new Array(n).fill(null);
    for (let i = half; i < n - half; i++) {
        const a = rows[i - half]; const b = rows[i + half];
        if (a.x === null || b.x === null) continue;
        const dx = b.x - a.x; const dy = b.y - a.y;
        speed[i] = Math.hypot(dx, dy) / L.windowS;
        // The compass over the same seconds, averaged the short way round.
        let s = 0; let c = 0; let m = 0;
        for (let k = i - half; k <= i + half; k++) if (rows[k].heading !== null && rows[k].heading !== undefined) { s += Math.sin(rad(rows[k].heading)); c += Math.cos(rad(rows[k].heading)); m += 1; }
        if (!m) continue;
        const heading = (Math.atan2(s, c) * 180) / Math.PI;
        angle[i] = wrap((Math.atan2(dx, dy) * 180) / Math.PI - heading);
    }
    // The local reference: what "straight along the compass" looks like on this stretch while moving.
    const moving = angle.map((a, i) => (a !== null && speed[i] > L.slowMPerS ? a : null));
    const ref = rollingMedian(moving, L.referenceS, 60);
    const offRef = angle.map((a, i) => (a === null || ref[i] === null ? null : wrap(a - ref[i])));
    return { speed, angle, offRef };
}

/**
 * The places to look on one dive.
 *
 * @param {object} input
 * @param {Array<{second, x, y, heading, altitude}>} input.rows - Processed seconds in order (x, y in metres).
 * @param {Array<{label, start, end}>} input.lines - Lines, in seconds.
 * @param {Array<{type, start, end}>} input.segments - Stops, pulls and offs, in seconds.
 * @param {Set<number>} [input.lostBottom] - Seconds with a raw altimeter reading of 0. From the raw
 *   readings: processing interpolates each second, which blends a 0 with the readings either side.
 * @param {Map<number, {yaw, fwd, side, points, fitPx}>} [input.video] - Video motion by (corrected) second.
 * @returns {Array<{kind: 'track'|'video'|'bottom', start: number, end: number, seconds: number, line: (string|null), words: string}>}
 */
function marksOf({ rows, lines = [], segments = [], lostBottom = null, video = null }, L = MARK_LIMITS) {
    const n = rows.length;
    if (!n) return [];
    const lineAt = (s) => lines.find((l) => s >= l.start && s <= l.end)?.label ?? null;
    const inSegment = (s) => segments.some((g) => s >= g.start && s <= g.end);
    const onLine = rows.map((r) => lineAt(r.second) !== null && !inSegment(r.second));
    const out = [];
    const clock = (s) => new Date((s + 946684800) * 1000).toISOString().slice(11, 19);
    const push = (kind, a, b, words) => out.push({ kind, start: rows[a].second, end: rows[b].second, seconds: rows[b].second - rows[a].second + 1, line: lineAt(rows[a].second), words });

    // ---- the track against the compass, and too slow
    const { speed, angle, offRef } = trackSignals(rows, L);
    const slow = rows.map((_, i) => speed[i] !== null && speed[i] < L.slowMPerS);
    const off = rows.map((_, i) => offRef[i] !== null && Math.abs(offRef[i]) > L.offCompassDeg);
    for (const [a, b] of runsOf(rows.map((_, i) => onLine[i] && (slow[i] || off[i])), L.trackMinS, L.mergeGapS)) {
        let nSlow = 0; let nOff = 0;
        for (let i = a; i <= b; i++) { if (slow[i]) nSlow += 1; if (off[i]) nOff += 1; }
        push('track', a, b, nSlow >= nOff ? 'track barely moving' : 'track off the compass');
    }

    // ---- lost the bottom
    if (lostBottom?.size) for (const [a, b] of runsOf(rows.map((r) => lostBottom.has(r.second)), 1, L.mergeGapS)) push('bottom', a, b, 'altimeter lost the bottom');

    // ---- the video against the track
    if (video && video.size) {
        // The compass is turned by the dive's own median offset to the track while moving on lines.
        const moving = angle.filter((x, i) => x !== null && onLine[i] && speed[i] > L.slowMPerS).sort((p, q) => p - q);
        const offset = moving.length ? moving[Math.floor(moving.length / 2)] : 0;
        const usable = rows.map((r) => {
            const v = video.get(r.second);
            return Boolean(v && r.altitude && r.altitude > 0 && r.altitude <= L.videoMaxAltM && v.fitPx <= L.videoMaxFitPx && v.points >= L.videoMinPoints && r.heading !== null);
        });
        const vE = new Array(n).fill(0); const vN = new Array(n).fill(0);
        rows.forEach((r, i) => {
            if (!usable[i]) return;
            const v = video.get(r.second); const psi = rad(r.heading + offset);
            const V = v.fwd * r.altitude; const S = v.side * r.altitude;
            vE[i] = V * Math.sin(psi) + S * Math.cos(psi);
            vN[i] = V * Math.cos(psi) - S * Math.sin(psi);
        });
        const half = Math.floor(L.windowS / 2);
        const flag = new Array(n).fill(false);
        for (let i = half; i < n - half; i++) {
            let e = 0; let no = 0; let cnt = 0;
            for (let k = i - half; k < i + half; k++) if (usable[k]) { e += vE[k]; no += vN[k]; cnt += 1; }
            // A window counts when at least 7 of its 10 seconds are usable; the rest take the mean.
            if (cnt < 7) continue;
            const a = rows[i - half]; const b = rows[i + half];
            if (a.x === null || b.x === null) continue;
            const mis = Math.hypot((b.x - a.x) - (e * L.windowS) / cnt, (b.y - a.y) - (no * L.windowS) / cnt);
            flag[i] = onLine[i] && mis > L.videoMismatchM;
        }
        for (const [a, b] of runsOf(flag, L.videoMinS, L.mergeGapS)) push('video', a, b, 'video and track disagree');
    }
    return out.sort((p, q) => p.start - q.start).map((m) => ({ ...m, from: clock(m.start), to: clock(m.end) }));
}

module.exports = { MARK_LIMITS, runsOf, rollingMedian, trackSignals, marksOf };
