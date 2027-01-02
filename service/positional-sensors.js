/**
 * Sensors MARP was never told about in code (MarineAppliedResearch/MARP#39).
 *
 * Bridge can carry different sensors on every cruise. Each comes with a description of itself --
 * what it measures, its unit, its range, how often it should report -- which MARP keeps in
 * `project_sensors`. A reading MARP has a column for goes in that column, as an OSD file's does; any
 * other is kept by name in the `other` JSON of its reading, and of its processed second. So a new
 * sensor needs no new column and no new code.
 *
 * In memory a reading carries its other sensors as `sensor:<key>` columns, so fixes and queries
 * work on them as on any column.
 *
 * Pure functions only.
 *
 * @fileoverview Described sensors: their values each second, and their checks.
 * @module service/positional-sensors
 */

'use strict';

const { headingStep, secondOf } = require('./positional-process');

const PREFIX = 'sensor:';
const isSensorColumn = (c) => typeof c === 'string' && c.startsWith(PREFIX) && c.length > PREFIX.length;
const keyOf = (c) => c.slice(PREFIX.length);

/** What a sensor's values are: a number, a compass angle, on or off, or words. */
const VALUE_KINDS = ['number', 'angle', 'switch', 'text'];
/** What an empty reading means. */
const BLANK_MEANS = ['out_of_range', 'failed', 'off'];

/** MARP's reading columns a sensor can feed, the unit each is kept in, and how to get there from others. */
const same = (v) => v;
const COLUMN_UNITS = {
    depth_m: { m: same }, heading: { deg: same }, pitch: { deg: same }, roll: { deg: same }, camera_tilt: { deg: same },
    altitude_m: { m: same }, forward_range_m: { m: same }, temperature: { 'deg C': same }, salinity: { PSU: same },
    // The ROVs' own logs carry conductivity in microsiemens.
    conductivity: { 'mS/cm': (v) => v * 1000, 'uS/cm': same }, dissolved_oxygen: { 'mg/L': same }, o2_saturation: { '%': same },
    total_dissolved_solids: { 'mg/L': same, ppm: same }, specific_gravity: { '': same, 1: same }, pressure: { dbar: same },
    latitude: { deg: same }, longitude: { deg: same }, ship_latitude: { deg: same }, ship_longitude: { deg: same }, ship_heading: { deg: same },
};

/** A stored reading with its other sensors as columns. */
function flatten(r) {
    if (!r.other) return r;
    const out = { ...r };
    for (const [k, v] of Object.entries(r.other)) out[PREFIX + k] = v;
    return out;
}

/**
 * The descriptions in force at a moment: for each sensor, the latest one that had taken effect.
 *
 * @param {object[]} catalog - project_sensors rows.
 * @param {Date} at
 * @returns {Map<string, object>} By key.
 */
function inForce(catalog, at) {
    const out = new Map();
    const from = (s) => (s.effective_from ? new Date(s.effective_from).getTime() : -Infinity);
    for (const s of [...catalog].sort((a, b) => from(a) - from(b))) if (!out.has(s.key) || from(s) <= at.getTime()) out.set(s.key, s);
    return out;
}

/** The longest gap to draw a line across, in the once-a-second readings: what the sensor allows, and a second's slack. */
const bridgeable = (s) => Math.max(Number(s?.max_gap_s) || 0, s?.expected_rate_hz ? 1 / s.expected_rate_hz : 0, 1) + 1;

/**
 * Every other sensor's value at each whole second. A number is drawn straight between the readings
 * either side, a compass angle the short way round, a switch or words hold until the next reading.
 * A gap longer than the sensor allows stays empty: nothing is made up across a sensor that stopped.
 *
 * @param {object[]} readings - With `sensor:` columns, fixes applied.
 * @param {{start: number, end: number}} window - Seconds.
 * @param {Map<string, object>} sensors - Descriptions, by key.
 * @returns {Map<number, object>} By second: {key: value}.
 */
function perSecond(readings, window, sensors = new Map()) {
    const series = new Map();
    for (const r of readings) {
        for (const c of Object.keys(r)) {
            if (!isSensorColumn(c) || r[c] === null || r[c] === undefined) continue;
            if (!series.has(c)) series.set(c, []);
            series.get(c).push([r.stamped_at.getTime(), r[c]]);
        }
    }
    const out = new Map();
    const t0 = secondOf(new Date(0)) * 1000;
    for (const [c, points] of series) {
        const key = keyOf(c);
        const s = sensors.get(key);
        const kind = s?.value_kind || 'number';
        const gap = bridgeable(s) * 1000;
        points.sort((a, b) => a[0] - b[0]);
        let i = 0;
        for (let sec = window.start; sec <= window.end; sec++) {
            const ms = sec * 1000 - t0;
            while (i + 1 < points.length && points[i + 1][0] <= ms) i += 1;
            const a = points[i][0] <= ms ? points[i] : null;
            const b = a ? points[i + 1] : points[i];
            let v;
            if (kind === 'switch' || kind === 'text' || typeof a?.[1] === 'string') { if (a && ms - a[0] <= gap) [, v] = a; }
            else if (a && a[0] === ms) [, v] = a;
            else if (a && b && b[0] - a[0] <= gap) {
                const w = (ms - a[0]) / (b[0] - a[0]);
                v = kind === 'angle' ? ((a[1] + headingStep(a[1], b[1]) * w) % 360 + 360) % 360 : a[1] + (b[1] - a[1]) * w;
            } else {
                const near = [a, b].filter((p) => p && Math.abs(p[0] - ms) <= 500).sort((p, q) => Math.abs(p[0] - ms) - Math.abs(q[0] - ms))[0];
                if (near) [, v] = near;
            }
            if (v === undefined) continue;
            if (!out.has(sec)) out.set(sec, {});
            out.get(sec)[key] = v;
        }
    }
    return out;
}

const n2 = (v) => String(Math.round(v * 100) / 100);
/** Below this share of its expected rate a sensor is worth a look. */
const RATE_SHARE = 0.8;

/**
 * Each sensor against its own description, on one dive.
 *
 * @param {object} input
 * @param {Map<string, object>} input.sensors - Descriptions in force on the dive.
 * @param {Map<string, {n: number, min: number, max: number}>} input.values - The raw readings' count and range, in the sensor's own unit.
 * @param {Map<string, {received: number, longest_gap_s: ?number}>} input.counts - How many readings really arrived, as Bridge counted.
 * @param {number} input.seconds - How long the dive is.
 * @param {object} [input.limits] - Ranges changed in MARP: `sensor:<key>:Min` and `:Max`.
 * @param {Set<string>} [input.checkedElsewhere] - Keys whose expected range another check already judges.
 * @returns {object[]} Findings, as positional-qa's.
 */
function checkSensors({ sensors, values, counts, seconds, limits = {}, checkedElsewhere = new Set() }) {
    const out = [];
    const undescribed = [];
    let fine = 0;
    for (const [key, s] of sensors) {
        const v = values.get(key);
        if (!s.described) { undescribed.push(key); if (!v) continue; }
        const name = s.name || key;
        const unit = s.unit ? ` ${s.unit}` : '';
        const look = []; const note = [];
        const numbers = v && v.min !== null && v.min !== undefined && !['switch', 'text'].includes(s.value_kind);
        if (s.described && !v) look.push('no readings on this dive');
        if (numbers) {
            const [lo, hi] = [limits[`${PREFIX}${key}:Min`] ?? s.expected_min, limits[`${PREFIX}${key}:Max`] ?? s.expected_max];
            const under = (x, limit) => limit !== null && limit !== undefined && x < limit;
            const over = (x, limit) => limit !== null && limit !== undefined && x > limit;
            if (under(v.min, s.sensor_min) || over(v.max, s.sensor_max)) look.push(`read ${n2(v.min)} to ${n2(v.max)}${unit}, which the sensor cannot (${s.sensor_min ?? '…'} to ${s.sensor_max ?? '…'})`);
            else if (!checkedElsewhere.has(key) && (under(v.min, lo) || over(v.max, hi))) look.push(`read ${n2(v.min)} to ${n2(v.max)}${unit}; ${lo ?? '…'} to ${hi ?? '…'} is expected`);
            if (v.n > 60 && v.min === v.max) note.push(`read ${n2(v.min)}${unit} all dive`);
        }
        const c = counts.get(key);
        if (c && seconds > 0) {
            // A sonar out of range is expected to go quiet; a sensor that only blanks when it fails is not.
            const to = s.blank_means === 'out_of_range' ? note : look;
            const rate = c.received / seconds;
            if (s.expected_rate_hz && rate < s.expected_rate_hz * RATE_SHARE) to.push(`${n2(rate)} readings a second; ${n2(s.expected_rate_hz)} expected`);
            if (s.max_gap_s && c.longest_gap_s > s.max_gap_s) to.push(`silent for up to ${n2(c.longest_gap_s)} s; ${n2(s.max_gap_s)} s at most is normal`);
        }
        if (!look.length && !note.length) { fine += 1; continue; }
        const said = [...look, ...note].join('; ');
        out.push({ scope: 'dive', check: 'sensors', status: look.length ? 'warning' : 'info', message: `${name}: ${said}.`, data: { key } });
    }
    if (undescribed.length) {
        out.push({ scope: 'dive', check: 'sensors', status: 'warning', data: { undescribed },
            message: `${undescribed.length} sensor${undescribed.length === 1 ? ' has' : 's have'} no description, so ${undescribed.length === 1 ? 'it is' : 'they are'} kept but not checked: ${undescribed.join(', ')}.` });
    }
    if (fine && fine > undescribed.length) out.push({ scope: 'dive', check: 'sensors', status: 'ok', message: `${fine - undescribed.length} sensors are within their descriptions.`, data: { fine: fine - undescribed.length } });
    return out;
}

module.exports = { PREFIX, VALUE_KINDS, BLANK_MEANS, COLUMN_UNITS, isSensorColumn, keyOf, flatten, inForce, perSecond, checkSensors };
