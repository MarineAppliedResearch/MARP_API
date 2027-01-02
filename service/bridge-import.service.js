/**
 * Importing a MARE Bridge project file into a cruise (MarineAppliedResearch/MARP#39).
 *
 * One file sets the whole cruise up: the ROV and UTM zone, the dives, lines and off-transect
 * stretches, the crew's log, the video gaps and the readings. Processing it is a separate step, as for
 * any other cruise.
 *
 * Bridge sends a fresh copy of the same file after each dive, so importing has to be repeatable:
 * every dive, line and stretch is matched by Bridge's permanent id. One that was changed in MARP
 * since the last import keeps MARP's version, and the import says so.
 *
 * @fileoverview The database side of importing Bridge project files.
 * @module service/bridge-import.service
 */

'use strict';

const db = require('../model');
const videoClock = require('./video-clock.service');
const { storeReadings } = require('./positional-read.service');

const { sequelize } = db;

/** A video whose own times disagree by more than this has no single start MARP could use. */
const MAX_DRIFT_MS = 100;

/** The columns each kind of record has here, as compared with what was last imported. */
const TABLES = {
    dive: { table: 'dives', columns: ['start_utc', 'end_utc'] },
    line: { table: 'transects', columns: ['label', 'start_utc', 'end_utc'] },
    segment: { table: 'transect_segments', columns: ['type', 'start_utc', 'end_utc', 'notes'] },
};
const asText = (row, columns) => JSON.stringify(columns.map((c) => (row[c] instanceof Date ? row[c].toISOString() : row[c] ?? null)));

/**
 * @param {number} projectId
 * @param {{id: number}} rawFile - The raw_files row, already made.
 * @param {object} file - readBridgeFile's result.
 * @param {number|null} userId
 * @param {object} tools - positional.service's own: {StepError, siteIdOf, latLonToUtm}.
 * @param {object} t - The transaction everything is done in.
 * @returns {Promise<object>} What was imported, and `notes` in plain words.
 */
async function importBridge(projectId, rawFile, file, userId, { StepError, siteIdOf, latLonToUtm }, t) {
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t, type: db.Sequelize.QueryTypes.SELECT });
    const run = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t });
    const notes = [...file.notes];

    // ---- is this the right cruise?
    const [other] = await q(`SELECT details->'project'->>'name' AS name FROM raw_files WHERE project_id = :projectId AND kind = 'bridge' AND id <> :id
                              AND details->'project'->>'uid' <> :uid LIMIT 1`, { projectId, id: rawFile.id, uid: file.project.uid });
    if (other) throw new StepError(`This cruise already holds the Bridge project "${other.name}"; this file is "${file.project.name}". Start a cruise of its own for it.`);
    const [foreign] = await q(`SELECT d.dive_number FROM dives d WHERE d.project_id = :projectId
                                AND NOT EXISTS (SELECT 1 FROM bridge_records b WHERE b.project_id = d.project_id AND b.kind = 'dive' AND b.record_id = d.id) LIMIT 1`, { projectId });
    const [known] = await q("SELECT 1 AS yes FROM bridge_records WHERE project_id = :projectId AND kind = 'dive' LIMIT 1", { projectId });
    if (foreign && !known) throw new StepError('This cruise already has dives that did not come from Bridge. Start a cruise of its own for this file.');

    // ---- the ROV and the zone
    let [vehicle] = await q('SELECT id, name FROM vehicles WHERE lower(name) = lower(:name)', { name: file.vehicle });
    if (!vehicle) {
        [vehicle] = await q('INSERT INTO vehicles (name) VALUES (:name) RETURNING id, name', { name: file.vehicle });
        notes.push(`${file.vehicle} is a new ROV in MARP.`);
    }
    const [setup] = await q('SELECT s.vehicle_id, s.utm_zone, v.name FROM positional_setups s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.project_id = :projectId', { projectId });
    if (setup && setup.vehicle_id !== vehicle.id) throw new StepError(`This cruise is set up for ${setup.name}; the file's dives are ${file.vehicle}'s.`);
    const zone = setup?.utm_zone ?? file.zone;
    if (!zone) throw new StepError('The file has no positions, so MARP cannot tell its UTM zone. Set the cruise up first, then import it again.');
    if (!setup) {
        await run(`INSERT INTO positional_setups (project_id, vehicle_id, utm_zone, changed_by_user_id) VALUES (:projectId, :vehicle, :zone, :userId)`,
            { projectId, vehicle: vehicle.id, zone, userId });
    }

    // ---- dives, lines and off-transect stretches, by Bridge's ids
    const before = new Map((await q('SELECT kind, uid, record_id, imported FROM bridge_records WHERE project_id = :projectId', { projectId })).map((r) => [`${r.kind}|${r.uid}`, r]));
    const kept = [];
    /** Add or update one record; returns its id here. */
    const save = async (kind, uid, values, extra, say) => {
        const { table, columns } = TABLES[kind];
        const was = before.get(`${kind}|${uid}`);
        const want = asText(values, columns);
        const [now] = was ? await q(`SELECT id, ${columns.join(', ')} FROM ${table} WHERE id = :id`, { id: was.record_id }) : [];
        let id = now?.id;
        if (!now) {
            const all = { ...values, ...extra };
            [{ id }] = await q(`INSERT INTO ${table} (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map((k) => `:${k}`).join(', ')}) RETURNING id`, all);
        } else if (asText(now, columns) !== JSON.stringify(was.imported)) {
            // Changed here since: MARP's version stands, and stays the one compared next time.
            if (asText(now, columns) !== want) kept.push(say);
            return id;
        } else if (asText(now, columns) !== want) {
            await run(`UPDATE ${table} SET ${columns.map((c) => `${c} = :${c}`).join(', ')} WHERE id = :id`, { ...values, id });
        }
        await run(`INSERT INTO bridge_records (project_id, kind, uid, record_id, imported) VALUES (:projectId, :kind, :uid, :id, :want)
                   ON CONFLICT (project_id, kind, uid) DO UPDATE SET record_id = EXCLUDED.record_id, imported = EXCLUDED.imported`, { projectId, kind, uid, id, want });
        return id;
    };

    const counts = { dives: 0, lines: 0, off: 0, events: 0, gaps: 0, readings: 0 };
    const numbers = new Set((await q('SELECT dive_number FROM dives WHERE project_id = :projectId', { projectId })).map((d) => d.dive_number));
    const rows = [];
    for (const d of file.dives) {
        let number = d.label;
        if (!number || (numbers.has(number) && !before.has(`dive|${d.uid}`))) { let n = 1; while (numbers.has(String(n))) n += 1; number = String(n); }
        const siteId = d.site ? await siteIdOf(d.site, t) : null;
        const diveId = await save('dive', d.uid, { start_utc: d.start, end_utc: d.end }, { project_id: projectId, dive_number: number, vehicle_id: vehicle.id, site_id: siteId }, `dive ${number}`);
        const [{ dive_number: dive }] = await q('SELECT dive_number FROM dives WHERE id = :diveId', { diveId });
        numbers.add(dive); counts.dives += 1;

        const lineIds = new Map(); const segmentUids = [];
        for (const l of d.lines) {
            const lineId = await save('line', l.uid, { label: l.label, start_utc: l.start, end_utc: l.end }, { dive_id: diveId, kind: 'survey', site_id: siteId, do_not_process: false }, `line ${l.label} of dive ${dive}`);
            lineIds.set(l.uid, lineId); counts.lines += 1;
            for (const s of l.off) {
                await save('segment', s.uid, { type: 'off', start_utc: s.start, end_utc: s.end, notes: s.reason }, { transect_id: lineId }, `an off-transect stretch on line ${l.label} of dive ${dive}`);
                segmentUids.push(s.uid); counts.off += 1;
            }
        }
        // A stretch Bridge has since taken back goes too, unless it was changed here.
        for (const [key, was] of before) {
            if (was.kind !== 'segment' || segmentUids.includes(was.uid)) continue;
            const [now] = await q(`SELECT g.type, g.start_utc, g.end_utc, g.notes FROM transect_segments g JOIN transects x ON x.id = g.transect_id WHERE g.id = :id AND x.dive_id = :diveId`, { id: was.record_id, diveId });
            if (!now || asText(now, TABLES.segment.columns) !== JSON.stringify(was.imported)) continue;
            await run('DELETE FROM transect_segments WHERE id = :id', { id: was.record_id });
            await run("DELETE FROM bridge_records WHERE project_id = :projectId AND kind = 'segment' AND uid = :uid", { projectId, uid: was.uid });
            before.delete(key);
        }

        // ---- the log and the gaps: Bridge's own record, replaced by the newer copy of it
        await run('DELETE FROM dive_events WHERE dive_id = :diveId', { diveId });
        for (const e of d.events) {
            await run(`INSERT INTO dive_events (dive_id, uid, recorded_at, kind, note, transect_id, camera, actor, cancelled_by_uid, raw_file_id)
                       VALUES (:diveId, :uid, :at, :kind, :note, :line, :camera, :actor, :cancelledBy, :file)`, { ...e, diveId, line: lineIds.get(e.lineUid) ?? null, file: rawFile.id });
        }
        await run('DELETE FROM video_gaps WHERE dive_id = :diveId', { diveId });
        for (const g of d.gaps) {
            await run(`INSERT INTO video_gaps (dive_id, uid, camera, main_camera, start_utc, end_utc, confirmed, raw_file_id)
                       VALUES (:diveId, :uid, :camera, :main, :start, :end, :confirmed, :file)`, { ...g, diveId, file: rawFile.id });
        }
        counts.events += d.events.length; counts.gaps += d.gaps.length;

        // ---- the readings. An earlier copy's readings of this dive go: the file itself is kept.
        await run(`DELETE FROM raw_readings r USING raw_files f WHERE f.id = r.raw_file_id AND f.project_id = :projectId AND f.kind = 'bridge' AND f.id <> :id AND r.dive = :dive`,
            { projectId, id: rawFile.id, dive });
        for (const r of d.readings) {
            rows.push(...readingRows(r, dive, zone, latLonToUtm, rows.length));
            counts.readings += [r.values, r.position, r.other].reduce((n, v) => n + Object.keys(v).length, 0);
        }
    }
    await storeReadings(rawFile.id, rows, t);
    await run('UPDATE raw_files SET read_at = NOW(), details = :details WHERE id = :id', { id: rawFile.id,
        details: JSON.stringify({ project: file.project, simulated: file.simulated, format: file.format, channels: file.channels, files: file.files }) });
    if (kept.length) notes.push(`Changed in MARP since the last import, so left as they are here: ${kept.join('; ')}.`);
    return { ...counts, notes };
}

/** One moment's readings as raw_readings rows: a tracking fix, and the sensors. */
function readingRows(r, dive, zone, latLonToUtm, count) {
    const out = [];
    const add = (row) => out.push({ dive, stamped_at: r.at, line_number: count + out.length + 1, ...row });
    const p = r.position;
    if (Object.keys(p).length) {
        const rov = p.latitude !== undefined && p.longitude !== undefined ? latLonToUtm(p.latitude, p.longitude, zone) : null;
        const ship = p.boat_latitude !== undefined && p.boat_longitude !== undefined ? latLonToUtm(p.boat_latitude, p.boat_longitude, zone) : null;
        // The degrees are kept beside the metres worked out from them: they are what was recorded.
        add({ reading_kind: 'position', x: rov?.x, y: rov?.y, ship_x: ship?.x, ship_y: ship?.y, other: p });
    }
    const other = Object.keys(r.other).length ? r.other : null;
    if (other || Object.keys(r.values).length) add({ reading_kind: 'sensors', ...r.values, other });
    return out;
}

/**
 * Each video's start, from the file's own video times. Done after the import is saved. A clock a person
 * set or synced in MARP is left alone; one MARP only read off the file name is replaced.
 *
 * @returns {Promise<{set: string[], notes: string[]}>}
 */
async function setVideoClocks(file, userId) {
    const set = []; const notes = [];
    for (const v of file.dives.flatMap((d) => d.videos)) {
        if (v.driftMs > MAX_DRIFT_MS) { notes.push(`${v.name}: its times drift by ${v.driftMs} ms from start to end, so MARP did not set its clock.`); continue; }
        const now = await videoClock.describe(v.name);
        if (now.recorded_start && (now.start_source !== 'file-name' || new Date(now.recorded_start).getTime() === v.start.getTime())) continue;
        await videoClock.setClock({ videoSource: v.name, start: v.start.toISOString(), source: 'synced', userId });
        set.push(v.name);
    }
    return { set, notes };
}

module.exports = { importBridge, setVideoClocks, readingRows };
