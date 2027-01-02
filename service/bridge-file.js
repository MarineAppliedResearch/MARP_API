/**
 * Reading a MARE Bridge project file (MarineAppliedResearch/MARP#39).
 *
 * Bridge is the topside program that records a survey. It writes one SQLite file per project: the
 * dives, lines and off-transect stretches, what the crew logged, the video gaps, and the first
 * reading of each sensor channel in each second. This turns that file into plain objects; storing
 * them is bridge-import.service.js.
 *
 * Nothing here guesses. A channel is put in one of MARP's columns only when its name and its unit
 * are both known; any other is kept by name, as recorded.
 *
 * @fileoverview Reader for MARE Bridge project files.
 * @module service/bridge-file
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/** What the import needs, by table. Anything else in the file is left alone. */
const NEEDED = {
    projects: ['id', 'name'],
    vehicles: ['id', 'name'],
    vehicle_versions: ['id', 'vehicle_id'],
    channels: ['id', 'unit'],
    dives: ['id', 'vehicle_version_id', 'start_utc', 'end_utc'],
    transects: ['id', 'dive_id', 'start_utc', 'end_utc'],
    transect_segments: ['id', 'transect_id', 'start_utc', 'end_utc', 'on_transect', 'reason'],
    events: ['id', 'dive_id', 'time_utc', 'kind', 'note'],
    readings: ['dive_id', 'channel_id', 'time_utc', 'value'],
};

/** Bridge's channels and the column each is in MARP, by the units MARP keeps that column in. */
const same = (v) => v;
const CHANNELS = {
    depth: ['depth_m', { m: same }],
    heading: ['heading', { deg: same }],
    pitch: ['pitch', { deg: same }],
    roll: ['roll', { deg: same }],
    camera_tilt: ['camera_tilt', { deg: same }],
    altitude: ['altitude_m', { m: same }],
    forward_range: ['forward_range_m', { m: same }],
    temperature: ['temperature', { 'deg C': same }],
    salinity: ['salinity', { PSU: same }],
    // The ROVs' own logs carry conductivity in microsiemens.
    conductivity: ['conductivity', { 'mS/cm': (v) => v * 1000, 'uS/cm': same }],
    oxygen: ['dissolved_oxygen', { 'mg/L': same }],
    pressure: ['pressure', { dbar: same }],
};
/** Positions, which become a tracking fix rather than a column of their own. */
const POSITIONS = ['latitude', 'longitude', 'boat_latitude', 'boat_longitude'];

const isSqlite = (buffer) => buffer.subarray(0, 16).toString('latin1') === 'SQLite format 3\0';

/** A time as Bridge writes it: ISO, in UTC. Anything else is refused rather than read as local time. */
function timeOf(text, what) {
    const ms = /Z$|\+00:00$/.test(String(text ?? '')) ? Date.parse(text) : NaN;
    if (Number.isNaN(ms)) throw new Error(`${what} has a time that is not UTC ("${text ?? ''}").`);
    return new Date(ms);
}

/** A dive's or line's own name when the file gives one; otherwise the end of its id, after its parent's. */
function labelOf(row, parentId = null) {
    const own = [row.label, row.name, row.number].find((v) => v !== null && v !== undefined && String(v).trim() !== '');
    if (own !== undefined) return String(own).trim();
    return parentId && String(row.id).startsWith(`${parentId}-`) ? String(row.id).slice(parentId.length + 1) : null;
}

/** The UTM zone a longitude is in. */
const zoneOf = (longitude) => Math.floor((longitude + 180) / 6) + 1;

/** Which camera a video file is from, and when it started, from its own table of times. */
function videosOf(all, has) {
    if (!has('files') || !has('video_times')) return [];
    const times = new Map();
    for (const r of all('SELECT file_id, pts_ms, time_utc FROM video_times ORDER BY file_id, pts_ms')) {
        if (!times.has(r.file_id)) times.set(r.file_id, []);
        times.get(r.file_id).push(timeOf(r.time_utc, 'A video time').getTime() - r.pts_ms);
    }
    return all("SELECT * FROM files WHERE kind = 'video' ORDER BY id").filter((f) => times.has(f.id)).map((f) => {
        const starts = times.get(f.id);
        // MARP keeps one start per file, so the file has to keep the same clock from end to end.
        return { name: String(f.path).replace(/\\/g, '/').split('/').pop(), diveId: f.dive_id, camera: f.camera_id ?? null, sha256: f.sha256 ?? null,
            start: new Date(starts[0]), driftMs: Math.max(...starts) - Math.min(...starts) };
    });
}

/**
 * A project file's contents.
 *
 * @param {Buffer} buffer
 * @returns {object} `{project, simulated, format, vehicle, zone, channels, notes, dives, files}`; each dive
 *   with its lines (and their off-transect stretches), events, gaps, videos and readings.
 * @throws {Error} In plain words, when it is not a project file or cannot be read.
 */
function readBridgeFile(buffer) {
    if (!isSqlite(buffer)) throw new Error('This is not a Bridge project file.');
    // Part of Node. Loaded when first needed, so a MARP that never sees one of these files never does.
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-bridge-'));
    const file = path.join(dir, 'project.mare');
    let db = null;
    try {
        fs.writeFileSync(file, buffer);
        db = new DatabaseSync(file, { readOnly: true });
        db.exec('PRAGMA trusted_schema = OFF');
        return contentsOf(db);
    } catch (error) {
        if (error.code === 'ERR_SQLITE_ERROR') throw new Error(`The file is damaged or unfinished and cannot be read (${error.message}).`);
        throw error;
    } finally {
        db?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function contentsOf(db) {
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    const tables = new Set(all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name));
    const has = (t) => tables.has(t);
    if (!has('projects') && has('samples') && has('dive')) throw new Error('This is a Bridge station log, not a project file. Import the project file that came with it.');
    for (const [table, columns] of Object.entries(NEEDED)) {
        if (!has(table)) throw new Error(`This is not a Bridge project file MARP can read: it has no "${table}" table.`);
        const there = new Set(all(`PRAGMA table_info("${table}")`).map((c) => c.name));
        const missing = columns.filter((c) => !there.has(c));
        if (missing.length) throw new Error(`This is not a Bridge project file MARP can read: "${table}" has no ${missing.join(' or ')}.`);
    }
    const [check] = all('PRAGMA quick_check(1)');
    if (Object.values(check)[0] !== 'ok') throw new Error('The file is damaged. Ask for a fresh copy of it.');

    const projects = all('SELECT * FROM projects');
    if (projects.length !== 1) throw new Error(`A project file holds one project; this one has ${projects.length}.`);
    const [p] = projects;
    const vehicles = all('SELECT DISTINCT v.id, v.name FROM dives d JOIN vehicle_versions vv ON vv.id = d.vehicle_version_id JOIN vehicles v ON v.id = vv.vehicle_id');
    if (vehicles.length !== 1) throw new Error(`MARP sets a cruise up with one ROV; this file's dives name ${vehicles.length}.`);

    const notes = [];
    const channels = {};
    const column = new Map();
    for (const c of all('SELECT * FROM channels')) {
        const [name, units] = CHANNELS[c.id] || [];
        channels[c.id] = { unit: c.unit ?? null, instrument: c.instrument_id ?? null };
        if (units?.[c.unit]) column.set(c.id, [name, units[c.unit]]);
        else if (units) notes.push(`${c.id} is in ${c.unit || 'no unit'}, which MARP does not know for it, so it is kept but not used.`);
    }

    const main = new Set(has('cameras') ? all("SELECT id FROM cameras WHERE role = 'survey'").map((c) => c.id) : []);
    const sites = new Map(has('sites') ? all('SELECT id FROM sites').map((s) => [s.id, String(s.id)]) : []);
    const gapRows = has('video_gaps') ? all('SELECT * FROM video_gaps') : [];
    const videos = videosOf(all, has);
    const longitudes = [];

    const dives = all('SELECT * FROM dives ORDER BY start_utc').map((d) => {
        const lines = all('SELECT * FROM transects WHERE dive_id = ? ORDER BY start_utc', d.id).map((l, i) => ({
            uid: l.id, label: labelOf(l, d.id) ?? String(i + 1), start: timeOf(l.start_utc, 'A line'), end: timeOf(l.end_utc, 'A line'),
            off: all('SELECT * FROM transect_segments WHERE transect_id = ? AND on_transect = 0 ORDER BY start_utc', l.id)
                .map((s) => ({ uid: s.id, start: timeOf(s.start_utc, 'An off-transect stretch'), end: timeOf(s.end_utc, 'An off-transect stretch'), reason: s.reason || null })),
        }));
        const rows = all('SELECT * FROM events WHERE dive_id = ? ORDER BY time_utc, id', d.id);
        const cancelledBy = new Map(rows.filter((e) => e.cancels).map((e) => [e.cancels, e.id]));
        const events = rows.map((e) => ({ uid: e.id, at: timeOf(e.time_utc, 'An event'), kind: e.kind, note: e.note || null, lineUid: e.transect_id ?? null,
            camera: e.camera_id ?? null, actor: e.actor ?? null, cancelledBy: cancelledBy.get(e.id) ?? null }));
        const gaps = gapRows.filter((g) => g.dive_id === d.id).map((g) => ({ uid: g.id, camera: g.camera_id, main: main.has(g.camera_id),
            start: timeOf(g.start_utc, 'A video gap'), end: g.end_utc ? timeOf(g.end_utc, 'A video gap') : null, confirmed: Boolean(g.confirmed) }));

        // One row per moment, with every channel read at it.
        const readings = [];
        let now = null;
        for (const r of db.prepare('SELECT channel_id, time_utc, value FROM readings WHERE dive_id = ? ORDER BY time_utc').iterate(d.id)) {
            if (r.value === null) continue;
            if (!now || now.text !== r.time_utc) { now = { text: r.time_utc, at: timeOf(r.time_utc, 'A reading'), values: {}, position: {}, other: {} }; readings.push(now); }
            const to = column.get(r.channel_id);
            if (to) now.values[to[0]] = to[1](r.value);
            else if (POSITIONS.includes(r.channel_id) && channels[r.channel_id]?.unit === 'deg') now.position[r.channel_id] = r.value;
            else now.other[r.channel_id] = r.value;
            if (r.channel_id === 'longitude') longitudes.push(r.value);
        }
        return { uid: d.id, label: labelOf(d), site: sites.get(d.site_id) ?? null, start: timeOf(d.start_utc, 'A dive'), end: timeOf(d.end_utc, 'A dive'),
            lines, events, gaps, videos: videos.filter((v) => v.diveId === d.id), readings };
    });

    longitudes.sort((a, b) => a - b);
    return {
        project: { uid: p.id, name: p.name }, simulated: Boolean(p.simulated), format: p.format ?? null, vehicle: vehicles[0].name,
        zone: longitudes.length ? zoneOf(longitudes[Math.floor(longitudes.length / 2)]) : null, channels, notes, dives,
        files: has('files') ? all('SELECT * FROM files').map((f) => ({ path: f.path, kind: f.kind, bytes: f.bytes ?? null, sha256: f.sha256 ?? null })) : [],
    };
}

module.exports = { isSqlite, readBridgeFile, zoneOf, CHANNELS };
