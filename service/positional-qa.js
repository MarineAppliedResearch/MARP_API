/**
 * The QA/QC checks from the positional processing manual's checklist, run on a processed dive
 * (#405, R15). Each finding is a plain sentence for the biologist on the dashboard.
 *
 * Where the manual gives a number it is a check that passes or warns, with the number as a
 * setting: depth under 700 m, distance moved under about 2 m a second. Where the manual says it
 * depends on the project -- line lengths "around 500 m", forward range "mostly 1-10 m" -- the
 * figures are shown for a person to judge, not graded against a threshold nobody set.
 *
 * Checks the old Access workflow needed and MARP cannot fail (a duplicate second, a date outside
 * the dive) are not repeated here: one row per second per dive is the table's key, and processing
 * crops to the dive.
 *
 * @fileoverview QA/QC checks for positional processing.
 * @module service/positional-qa
 */

'use strict';

/** The manual's numbers. */
const QA_DEFAULTS = { maxDistanceM: 2, maxDepthM: 700, forwardRangeMinM: 1, forwardRangeMaxM: 10, maxDepthJumpM: 5 };

/**
 * Starting ranges for the sensor readings, in the units the OSD files carry (2026-12-23). The
 * manual gives none -- "all values will depend on the project" -- so these are MARP's own, chosen
 * wide enough to pass any ordinary reading and narrow enough to catch a sensor's error values: a
 * -127 or 85 temperature, a 0 from a sensor not yet reporting, a reading ten times too large.
 * Each end is a setting, changed for a cruise or a dive (`temperatureMin`, `temperatureMax`).
 */
const SENSOR_RANGES = {
    temperature: [1, 30],
    conductivity: [1000, 70000],
    total_dissolved_solids: [1000, 50000],
    salinity: [1, 40],
    specific_gravity: [1.001, 1.05],
    dissolved_oxygen: [0.01, 20],
    o2_saturation: [0.01, 200],
};
/** Each range as two settings, with its default. */
const RANGE_DEFAULTS = Object.fromEntries(Object.entries(SENSOR_RANGES).flatMap(([c, [lo, hi]]) => [[`${c}Min`, lo], [`${c}Max`, hi]]));
const RANGE_NAMES = { temperature: 'Temperature', conductivity: 'Conductivity', total_dissolved_solids: 'TDS', salinity: 'Salinity',
    specific_gravity: 'Specific gravity', dissolved_oxygen: 'Dissolved oxygen', o2_saturation: 'O2 saturation' };
const clock = (second) => new Date((second + 946684800) * 1000).toISOString().slice(11, 19);

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A depth as a person reads it: to a tenth of a metre. */
const m1 = (v) => Math.round(v * 10) / 10;

/**
 * @param {object} input
 * @param {{second: number, x: ?number, y: ?number, depth_m: ?number, forward_range_m: ?number}[]} input.rows -
 *   The dive's processed seconds in order.
 * @param {{distance_m: ?number}[]} input.derived - positional-derived's result for the same rows.
 * @param {{label: string, start: number, end: number, site?: ?string}[]} input.lines - The dive's lines, in seconds, with
 *   their site code (null for none; leave it out to skip the site check).
 * @param {{width_midscreen: number, width_bottomscreen: number}|null} input.version
 * @param {object} [input.settings]
 * @returns {{scope: string, check: string, status: 'ok'|'warning'|'info', message: string, line?: string, data?: object}[]}
 *   `line` names the line a finding is about; `data` carries its figures for a summary table.
 */
function checkDive({ rows, derived, lines, version, settings = {} }) {
    const s = { ...QA_DEFAULTS, ...RANGE_DEFAULTS, ...settings };
    const out = [];
    const add = (scope, check, status, message, extra = {}) => out.push({ scope, check, status, message, ...extra });
    const at = new Map(rows.map((r, i) => [r.second, i]));

    // The vehicle version's constants: bottom of the screen is narrower than mid-screen.
    if (!version) {
        add('dive', 'screen widths', 'warning', 'This ROV has no screen-width constants for the dive\'s date, so widths and areas are blank.');
    } else if (!(version.width_bottomscreen < version.width_midscreen)) {
        add('dive', 'screen widths', 'warning', `The bottom-screen constant (${version.width_bottomscreen}) is not smaller than the mid-screen constant (${version.width_midscreen}).`);
    }

    // Depth.
    const deep = rows.filter((r) => r.depth_m !== null && r.depth_m !== undefined && r.depth_m > s.maxDepthM);
    add('dive', 'depth', deep.length ? 'warning' : 'ok', deep.length
        ? `${plural(deep.length, 'second')} deeper than ${s.maxDepthM} m (first at ${deep[0].second}).`
        : `No second deeper than ${s.maxDepthM} m.`);

    // Above the sea surface: a depth below 0 is a sensor error on any project, so it has no setting
    // (2026-12-24: CAMPA 2026-B read -26.6 m for four minutes, and -18.9 m for one second mid-dive).
    const above = rows.filter((r) => r.depth_m !== null && r.depth_m !== undefined && r.depth_m < 0);
    add('dive', 'above the surface', above.length ? 'warning' : 'ok', above.length
        ? `${plural(above.length, 'second')} read a depth above the surface (first at ${clock(above[0].second)} UTC: ${m1(above[0].depth_m)} m; shallowest ${m1(Math.min(...above.map((r) => r.depth_m)))} m).`
        : 'No second reads a depth above the surface.', { data: { seconds: above.length } });

    // A depth that changes more in one second than the vehicle can move: a single bad reading.
    // Measured between consecutive seconds only, so a gap in the record is not a jump.
    const jumps = [];
    for (let i = 1; i < rows.length; i++) {
        const a = rows[i - 1]; const b = rows[i];
        if (b.second - a.second !== 1 || a.depth_m === null || a.depth_m === undefined || b.depth_m === null || b.depth_m === undefined) continue;
        if (Math.abs(b.depth_m - a.depth_m) > s.maxDepthJumpM) jumps.push(b);
    }
    add('dive', 'depth jumps', jumps.length ? 'warning' : 'ok', jumps.length
        ? `${plural(jumps.length, 'second')} where the depth changed by more than ${s.maxDepthJumpM} m from the second before (first at ${clock(jumps[0].second)} UTC: ${m1(jumps[0].depth_m)} m).`
        : `The depth never changed by more than ${s.maxDepthJumpM} m in a second.`, { data: { seconds: jumps.length } });

    // Each sensor inside its range. A sensor with no readings on the dive is not judged.
    for (const column of Object.keys(SENSOR_RANGES)) {
        const lo = s[`${column}Min`]; const hi = s[`${column}Max`];
        const read = rows.filter((r) => r[column] !== null && r[column] !== undefined);
        if (!read.length) continue;
        const out = read.filter((r) => r[column] < lo || r[column] > hi);
        const name = RANGE_NAMES[column].toLowerCase();
        // Out of range first, whatever the cause; a sensor that gave one value all dive long (often
        // 0) then says so, rather than naming the first of thousands of identical seconds.
        const one = out.length === read.length && read.every((r) => r[column] === read[0][column]);
        const lead = `${plural(out.length, 'second')} with ${name} outside ${lo} to ${hi}`;
        add('dive', `${name} range`, out.length ? 'warning' : 'ok', one
            ? `${lead}: every reading on this dive is ${read[0][column]}.`
            : out.length
                ? `${lead} (first at ${clock(out[0].second)} UTC: ${out[0][column]}).`
                : `Every ${name} reading is within ${lo} to ${hi}.`, { data: { column, outside: out.length, of: read.length, ...(one ? { all: read[0][column] } : {}) } });
    }

    // The same position at two different seconds.
    const seen = new Map();
    let repeated = 0;
    for (const r of rows) {
        if (r.x === null || r.x === undefined) continue;
        const key = `${r.x}|${r.y}`;
        if (seen.has(key)) repeated += 1; else seen.set(key, r.second);
    }
    add('dive', 'repeated positions', repeated ? 'warning' : 'ok', repeated
        ? `${plural(repeated, 'second')} share an exact position with an earlier second.`
        : 'No two seconds share an exact position.');

    for (const line of lines) {
        const scope = `line ${line.label}`;
        const about = { line: line.label };
        const idx = [];
        for (let t = line.start; t <= line.end; t++) if (at.has(t)) idx.push(at.get(t));
        const expected = line.end - line.start + 1;
        const withPosition = idx.filter((i) => rows[i].x !== null && rows[i].x !== undefined);

        // Start, end and number of seconds against the line table.
        const first = idx.length ? rows[idx[0]].second : null;
        const last = idx.length ? rows[idx[idx.length - 1]].second : null;
        if (first === line.start && last === line.end && withPosition.length === expected) {
            add(scope, 'line times', 'ok', `All ${expected} seconds from the line table's start to its end have a position.`, { ...about, data: { seconds: expected } });
        } else {
            const parts = [];
            if (first === null) parts.push('has no processed seconds at all');
            else {
                if (first !== line.start) parts.push(`starts ${first - line.start} s after the line table's start`);
                if (last !== line.end) parts.push(`ends ${line.end - last} s before the line table's end`);
            }
            if (withPosition.length !== expected) parts.push(`${withPosition.length} of ${expected} seconds have a position`);
            add(scope, 'line times', 'warning', `The line ${parts.join('; ')}.`, { ...about, data: { seconds: withPosition.length, expected } });
        }

        // A transit filed as a survey line: its label says transit, as the loader reads one ("Transit 2",
        // "PP07t", a bare "t"). It is left out of the models' runs and counted as survey effort (2026-12-24).
        if (/transit/i.test(line.label) || /^t$|\dt\d*$/i.test(line.label)) {
            add(scope, 'transit as a survey line', 'warning', 'The line is labelled as a transit but is filed as a survey line.', about);
        }

        // A line belongs to a site: without one it is left out of every site and MPA-pair summary.
        if (line.site !== undefined) {
            add(scope, 'site', line.site ? 'ok' : 'warning', line.site ? `The line is at site ${line.site}.` : 'The line has no site.', about);
        }

        // Survey lines run on the bottom: a depth of 0 or above the surface, or none, on a line is wrong.
        const noDepth = idx.filter((i) => rows[i].depth_m === null || rows[i].depth_m === undefined).length;
        const shallow = idx.filter((i) => rows[i].depth_m !== null && rows[i].depth_m !== undefined && rows[i].depth_m <= 0);
        const bits = [];
        if (shallow.length) bits.push(`${plural(shallow.length, 'second')} read a depth of 0 m or above the surface (first at ${clock(rows[shallow[0]].second)} UTC)`);
        if (noDepth) bits.push(`${plural(noDepth, 'second')} have no depth`);
        add(scope, 'depth on the line', bits.length ? 'warning' : 'ok', bits.length ? `${bits.join('; ')}.` : 'Every second on the line has a depth below the surface.',
            { ...about, data: { zeroOrAbove: shallow.length, missing: noDepth } });

        // Distance moved: too far in a second, or not at all after the line's first second.
        const far = idx.filter((i) => (derived[i].distance_m ?? 0) > s.maxDistanceM);
        add(scope, 'distance moved', far.length ? 'warning' : 'ok', far.length
            ? `${plural(far.length, 'second')} moved more than ${s.maxDistanceM} m.`
            : `No second moved more than ${s.maxDistanceM} m.`, about);
        const still = idx.slice(1).filter((i) => derived[i].distance_m === 0);
        add(scope, 'no movement', still.length ? 'warning' : 'ok', still.length
            ? `${plural(still.length, 'second')} did not move at all.`
            : 'Every second after the first moved.', about);

        // For a person to judge: length, and forward range.
        const length = idx.reduce((t, i) => t + (derived[i].distance_m ?? 0), 0);
        add(scope, 'line length', 'info', `The line is ${Math.round(length)} m long.`, { ...about, data: { lengthM: Math.round(length) } });
        const fr = idx.map((i) => rows[i].forward_range_m).filter((v) => v !== null && v !== undefined);
        if (fr.length) {
            const zero = fr.filter((v) => v === 0).length;
            const outside = fr.filter((v) => v < s.forwardRangeMinM || v > s.forwardRangeMaxM).length;
            add(scope, 'forward range', 'info',
                `${Math.round((outside / fr.length) * 100)}% of seconds have a forward range outside ${s.forwardRangeMinM}-${s.forwardRangeMaxM} m; ${Math.round((zero / fr.length) * 100)}% are exactly 0.`,
                { ...about, data: { outsidePct: Math.round((outside / fr.length) * 100), zeroPct: Math.round((zero / fr.length) * 100) } });
        } else {
            add(scope, 'forward range', 'warning', 'No second on this line has a forward range.', about);
        }
    }
    return out;
}

/**
 * The main camera's video gaps on survey lines, as MARE Bridge logged them. A gap the crew
 * confirmed is off transect, and should be recorded so. One they did not is still counted as
 * surveyed, so somebody has to look at it. Gaps in the other cameras do not bear on effort.
 *
 * @param {{main: boolean, confirmed: boolean, start: number, end: ?number}[]} gaps - In seconds.
 * @param {{label: string, start: number, end: number}[]} lines
 * @param {{type: string, start: number, end: number}[]} segments - Stops, pulls and offs.
 */
function gapFindings(gaps, lines, segments) {
    const main = gaps.filter((g) => g.main);
    if (!gaps.length) return [];
    return lines.map((l) => {
        const on = main.filter((g) => g.start <= l.end && (g.end ?? Infinity) >= l.start);
        const open = on.filter((g) => !g.confirmed);
        const unrecorded = on.filter((g) => g.confirmed && !segments.some((s) => s.start <= g.start && s.end >= (g.end ?? Infinity)));
        const at = (gs) => gs.map((g) => clock(g.start)).join(', ');
        const bits = [];
        if (open.length) bits.push(`the main camera lost video ${plural(open.length, 'time')} and the crew did not confirm it (${at(open)} UTC), so it still counts as surveyed`);
        if (unrecorded.length) bits.push(`${plural(unrecorded.length, 'confirmed gap')} not marked off transect (${at(unrecorded)} UTC)`);
        const said = bits.join('; ');
        return { scope: `line ${l.label}`, line: l.label, check: 'video gaps', status: bits.length ? 'warning' : 'ok', data: { unconfirmed: open.length, confirmed: on.length - open.length },
            message: said ? `${said[0].toUpperCase()}${said.slice(1)}.` : on.length ? `${plural(on.length, 'gap')} in the main camera's video, confirmed and off transect.` : 'No gaps in the main camera\'s video.' };
    });
}

module.exports = { gapFindings, QA_DEFAULTS, SENSOR_RANGES, RANGE_DEFAULTS, RANGE_NAMES, checkDive };
