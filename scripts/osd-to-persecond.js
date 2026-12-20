#!/usr/bin/env node
/**
 * The Beagle ROV's raw logs, as one CSV a row per second, for `load-position-data.js`'s
 * `persecond` layout (#393).
 *
 *   node scripts/osd-to-persecond.js --osd <OSD folder> --sm <SM file> --videos <dive-line-data.csv>
 *        --dive <name> --out <csv> [--sm-dive 1]
 *
 * Three inputs, all as the ROV's computers wrote them:
 * - **OSD**: one `$PDOEC` line a second, the ROV's own sensors. The first 13 fields follow
 *   PositionalProcessingScript's OSD_HEADER_CONFIG; the newer CTD fields after the date follow
 *   CAMPA 2025's processed table, which has them in the same order.
 * - **SM**: Hypack's shared-memory log, a line a second. Columns 6-7 are the ROV's easting and
 *   northing: Hypack device 1, the Trackpoint acoustic system, the same `POS 1` fix
 *   PositionalProcessingScript reads from the RAW files. Columns 14-15 are the boat's GPS and
 *   are not used. The zone is the RAW header's, given to the loader as the manifest's `utmZone`.
 * - **Videos**: the `dive-line-data.csv` beside the videos: file name, its start, its length.
 *
 * Decided with Isaac, 2026-12-18: field 19 is dissolved oxygen; field 20 and the three angles
 * after it are not needed. Field 11 repeats forward range exactly and field 14 is always 0.
 *
 * Only what the ROV recorded during a video is kept: the logger goes on writing its last reading
 * for hours after the ROV stops reporting, and a few seconds logged on deck hours earlier are not
 * the dive. A reading with an impossible attitude (pitch 3802708) is kept as recorded and marked
 * `suspect`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** A stretch of seconds ends at a gap longer than this. */
const STRETCH_GAP_MS = 10 * 60 * 1000;

const COLUMNS = [
    'dive', 'osd_datetime', 'video_file', 'video_second', 'easting', 'northing',
    'depth_m', 'heading_deg', 'water_temp_c', 'forward_range_m', 'pitch_deg', 'roll_deg', 'camera_angle_deg',
    'altitude_m', 'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen',
    'suspect', 'source_file', 'source_line',
];

/** `11/9/2026` and `16:26:45`, the ROV's clock (UTC), to a moment. */
function osdMoment(date, time) {
    const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(date).trim());
    const t = /^(\d{1,2}):(\d{2}):(\d{2})/.exec(String(time).trim());
    if (!d || !t) return null;
    return new Date(Date.UTC(+d[3], +d[1] - 1, +d[2], +t[1], +t[2], +t[3]));
}

/**
 * One `$PDOEC` line, or null for anything else.
 *
 * @param {string} line
 * @returns {{at: Date, fields: string[]}|null}
 */
function parseOsdLine(line) {
    const f = line.trim().split(',');
    if (f[0] !== '$PDOEC' || f.length < 14) return null;
    const at = osdMoment(f[13], f[1]);
    return at ? { at, fields: f } : null;
}

/** Everything a reading says except its time: two equal ones are the logger repeating itself. */
const readingOf = (fields) => fields.slice(2).join(',');

/**
 * A file's readings without the logger's frozen tail: everything after its last change. A file
 * that never changes at all is all tail.
 *
 * @param {{at: Date, fields: string[]}[]} rows - In file order.
 */
function withoutFrozenTail(rows) {
    let last = -1;
    for (let i = 1; i < rows.length; i++) if (readingOf(rows[i].fields) !== readingOf(rows[i - 1].fields)) last = i;
    return last < 0 ? [] : rows.slice(0, last + 1);
}

/** Readings split where the clock jumps by more than STRETCH_GAP_MS. Sorted by time. */
function stretches(rows) {
    const out = [];
    for (const r of [...rows].sort((a, b) => a.at - b.at)) {
        const cur = out[out.length - 1];
        if (cur && r.at - cur[cur.length - 1].at <= STRETCH_GAP_MS) cur.push(r);
        else out.push([r]);
    }
    return out;
}

/** The video playing at a moment, and the second into it. */
function videoAt(videos, at) {
    for (const v of videos) {
        const s = (at - v.start) / 1000;
        if (s >= 0 && s < v.length) return { file: v.file, second: Math.floor(s) };
    }
    return null;
}

/** Pitch, roll or tilt no ROV can have: the logger's garbage, not a reading. */
function suspectAttitude(fields) {
    const [pitch, roll, tilt] = [6, 7, 8].map((i) => Number(fields[i]));
    return ![pitch, roll, tilt].every(Number.isFinite) || Math.abs(pitch) > 90 || Math.abs(roll) > 180 || Math.abs(tilt) > 90;
}

/**
 * The ROV's position each second from Hypack's SM log: the first line in that second.
 *
 * @param {string} text - The SM file.
 * @param {string} dive - The dive Hypack logged under (its third column).
 * @returns {Map<number, {easting: string, northing: string}>} Keyed by the second, ms.
 */
function smPositions(text, dive) {
    const out = new Map();
    for (const line of text.split(/\r?\n/)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 15 || f[2] !== dive) continue;
        const at = osdMoment(f[0], f[3]);
        if (!at || out.has(at.getTime())) continue;
        out.set(at.getTime(), { easting: f[5], northing: f[6] });
    }
    return out;
}

/** `dive-line-data.csv`: its rows that name a file, a start and a length. */
function readVideos(text) {
    const out = [];
    for (const line of text.replace(/^﻿/, '').split(/\r?\n/).slice(1)) {
        const [file, start, length] = line.split(',');
        const at = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(start ?? '') ? new Date(`${start.replace(' ', 'T')}Z`) : null;
        if (file && at && Number(length) > 0) out.push({ file: file.trim(), start: at, length: Number(length) });
    }
    return out;
}

/**
 * The CSV's rows.
 *
 * @param {{name: string, text: string}[]} osdFiles
 * @param {Map} positions - From smPositions.
 * @param {Object[]} videos - From readVideos.
 * @param {string} dive
 */
function buildRows(osdFiles, positions, videos, dive) {
    const all = [];
    for (const { name, text } of osdFiles) {
        const rows = [];
        text.split(/\r?\n/).forEach((line, i) => {
            const r = parseOsdLine(line);
            if (r) rows.push({ ...r, file: name, line: i + 1 });
        });
        all.push(...withoutFrozenTail(rows));
    }
    const kept = stretches(all).filter((s) => s.some((r) => videoAt(videos, r.at))).flat();
    return kept.map(({ at, fields: f, file, line }) => {
        const v = videoAt(videos, at);
        const p = positions.get(at.getTime());
        return {
            dive, osd_datetime: at.toISOString().slice(0, 19).replace('T', ' '),
            video_file: v?.file ?? '', video_second: v?.second ?? '',
            easting: p?.easting ?? '', northing: p?.northing ?? '',
            depth_m: f[2], heading_deg: f[3], water_temp_c: f[4], forward_range_m: f[5],
            pitch_deg: f[6], roll_deg: f[7], camera_angle_deg: f[8], altitude_m: f[12],
            conductivity: f[15] ?? '', total_dissolved_solids: f[16] ?? '', salinity: f[17] ?? '',
            specific_gravity: f[18] ?? '', dissolved_oxygen: f[19] ?? '',
            suspect: suspectAttitude(f) ? 'true' : 'false', source_file: file, source_line: line,
        };
    });
}

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

function main(argv) {
    const arg = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
    const [osd, sm, videosCsv, dive, out] = ['osd', 'sm', 'videos', 'dive', 'out'].map(arg);
    if (!osd || !sm || !videosCsv || !dive || !out) {
        console.error('usage: osd-to-persecond.js --osd <dir> --sm <file> --videos <csv> --dive <name> --out <csv> [--sm-dive 1]');
        process.exit(2);
    }
    // Dated logs only: Error_ and Power_ files are not readings.
    const osdFiles = fs.readdirSync(osd).filter((n) => /^\d.*\.txt$/i.test(n)).sort()
        .map((name) => ({ name, text: fs.readFileSync(path.join(osd, name), 'utf8') }));
    const positions = smPositions(fs.readFileSync(sm, 'utf8'), arg('sm-dive') ?? '1');
    const videos = readVideos(fs.readFileSync(videosCsv, 'utf8'));
    const rows = buildRows(osdFiles, positions, videos, dive);
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n');
    const count = (f) => rows.filter(f).length;
    console.log(`${rows.length} seconds, ${rows[0]?.osd_datetime} to ${rows[rows.length - 1]?.osd_datetime}; `
        + `${count((r) => r.easting !== '')} with a position, ${count((r) => r.video_file)} on video, `
        + `${count((r) => r.suspect === 'true')} suspect`);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { osdMoment, parseOsdLine, withoutFrozenTail, stretches, videoAt, suspectAttitude, smPositions, readVideos, buildRows };
