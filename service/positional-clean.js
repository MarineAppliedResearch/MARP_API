/**
 * Cleaning on the map (#405, R11, R12), as plain functions.
 *
 * A person picks seconds on the cleaning map -- a box, several boxes, single points or first to
 * last -- and the seconds become stretches: runs of consecutive seconds, each refilled with a
 * straight line by `applyCleaning`. These functions turn a pick into stretches, keep every line's
 * first and last point, say how far a replacement moves the track, and say when an earlier step
 * has changed since a decision was made.
 *
 * @fileoverview Cleaning's selection, protection, summary and staleness rules.
 * @module service/positional-clean
 */

'use strict';

/**
 * Runs of consecutive seconds.
 *
 * @param {Iterable<number>} seconds - In any order, repeats allowed.
 * @returns {{start: number, end: number}[]} Inclusive, in time order.
 */
function stretchesOf(seconds) {
    const sorted = [...new Set([...seconds].map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    const out = [];
    for (const s of sorted) {
        const last = out[out.length - 1];
        if (last && s === last.end + 1) last.end = s;
        else out.push({ start: s, end: s });
    }
    return out;
}

/**
 * Take every line's first and last second out of a pick: they anchor the line and are never
 * removed (R11).
 *
 * @param {Iterable<number>} seconds
 * @param {{label: string, start: number, end: number}[]} lines
 * @returns {{seconds: number[], protected: {line: string, second: number, which: 'first'|'last'}[]}}
 */
function protectLineEnds(seconds, lines) {
    const ends = new Map();
    for (const l of lines) {
        ends.set(l.start, { line: l.label, which: 'first' });
        if (!ends.has(l.end)) ends.set(l.end, { line: l.label, which: 'last' });
    }
    const kept = [];
    const protectedOnes = [];
    for (const s of new Set(seconds)) {
        if (ends.has(s)) protectedOnes.push({ ...ends.get(s), second: s });
        else kept.push(s);
    }
    return { seconds: kept.sort((a, b) => a - b), protected: protectedOnes.sort((a, b) => a.second - b.second) };
}

/** The line a second falls in, or null when it is between lines. */
function lineOf(second, lines) {
    const l = lines.find((x) => second >= x.start && second <= x.end);
    return l ? l.label : null;
}

const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * What each stretch's replacement does: how long the straight line is, and the furthest any
 * removed second moves from where the track had it.
 *
 * @param {Map<number, {x: number, y: number}>} before - The track as it is.
 * @param {Map<number, {x: number|null, y: number|null}>} after - The track with the stretches refilled.
 * @param {{start: number, end: number}[]} stretches
 * @param {{label: string, start: number, end: number}[]} lines
 */
function summarise(before, after, stretches, lines) {
    return stretches.map((st) => {
        const from = after.get(st.start - 1);
        const to = after.get(st.end + 1);
        // At the very start or end of the dive there is nothing to draw the line from.
        const drawn = Boolean(from && to && from.x !== null && to.x !== null);
        let maxShiftM = 0;
        for (let s = st.start; s <= st.end; s += 1) {
            const b = before.get(s);
            const a = after.get(s);
            if (b && a && b.x !== null && a.x !== null) maxShiftM = Math.max(maxShiftM, gap(a, b));
        }
        return {
            start: st.start, end: st.end, seconds: st.end - st.start + 1, line: lineOf(st.start, lines),
            drawn, lengthM: drawn ? round(gap(from, to)) : null, maxShiftM: drawn ? round(maxShiftM) : null,
            // Which side has no good point to draw from, when it cannot be drawn.
            missing: drawn ? null : (!from || from.x === null) && (!to || to.x === null) ? 'both' : (!from || from.x === null) ? 'before' : 'after',
        };
    });
}

const round = (v) => Math.round(v * 100) / 100;

/**
 * Why a cleaning decision needs another look: what changed between the run it was made (or last
 * checked) on and the dive's current run. Empty when nothing did. Cleaning itself is not compared
 * -- every confirmation makes a new run.
 *
 * @param {object|null} then - The run the decision was made or checked on.
 * @param {object} now - The dive's current run.
 * @returns {string[]} Plain sentences.
 */
function whatChanged(then, now) {
    if (!then || !now || then.id === now.id) return [];
    const ids = (v) => JSON.stringify([...(v || [])].sort((a, b) => a - b));
    const SOURCE = { sm_osd: 'SM and OSD', hypack: 'Hypack raw', bridge: 'Bridge' };
    const out = [];
    if (then.source !== now.source) out.push(`the positions now come from ${SOURCE[now.source]}, not ${SOURCE[then.source]}`);
    // Fix steps by version: an edited, added or withdrawn step is a change (R8). Runs from before fix
    // steps carry only their corrections.
    const steps = (run) => (run.fixes_applied?.length || !run.corrections_applied?.length ? (run.fixes_applied || []).map((f) => f.stepId) : run.corrections_applied);
    if (ids(steps(then)) !== ids(steps(now))) out.push('the fix steps changed');
    if (JSON.stringify(then.settings) !== JSON.stringify(now.settings)) out.push('the processing settings changed');
    if (then.vehicle_version_id !== now.vehicle_version_id) out.push("the ROV's version changed");
    if (then.code_version !== now.code_version) out.push(`MARP's processing was updated (${then.code_version} to ${now.code_version})`);
    return out;
}

/**
 * Of the videos that started before a moment, the ones still recording at it, and how far into
 * each it is (R11). `lengthS` is the length the video server reports; a video it does not have
 * (`inServer` false) cannot be played, so it is named rather than offered.
 *
 * @param {Date} at - The moment.
 * @param {Array<{videoSource, jellyfinItemId, recordedStart, clockFrom, lengthS, inServer}>} candidates
 * @returns {{videos: Array, message: (string|null)}}
 */
function videosAt(at, candidates) {
    const videos = [];
    const missing = [];
    for (const v of candidates) {
        const intoS = (at.getTime() - new Date(v.recordedStart).getTime()) / 1000;
        if (intoS < 0) continue;
        if (!v.inServer) { missing.push(v.videoSource); continue; }
        // A length the server does not know is not a reason to hide the video.
        if (v.lengthS == null || intoS < v.lengthS) {
            videos.push({ videoSource: v.videoSource, jellyfinItemId: v.jellyfinItemId, recordedStart: v.recordedStart, clockFrom: v.clockFrom, momentS: intoS, lengthS: v.lengthS });
        }
    }
    const time = at.toISOString().slice(11, 19);
    const message = videos.length ? null : missing.length
        ? `No video in the video server was recording at ${time} UTC. MARP knows ${missing.join(', ')}, but the video server does not have ${missing.length === 1 ? 'it' : 'them'}.`
        : `No video MARP knows was recording at ${time} UTC.`;
    return { videos, message };
}

module.exports = { stretchesOf, protectLineEnds, lineOf, summarise, whatChanged, videosAt };
