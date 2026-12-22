'use strict';
/**
 * The stages of a positional processing run, as the Process page shows them (#405, 2026-12-22):
 * the 5.8 scripts' steps in the order MARP runs them, each with the number that matters and a
 * check that says whether a person should look.
 *
 * What a stage did comes from the run's report (positional-process.js); this module only judges it.
 * Every word here is short on purpose: the page shows a value and a status, never a paragraph.
 *
 * @fileoverview Stage list and checks for the Process page.
 * @module service/positional-stages
 */

/** The stages, in the order they run, with the 5.8 script each one replaces. */
const STAGES = [
    { key: 'fixes', name: 'Apply fixes', script: 'saved fixes' },
    // Labelling first (Isaac, 2026-12-22): it tags each second by time from the tables and never
    // moves a position, so nothing waits on the smoothing for it, as it did in 5.8.
    { key: 'labels', name: 'Label lines, stops', script: 'Label_Line_Numbers · Label_Stop_Pulls' },
    { key: 'crop', name: 'Crop to the dive', script: 'Crop_Data' },
    { key: 'repeats', name: 'Drop repeats', script: 'Sort_Input · Remove_Duplicates' },
    { key: 'jumps', name: 'Remove jumps', script: 'Remove_Outliers', setting: 'outlierLimitM' },
    { key: 'fill', name: 'Fill each second', script: 'Interpolate' },
    { key: 'smooth', name: 'Smooth X/Y', script: 'XY_Smooth', setting: 'smoothWindow' },
    { key: 'sensors', name: 'Join sensors', script: 'Merge_OSDHeading_toSM' },
    { key: 'distance', name: 'Distance, lat/long', script: 'XY_Distance · AddLatLong' },
];

/**
 * Where a check says "look". These are first guesses (2026-12-22), not rules from the manual;
 * a check only asks for a look, it never changes the data.
 */
const LIMITS = {
    lateStartS: 60,       // the track starts this long after the dive's start time
    jumpsPct: 5,          // more of the readings than this removed as jumps
    jumpStretchS: 30,     // one stretch of removed readings longer than this
    fillGapS: 120,        // one stretch made up by interpolation longer than this
    smoothShiftM: 25,     // smoothing moved a second further than this (5 m flagged nearly every dive)
    smoothNoteM: 5,       // seconds moved further than this are counted, not flagged
    sensorGapS: 60,       // seconds with a position and no sensors
    fastMPerS: 2,         // the QA check's own limit for a second's move
};

const clock = (second) => (second === null || second === undefined ? '' : new Date((second + 946684800) * 1000).toISOString().slice(11, 19));
const dur = (s) => { const v = Math.round(s); return v >= 3600 ? `${Math.floor(v / 3600)} h ${Math.floor((v % 3600) / 60)} m` : v >= 60 ? `${Math.floor(v / 60)} m ${v % 60} s` : `${v} s`; };
const n = (v) => Number(v || 0).toLocaleString('en-US');

/**
 * Each stage judged: `status` is ok, look or none (nothing to do); `value` is a few words for the
 * cell; `findings` are short lines for the stage panel, each with the second to open the map at.
 *
 * @param {object} report - The run's report: crop, repeats, jumps, fill, smooth, sensors, labels, distance, fixes.
 * @param {{start: number, end: number}} window - The dive's first and last second.
 * @returns {Object<string, {status: string, value: string, findings: Array<{status: string, text: string, at?: number}>}>}
 */
function judge(report, window) {
    const out = {};
    const r = report || {};
    const ok = (text, at) => ({ status: 'ok', text, at });
    const look = (text, at) => ({ status: 'look', text, at });

    // ---- fixes
    if (r.fixes) {
        // A fix for another file or dive catches nothing here, and that is not a problem; a fix
        // catching a different number than last run is (R8).
        const hit = r.fixes.applied.filter((x) => x.caught);
        const caught = hit.reduce((t, f) => t + f.caught, 0);
        const f = hit.map((x) => ok(`${x.name}: ${n(x.caught)}`));
        for (const w of r.fixes.warnings || []) f.push(look(w));
        out.fixes = { status: f.some((x) => x.status === 'look') ? 'look' : hit.length ? 'ok' : 'none', value: hit.length ? `${n(caught)} changed` : 'none', findings: f };
    }
    // ---- crop
    if (r.crop) {
        const c = r.crop; const f = [];
        const late = c.firstReading === null ? null : c.firstReading - window.start;
        const early = c.lastReading === null ? null : window.end - c.lastReading;
        if (late !== null && late > LIMITS.lateStartS) f.push(look(`Track starts ${dur(late)} late`, c.firstReading));
        if (early !== null && early > LIMITS.lateStartS) f.push(look(`Track ends ${dur(early)} early`, c.lastReading));
        if (c.inside === 0) f.push(look('No readings in the dive'));
        // Over midnight (Isaac, 2026-12-22): say so, and ask for a look when the readings stop at the
        // midnight inside the dive -- a file whose date did not change, or a dive ended on the wrong day.
        const midnight = Math.ceil((window.start + 1) / 86400) * 86400;
        if (midnight <= window.end) {
            f.push(ok(`Crosses midnight UTC (${new Date((window.start + 946684800) * 1000).toISOString().slice(5, 10)} to ${new Date((window.end + 946684800) * 1000).toISOString().slice(5, 10)})`));
            if (c.lastReading !== null && c.lastReading < midnight && midnight - c.lastReading <= 120 && window.end - midnight > LIMITS.lateStartS) f.push(look('Readings stop at midnight', c.lastReading));
            if (c.firstReading !== null && c.firstReading >= midnight && c.firstReading - midnight <= 120 && midnight - window.start > LIMITS.lateStartS) f.push(look('Readings start at midnight', c.firstReading));
        }
        f.push(ok(`${n(c.inside)} readings in · ${n(c.outside)} outside`));
        out.crop = { status: f.some((x) => x.status === 'look') ? 'look' : 'ok', value: dur(c.windowSeconds), findings: f };
    }
    // ---- repeats
    if (r.repeats) {
        const p = r.repeats;
        out.repeats = { status: 'ok', value: `${n(p.repeated)} repeated`,
            findings: [ok(`${n(p.repeated)} repeated fixes (${p.repeatedPct}%)`), ok(`${n(p.sameTime)} same time`), ...(p.noXY ? [ok(`${n(p.noXY)} with no X/Y`)] : [])] };
    }
    // ---- jumps
    if (r.jumps) {
        const j = r.jumps; const f = [];
        f.push(j.removedPct > LIMITS.jumpsPct ? look(`${j.removedPct}% removed`) : ok(`${j.removedPct}% removed`));
        if (j.longest) f.push(j.longest.seconds > LIMITS.jumpStretchS ? look(`Longest ${dur(j.longest.seconds)} at ${clock(j.longest.start)}`, j.longest.start) : ok(`Longest ${dur(j.longest.seconds)}`, j.longest.start));
        f.push(ok(`${n(j.stretches)} stretches`));
        out.jumps = { status: f.some((x) => x.status === 'look') ? 'look' : 'ok', value: `${n(j.removed)} removed`, findings: f, where: j.where };
    }
    // ---- fill
    if (r.fill) {
        const l = r.fill.longestGap; const f = [ok(`${r.fill.filledPct}% of seconds filled`)];
        if (l) f.push(l.seconds > LIMITS.fillGapS ? look(`Gap ${dur(l.seconds)} at ${clock(l.start)}`, l.start) : ok(`Longest gap ${dur(l.seconds)}`, l.start));
        out.fill = { status: f.some((x) => x.status === 'look') ? 'look' : 'ok', value: l && l.seconds > LIMITS.fillGapS ? `gap ${dur(l.seconds)}` : `${r.fill.filledPct}% filled`, findings: f };
    }
    // ---- smooth
    if (r.smooth) {
        const m = r.smooth.maxShiftM;
        out.smooth = { status: m > LIMITS.smoothShiftM ? 'look' : 'ok', value: `max ${m} m`,
            findings: [m > LIMITS.smoothShiftM ? look(`Moved a second ${m} m at ${clock(r.smooth.at)}`, r.smooth.at) : ok(`Moved at most ${m} m`, r.smooth.at),
                ...(r.smooth.over !== undefined ? [ok(`${n(r.smooth.over)} s moved over ${LIMITS.smoothNoteM} m`)] : [])] };
    }
    // ---- sensors
    if (r.sensors) {
        const s = r.sensors; const total = r.fill?.seconds || 0;
        const pct = total ? Math.round(((total - s.missing) / total) * 1000) / 10 : 0;
        const f = s.missing > LIMITS.sensorGapS ? [look(`${n(s.missing)} s without sensors`, s.longestGap?.start)] : [ok(s.missing ? `${n(s.missing)} s without sensors` : 'Every second has sensors')];
        if (s.longestGap && s.missing > LIMITS.sensorGapS) f.push(look(`Longest ${dur(s.longestGap.seconds)} at ${clock(s.longestGap.start)}`, s.longestGap.start));
        out.sensors = { status: s.missing > LIMITS.sensorGapS ? 'look' : 'ok', value: `${pct}%`, findings: f };
    }
    // ---- labels
    if (r.labels) {
        const l = r.labels; const f = [];
        for (const x of l.empty) f.push(look(`Line ${x}: no seconds`));
        for (const x of l.clipped) f.push(look(`Line ${x.line}: ${x.which} outside the track`, x.at));
        f.push(ok(`${l.lines} lines · ${l.stops} stops, pulls, offs`));
        out.labels = { status: f.some((x) => x.status === 'look') ? 'look' : 'ok', value: `${l.lines} line${l.lines === 1 ? '' : 's'}`, findings: f };
    }
    // ---- distance and lat/long
    if (r.distance) {
        const d = r.distance;
        out.distance = { status: d.fast ? 'look' : 'ok', value: d.fast ? `${n(d.fast)} over ${LIMITS.fastMPerS} m/s` : `max ${d.maxStepM} m/s`,
            findings: [d.fast ? look(`${n(d.fast)} s moved over ${LIMITS.fastMPerS} m`, d.fastAt) : ok(`Max ${d.maxStepM} m in a second`, d.maxAt), ok(d.noLatLon ? `${n(d.noLatLon)} s without lat/long` : 'Every second has lat/long')] };
    }
    return out;
}

module.exports = { STAGES, LIMITS, judge };
