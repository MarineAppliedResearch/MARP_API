/**
 * Reading a MARE Bridge project file (MarineAppliedResearch/MARP#39).
 *
 * Bridge is the topside program that records a survey. It writes one SQLite file per project: the
 * dives, lines and off-transect stretches, what the crew logged, the video gaps, and the first
 * reading of each sensor channel in each second. This turns that file into plain objects; storing
 * them is bridge-import.service.js.
 *
 * Nothing here guesses. Each channel can come with a description (`sensor_descriptions`): what it
 * measures, its range, how often it reports, and which of MARP's own readings it is, if any. Without
 * one, a channel is taken as one of MARP's readings only when its name and its unit are both known;
 * any other is kept by name, as recorded.
 *
 * @fileoverview Reader for MARE Bridge project files.
 * @module service/bridge-file
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { COLUMN_UNITS, VALUE_KINDS, BLANK_MEANS } = require('./positional-sensors');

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
    readings: ['dive_id', 'channel_id', 'value'],
};

/** Bridge's own channel names and the reading each is, for a file that describes none of its sensors. */
const KNOWN = {
    depth: 'depth_m', heading: 'heading', pitch: 'pitch', roll: 'roll', camera_tilt: 'camera_tilt', altitude: 'altitude_m', forward_range: 'forward_range_m',
    temperature: 'temperature', salinity: 'salinity', conductivity: 'conductivity', oxygen: 'dissolved_oxygen', pressure: 'pressure',
    latitude: 'latitude', longitude: 'longitude', boat_latitude: 'ship_latitude', boat_longitude: 'ship_longitude', boat_heading: 'ship_heading',
};
/** Readings that make up a tracking fix rather than a sensor reading. */
const POSITIONS = ['latitude', 'longitude', 'ship_latitude', 'ship_longitude', 'ship_heading'];
/** What a survey line can stop for. */
const OFF_TYPES = ['off', 'pull', 'stop', 'snag', 'sample'];
/** Quality marks that say nothing is wrong. */
const GOOD = new Set(['', 'ok', 'good', 'simulated']);
/** The times kept to show a video's clock holds: enough to see a drift, never one for every frame. */
const MAX_CHECKS = 50;

const isSqlite = (buffer) => buffer.subarray(0, 16).toString('latin1') === 'SQLite format 3\0';

/** A time as Bridge writes it: ISO, in UTC. Anything else is refused rather than read as local time. */
function timeOf(text, what) {
    const ms = /Z$|\+00:00$/.test(String(text ?? '')) ? Date.parse(text) : NaN;
    if (Number.isNaN(ms)) throw new Error(`${what} has a time that is not UTC ("${text ?? ''}").`);
    return new Date(ms);
}

/**
 * A record's permanent id. Bridge may number its rows to keep the file small; then `uid` is what stays
 * the same from one copy of the file to the next, and a number on its own is not.
 */
function uidOf(row, what) {
    const uid = row.uid ?? row.id;
    if (typeof uid !== 'string' || !uid) throw new Error(`${what} ${row.id} has no permanent id: a numbered row needs a uid as well.`);
    return uid;
}

/** A dive's or line's own name when the file gives one; otherwise the end of its id, after its parent's. */
function labelOf(row, parentId = null) {
    const own = [row.label, row.name, row.number].find((v) => v !== null && v !== undefined && String(v).trim() !== '');
    if (own !== undefined) return String(own).trim();
    return parentId && String(row.id).startsWith(`${parentId}-`) ? String(row.id).slice(parentId.length + 1) : null;
}

/** An ROV version's settings as Bridge wrote them, or nothing when they are not JSON. */
function settingsOf(version) {
    try { return JSON.parse(version?.config_json ?? 'null'); } catch { return null; }
}

/** An ROV version's screen-width constants: how many metres wide the picture is for each metre of forward range. */
function widthsOf(version) {
    const [mid, bottom] = [Number(version?.width_midscreen), Number(version?.width_bottomscreen)];
    return mid > 0 && bottom > 0 ? { widthMid: mid, widthBottom: bottom } : { widthMid: null, widthBottom: null };
}

/** The UTM zone a longitude is in. */
const zoneOf = (longitude) => Math.floor((longitude + 180) / 6) + 1;

/**
 * Each channel's descriptions, oldest first, and the reading of MARP's it is, with how to get from its
 * unit to MARP's. A project can describe a channel twice: a sensor swapped or recalibrated.
 */
function sensorsOf(all, has, notes) {
    const instruments = new Map(has('instruments') ? all('SELECT * FROM instruments').map((i) => [i.id, i]) : []);
    const described = new Map();
    for (const d of has('sensor_descriptions') ? all('SELECT * FROM sensor_descriptions') : []) {
        if (!described.has(d.channel_id)) described.set(d.channel_id, []);
        described.get(d.channel_id).push(d);
    }
    const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const one = (v, allowed, fallback, what) => { if (v === null || v === undefined || v === '') return fallback; if (allowed.includes(v)) return v; notes.push(`${what} says "${v}", which is not one of ${allowed.join(', ')}.`); return fallback; };
    const sensors = []; const feeds = new Map(); const taken = new Map();
    for (const c of all('SELECT * FROM channels ORDER BY id')) {
        const key = String(c.key ?? c.id);
        const rows = (described.get(c.id) ?? []).map((d) => ({ ...d, from: d.effective_from_utc ? timeOf(d.effective_from_utc, `The description of ${key}`) : null }))
            .sort((a, b) => (a.from?.getTime() ?? -Infinity) - (b.from?.getTime() ?? -Infinity));
        let reading = rows.length ? rows.map((d) => d.marp_reading).find(Boolean) ?? null : KNOWN[key] ?? null;
        const convert = reading ? COLUMN_UNITS[reading]?.[c.unit ?? ''] : null;
        if (reading && !COLUMN_UNITS[reading]) { notes.push(`${key} says it is MARP's "${reading}", which MARP does not have, so it is kept under its own name.`); reading = null; }
        else if (reading && !convert) { notes.push(`${key} is in ${c.unit || 'no unit'}, which MARP does not know for ${reading}, so it is kept under its own name.`); reading = null; }
        else if (reading && taken.has(reading)) { notes.push(`${key} and ${taken.get(reading)} both say they are ${reading}; MARP processes with ${taken.get(reading)} and keeps ${key} under its own name.`); reading = null; }
        if (reading) taken.set(reading, key);
        feeds.set(c.id, { key, reading, convert });
        const i = instruments.get(c.instrument_id) ?? {};
        for (const d of rows.length ? rows : [null]) {
            sensors.push({ key, described: Boolean(d), name: d?.name ?? null, measures: d?.measures ?? null, unit: c.unit ?? null, positive: d?.positive ?? null,
                value_kind: one(d?.value_kind, VALUE_KINDS, 'number', `${key}'s kind of value`), sensor_min: num(d?.sensor_min), sensor_max: num(d?.sensor_max),
                expected_min: num(d?.expected_min), expected_max: num(d?.expected_max), expected_rate_hz: num(d?.expected_rate_hz), max_gap_s: num(d?.max_gap_s),
                blank_means: one(d?.blank_means, BLANK_MEANS, null, `${key}'s blanks`), instrument: i.key ?? c.instrument_id ?? null, make: d?.make ?? i.make ?? null, model: d?.model ?? i.model ?? null,
                serial: d?.serial ?? i.serial ?? null, calibrated_on: /^\d{4}-\d{2}-\d{2}$/.test(d?.calibrated_on ?? '') ? d.calibrated_on : null, marp_reading: reading, effective_from: d?.from ?? null });
        }
    }
    return { sensors, feeds };
}

/** Which camera a video file is from, and when it started, from its own table of times. */
function videosOf(all, has) {
    if (!has('files') || !has('video_times')) return [];
    const times = new Map();
    for (const r of all('SELECT * FROM video_times ORDER BY file_id, pts_ms')) {
        if (!times.has(r.file_id)) times.set(r.file_id, []);
        times.get(r.file_id).push({ ms: r.pts_ms, at: timeOf(r.time_utc, 'A video time').getTime(), source: r.time_source ?? null, uncertaintyMs: r.uncertainty_ms ?? null });
    }
    return all("SELECT * FROM files WHERE kind = 'video' ORDER BY id").filter((f) => times.has(f.id)).map((f) => {
        const checks = times.get(f.id);
        const starts = checks.map((c) => c.at - c.ms);
        const unsure = checks.map((c) => c.uncertaintyMs).filter((v) => v !== null);
        const every = Math.ceil(checks.length / MAX_CHECKS);
        // MARP keeps one start per file, so the file has to keep the same clock from end to end.
        return { name: String(f.path).replace(/\\/g, '/').split('/').pop(), diveId: f.dive_id, camera: f.camera_id ?? null, sha256: f.sha256 ?? null,
            start: new Date(starts[0]), driftMs: Math.max(...starts) - Math.min(...starts), timeSource: checks.find((c) => c.source)?.source ?? null,
            uncertaintyMs: unsure.length ? Math.max(...unsure) : null, checks: checks.filter((_, i) => i % every === 0).map((c) => ({ ms: c.ms, at: new Date(c.at).toISOString() })) };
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
    // A reading's time: text, or whole microseconds since 1970, which takes a third of the room.
    const micros = all('PRAGMA table_info("readings")').some((c) => c.name === 'time_us');
    if (!micros && !all('PRAGMA table_info("readings")').some((c) => c.name === 'time_utc')) throw new Error('This is not a Bridge project file MARP can read: "readings" has no time_utc or time_us.');
    const [check] = all('PRAGMA quick_check(1)');
    if (Object.values(check)[0] !== 'ok') throw new Error('The file is damaged. Ask for a fresh copy of it.');

    const projects = all('SELECT * FROM projects');
    if (projects.length !== 1) throw new Error(`A project file holds one project; this one has ${projects.length}.`);
    const [p] = projects;
    const vehicles = all('SELECT DISTINCT v.id, v.name FROM dives d JOIN vehicle_versions vv ON vv.id = d.vehicle_version_id JOIN vehicles v ON v.id = vv.vehicle_id');
    if (vehicles.length !== 1) throw new Error(`MARP sets a cruise up with one ROV; this file's dives name ${vehicles.length}.`);

    const notes = [];
    const { sensors, feeds } = sensorsOf(all, has, notes);

    const main = new Set(has('cameras') ? all("SELECT id FROM cameras WHERE role = 'survey'").map((c) => c.id) : []);
    const cameras = has('cameras') ? all('SELECT * FROM cameras') : [];
    const rovs = new Map(all('SELECT * FROM vehicle_versions').map((v) => [v.id, v]));
    const sites = new Map(has('sites') ? all('SELECT * FROM sites').map((s) => [s.id, String(s.code ?? s.id)]) : []);
    const crew = has('crew') ? all('SELECT * FROM crew') : [];
    const counts = has('channel_counts') ? all('SELECT * FROM channel_counts') : [];
    const hasQuality = all('PRAGMA table_info("readings")').some((c) => c.name === 'quality');
    const logs = has('files') ? all("SELECT * FROM files WHERE kind IN ('full_rate', 'instrument_log')") : [];
    const camera = new Map(cameras.map((c) => [c.id, String(c.key ?? c.id)]));
    const keyOf = new Map([...feeds].map(([id, f]) => [id, f.key]));
    const gapRows = has('video_gaps') ? all('SELECT * FROM video_gaps') : [];
    const videos = videosOf(all, has);
    const longitudes = [];

    const dives = all('SELECT * FROM dives ORDER BY start_utc').map((d) => {
        const lineRows = all('SELECT * FROM transects WHERE dive_id = ? ORDER BY start_utc', d.id);
        const lineUid = new Map(lineRows.map((l) => [l.id, uidOf(l, 'Line')]));
        const lines = lineRows.map((l, i) => ({
            uid: lineUid.get(l.id), label: labelOf(l, d.id) ?? String(i + 1), start: timeOf(l.start_utc, 'A line'), end: timeOf(l.end_utc, 'A line'),
            off: all('SELECT * FROM transect_segments WHERE transect_id = ? AND on_transect = 0 ORDER BY start_utc', l.id)
                .map((s) => ({ uid: uidOf(s, 'Off-transect stretch'), start: timeOf(s.start_utc, 'An off-transect stretch'), end: timeOf(s.end_utc, 'An off-transect stretch'), type: OFF_TYPES.includes(s.type) ? s.type : 'off', reason: s.reason || null })),
        }));
        const rows = all('SELECT * FROM events WHERE dive_id = ? ORDER BY time_utc, id', d.id);
        const cancelledBy = new Map(rows.filter((e) => e.cancels).map((e) => [e.cancels, uidOf(e, 'Log entry')]));
        const events = rows.map((e) => ({ uid: uidOf(e, 'Log entry'), at: timeOf(e.time_utc, 'An event'), kind: e.kind, note: e.note || null, lineUid: lineUid.get(e.transect_id) ?? null,
            camera: camera.get(e.camera_id) ?? e.camera_id ?? null, actor: e.actor ?? null, cancelledBy: cancelledBy.get(e.id) ?? null }));
        const gaps = gapRows.filter((g) => g.dive_id === d.id).map((g) => ({ uid: uidOf(g, 'Video gap'), camera: camera.get(g.camera_id) ?? String(g.camera_id), main: main.has(g.camera_id),
            start: timeOf(g.start_utc, 'A video gap'), end: g.end_utc ? timeOf(g.end_utc, 'A video gap') : null, confirmed: Boolean(g.confirmed) }));

        // One row per moment, with every channel read at it.
        const readings = [];
        let now = null;
        for (const r of db.prepare(`SELECT channel_id, ${micros ? 'time_us' : 'time_utc'} AS time, value${hasQuality ? ', quality' : ''} FROM readings WHERE dive_id = ? ORDER BY time`).iterate(d.id)) {
            if (r.value === null) continue;
            if (!now || now.time !== r.time) { now = { time: r.time, at: micros ? new Date(Math.round(r.time / 1000)) : timeOf(r.time, 'A reading'), values: {}, position: {}, other: {}, quality: {} }; readings.push(now); }
            const { key, reading, convert } = feeds.get(r.channel_id) ?? { key: String(r.channel_id) };
            if (!reading) now.other[key] = r.value;
            else (POSITIONS.includes(reading) ? now.position : now.values)[reading] = convert(r.value);
            if (!GOOD.has(String(r.quality ?? '').toLowerCase())) now.quality[reading ?? key] = r.quality;
            if (reading === 'longitude') longitudes.push(r.value);
        }
        return { uid: uidOf(d, 'Dive'), label: labelOf(d), site: sites.get(d.site_id) ?? null, start: timeOf(d.start_utc, 'A dive'), end: timeOf(d.end_utc, 'A dive'),
            lines, events, gaps, videos: videos.filter((v) => v.diveId === d.id).map((v) => ({ ...v, camera: camera.get(v.camera) ?? v.camera })), readings,
            crew: crew.filter((c) => c.dive_id === d.id && String(c.name ?? '').trim()).map((c) => ({ name: String(c.name).trim(), role: String(c.role ?? '').trim() })),
            counts: counts.filter((c) => c.dive_id === d.id).map((c) => ({ key: keyOf.get(c.channel_id) ?? String(c.channel_id), received: c.received, longestGapS: c.longest_gap_s ?? null })),
            rov: { version: rovs.get(d.vehicle_version_id)?.name ?? d.vehicle_version_id, ...widthsOf(rovs.get(d.vehicle_version_id)), settings: settingsOf(rovs.get(d.vehicle_version_id)) },
            cameras: cameras.filter((c) => !c.vehicle_version_id || c.vehicle_version_id === d.vehicle_version_id).map(({ vehicle_version_id: v, key, ...c }) => ({ ...c, id: key ?? String(c.id) })),
            logs: logs.filter((l) => l.dive_id === d.id || !l.dive_id).map((l) => ({ name: String(l.path).replace(/\\/g, '/').split('/').pop(), bytes: l.bytes ?? null, sha256: l.sha256 ?? null })) };
    });

    longitudes.sort((a, b) => a - b);
    return {
        project: { uid: uidOf(p, 'The project'), name: p.name, vessel: p.vessel ?? null, cruiseId: p.cruise_id ?? null }, simulated: Boolean(p.simulated), format: p.format ?? null, vehicle: vehicles[0].name,
        zone: longitudes.length ? zoneOf(longitudes[Math.floor(longitudes.length / 2)]) : null, sensors, notes, dives,
        files: has('files') ? all('SELECT * FROM files').map((f) => ({ path: f.path, kind: f.kind, bytes: f.bytes ?? null, sha256: f.sha256 ?? null })) : [],
    };
}

module.exports = { isSqlite, readBridgeFile, zoneOf };
