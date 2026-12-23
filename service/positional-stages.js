'use strict';
/**
 * The stages of a positional processing run, as the Process page shows them (#405, 2026-12-22):
 * the 5.8 scripts' steps in the order MARP shows them, each with the number that matters.
 *
 * A stage is only graded where the reference gives a number (Isaac, 2026-12-22): the manual's
 * checks (a second moving more than 2 m, deeper than 700 m, a line without seconds), the fix
 * counts agreed for R8, and dives over midnight. Everything else is shown as figures for a
 * person to judge -- no threshold nobody set, the same rule the QA/QC checks follow.
 *
 * What a stage did comes from the run's report (positional-process.js); this module only judges it.
 * Every word here is short on purpose: the page shows a value and a status, never a paragraph.
 *
 * @fileoverview Stage list and checks for the Process page.
 * @module service/positional-stages
 */

const { QA_DEFAULTS } = require('./positional-qa');

/**
 * The stages, in order, with the 5.8 script each one replaces. `setting` is the number a person
 * may change for it; `check` says whether the stage is graded at all.
 */
const STAGES = [
    { key: 'fixes', name: 'Apply fixes', script: 'saved fixes', check: true },
    // Labelling second (Isaac, 2026-12-22): it tags each second by time from the tables and never
    // moves a position, so nothing waits on the smoothing for it, as it did in 5.8.
    { key: 'labels', name: 'Label lines, stops', script: 'Label_Line_Numbers · Label_Stop_Pulls', check: true },
    { key: 'crop', name: 'Crop to the dive', script: 'Crop_Data', check: true },
    { key: 'repeats', name: 'Drop repeats', script: 'Sort_Input · Remove_Duplicates' },
    { key: 'jumps', name: 'Remove jumps', script: 'Remove_Outliers', setting: 'outlierLimitM' },
    { key: 'fill', name: 'Fill each second', script: 'Interpolate' },
    { key: 'smooth', name: 'Smooth X/Y', script: 'XY_Smooth', setting: 'smoothWindow' },
    { key: 'sensors', name: 'Join sensors', script: 'Merge_OSDHeading_toSM', setting: 'maxDepthM', check: true },
    { key: 'distance', name: 'Distance, lat/long', script: 'XY_Distance · AddLatLong', setting: 'maxDistanceM', check: true },
    // Not a 5.8 step (R19): where the compass, the altimeter or the video disagree with the track.
    { key: 'marks', name: 'Places to look', script: 'compass · altimeter · video', check: true },
];

/** The manual's check numbers; a cruise or dive may set its own. */
const CHECK_DEFAULTS = { maxDistanceM: QA_DEFAULTS.maxDistanceM, maxDepthM: QA_DEFAULTS.maxDepthM };

/** "At midnight" means within this many seconds of it: how midnight is recognised, not a quality limit. */
const AT_MIDNIGHT_S = 120;

const clock = (second) => (second === null || second === undefined ? '' : new Date((second + 946684800) * 1000).toISOString().slice(11, 19));
const dur = (s) => { const v = Math.round(s); return v >= 3600 ? `${Math.floor(v / 3600)} h ${Math.floor((v % 3600) / 60)} m` : v >= 60 ? `${Math.floor(v / 60)} m ${v % 60} s` : `${v} s`; };
const n = (v) => Number(v || 0).toLocaleString('en-US');

/**
 * Each stage judged: `status` is ok (its check passed), look (its check failed), info (figures
 * only, nothing to grade) or none (nothing to do); `value` is a few words for the cell; `findings`
 * are short lines for the stage panel, each with the second to open the map at.
 *
 * @param {object} report - The run's report: crop, repeats, jumps, fill, smooth, sensors, labels, distance, fixes.
 * @param {{start: number, end: number}} window - The dive's first and last second.
 * @param {{maxDistanceM?: number, maxDepthM?: number}} [limits] - The cruise's or dive's own check numbers.
 */
function judge(report, window, limits = {}) {
    const L = { ...CHECK_DEFAULTS, ...limits };
    const out = {};
    const r = report || {};
    const ok = (text, at) => ({ status: 'ok', text, at });
    const look = (text, at) => ({ status: 'look', text, at });
    const info = (text, at) => ({ status: 'info', text, at });
    const graded = (f) => (f.some((x) => x.status === 'look') ? 'look' : f.some((x) => x.status === 'ok') ? 'ok' : 'info');

    // ---- fixes: a fix for another file catches nothing here, and that is not a problem; a fix
    // catching a different number than last run is (R8).
    if (r.fixes) {
        const hit = r.fixes.applied.filter((x) => x.caught);
        const f = hit.map((x) => ok(`${x.name}: ${n(x.caught)}`));
        for (const w of r.fixes.warnings || []) f.push(look(w));
        out.fixes = { status: f.some((x) => x.status === 'look') ? 'look' : hit.length ? 'ok' : 'none',
            value: hit.length ? `${n(hit.reduce((t, x) => t + x.caught, 0))} changed` : 'none', findings: f };
    }
    // ---- labels: the manual's line checks.
    if (r.labels) {
        const l = r.labels; const f = [];
        for (const x of l.empty) f.push(look(`Line ${x}: no seconds`));
        for (const x of l.clipped) f.push(look(`Line ${x.line}: ${x.which} outside the track`, x.at));
        f.push(ok(`${l.lines} lines · ${l.stops} stops, pulls, offs`));
        out.labels = { status: graded(f), value: `${l.lines} line${l.lines === 1 ? '' : 's'}`, findings: f };
    }
    // ---- crop: figures, and the midnight check (Isaac, 2026-12-22) -- readings stopping or starting
    // at the midnight inside a dive mean a file whose date did not change, or a dive ended on the wrong day.
    if (r.crop) {
        const c = r.crop; const f = [];
        if (c.inside === 0) f.push(look('No readings in the dive'));
        const late = c.firstReading === null ? 0 : c.firstReading - window.start;
        const early = c.lastReading === null ? 0 : window.end - c.lastReading;
        if (late > 0) f.push(info(`Track starts ${dur(late)} after the dive`, c.firstReading));
        if (early > 0) f.push(info(`Track ends ${dur(early)} before the dive`, c.lastReading));
        const midnight = Math.ceil((window.start + 1) / 86400) * 86400;
        if (midnight <= window.end) {
            const day = (sec) => new Date((sec + 946684800) * 1000).toISOString().slice(5, 10);
            const stops = c.lastReading !== null && c.lastReading < midnight && midnight - c.lastReading <= AT_MIDNIGHT_S && window.end - midnight > AT_MIDNIGHT_S;
            const starts = c.firstReading !== null && c.firstReading >= midnight && c.firstReading - midnight <= AT_MIDNIGHT_S && midnight - window.start > AT_MIDNIGHT_S;
            if (stops) f.push(look('Readings stop at midnight', c.lastReading));
            if (starts) f.push(look('Readings start at midnight', c.firstReading));
            if (!stops && !starts) f.push(ok(`Crosses midnight UTC (${day(window.start)} to ${day(window.end)})`));
        }
        f.push(info(`${n(c.inside)} readings in · ${n(c.outside)} outside`));
        out.crop = { status: graded(f), value: dur(c.windowSeconds), findings: f };
    }
    // ---- figures only
    if (r.repeats) {
        const p = r.repeats;
        out.repeats = { status: 'info', value: `${n(p.repeated)} repeated`,
            findings: [info(`${n(p.repeated)} repeated fixes (${p.repeatedPct}%)`), info(`${n(p.sameTime)} same time`), ...(p.noXY ? [info(`${n(p.noXY)} with no X/Y`)] : [])] };
    }
    if (r.jumps) {
        const j = r.jumps;
        out.jumps = { status: 'info', value: `${n(j.removed)} removed`, where: j.where,
            findings: [info(`${j.removedPct}% removed`), ...(j.longest ? [info(`Longest ${dur(j.longest.seconds)} at ${clock(j.longest.start)}`, j.longest.start)] : []), info(`${n(j.stretches)} stretches`)] };
    }
    if (r.fill) {
        const l = r.fill.longestGap;
        out.fill = { status: 'info', value: `${r.fill.filledPct}% filled`,
            findings: [info(`${r.fill.filledPct}% of seconds filled`), ...(l ? [info(`Longest gap ${dur(l.seconds)} at ${clock(l.start)}`, l.start)] : [])] };
    }
    if (r.smooth) {
        out.smooth = { status: 'info', value: `max ${r.smooth.maxShiftM} m`,
            findings: [info(`Moved a second ${r.smooth.maxShiftM} m at ${clock(r.smooth.at)}`, r.smooth.at), ...(r.smooth.over !== undefined ? [info(`${n(r.smooth.over)} s moved over 5 m`)] : [])] };
    }
    // ---- sensors: the manual's depth check; the coverage is a figure.
    if (r.sensors) {
        const s = r.sensors; const total = r.fill?.seconds || 0; const f = [];
        const pct = total ? Math.round(((total - s.missing) / total) * 1000) / 10 : 0;
        if (s.maxDepth !== undefined && s.maxDepth !== null) {
            f.push(s.maxDepth > L.maxDepthM ? look(`Deepest ${s.maxDepth} m at ${clock(s.maxDepthAt)}: over ${L.maxDepthM} m`, s.maxDepthAt) : ok(`Deepest ${s.maxDepth} m`, s.maxDepthAt));
        }
        f.push(info(s.missing ? `${n(s.missing)} s without sensors` : 'Every second has sensors', s.longestGap?.start));
        out.sensors = { status: graded(f), value: `${pct}%`, findings: f };
    }
    // ---- distance: the manual's "about 2 m a second".
    if (r.distance) {
        const d = r.distance;
        const over = d.steps ? d.steps.filter(([, m]) => m > L.maxDistanceM) : null;
        const fast = over ? over.length : d.fast;
        const at = over ? over[0]?.[0] : d.fastAt;
        out.distance = { status: fast ? 'look' : 'ok', value: fast ? `${n(fast)} over ${L.maxDistanceM} m` : `max ${d.maxStepM} m`,
            findings: [fast ? look(`${n(fast)} s moved over ${L.maxDistanceM} m`, at) : ok(`Max ${d.maxStepM} m in a second`, d.maxAt),
                info(d.noLatLon ? `${n(d.noLatLon)} s without lat/long` : 'Every second has lat/long')] };
    }
    // ---- places to look (R19): not a pass or fail -- each is somewhere a person should look.
    if (r.marks) {
        const list = r.marks.list || [];
        const look = list.filter((m) => m.kind !== 'bottom');
        const bottom = list.filter((m) => m.kind === 'bottom');
        out.marks = { status: look.length ? 'look' : 'ok', value: look.length ? `${look.length} place${look.length === 1 ? '' : 's'}` : 'none',
            findings: [...look.slice(0, 12).map((m) => ({ status: 'look', text: `${m.from} ${m.line ? `line ${m.line} ` : ''}· ${m.words} · ${m.seconds} s`, at: m.start })),
                ...(look.length > 12 ? [info(`and ${look.length - 12} more on the map`)] : []),
                ...(bottom.length ? [info(`Altimeter lost the bottom ${bottom.length} time${bottom.length === 1 ? '' : 's'}`, bottom[0].start)] : [])] };
    }
    return out;
}

module.exports = { STAGES, CHECK_DEFAULTS, AT_MIDNIGHT_S, judge };
