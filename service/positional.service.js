/**
 * Positional processing, step by step, for the dashboard (#405).
 *
 * Each function is one thing a biologist does on the positional processing dashboard: set the
 * project up, give it its dive/line/stop tables, upload raw files, map their columns and read them,
 * correct them, process a dive, and check the result. The calculations are elsewhere
 * (positional-read, -process, -derived, -qa); this is where they meet the database.
 *
 * A project that already has positions from an import (CAMPA 2025 from its Access file, say) is
 * never processed: its dives' positions were not made by MARP and are left alone (A1).
 *
 * @fileoverview The positional processing dashboard's service.
 * @module service/positional.service
 */

'use strict';

const db = require('../model');
const storage = require('./positional-storage.service');
const { readFile, readLog, fillCtd } = require('./positional-read.service');
const { numberedFields, layoutFromHeaderConfig, DEFAULT_HEADER_CONFIG, layoutProblems, readLine: readRawLine, fieldsOf, READINGS, summarise: summariseProblems, zoneFromHypackHeader, kindOf, powerRecords, linesOf: fileLinesOf, smShape, separatorOf, smHeaderFor, TEXT_READINGS } = require('./positional-read');
const { parseTable } = require('./positional-tables');
const { processDive: runDive, applyCleaning, compassToTrack, movePoints, withLatLon, secondOf, momentOf, DEFAULTS } = require('./positional-process');
const fixes = require('./positional-fixes');
const { FUNCTIONS: FORMULA_FUNCTIONS } = require('./positional-formula');
const stagesOf = require('./positional-stages');
const queries = require('./positional-queries');
const marksLib = require('./positional-marks');
const motion = require('./positional-motion');
const path = require('path');
const { Worker } = require('worker_threads');
const { FFMPEG_PATH } = require('../config/thumbnails');
const { derive } = require('./positional-derived');
const { checkDive, gapFindings, QA_DEFAULTS, SENSOR_RANGES, RANGE_DEFAULTS, RANGE_NAMES } = require('./positional-qa');
const { stretchesOf, protectLineEnds, lineOf, summarise, whatChanged, videosAt } = require('./positional-clean');
const { utmToLatLon } = require('../scripts/load-position-data');
const { readBridgeFile } = require('./bridge-file');
const { importBridge, setVideoClocks } = require('./bridge-import.service');
const sensorsLib = require('./positional-sensors');
const diveLog = require('./dive-log.service');
const jellyfinRepository = require('../repository/jellyfin.repository');
// Videos are found on Jellyfin by name, never by a stored item id: ids change, names do not.
const { resolveVideo } = require('./mosaic-video-context.service');
const videoClock = require('./video-clock.service');
const logger = require('../logger/api.logger');
const { PROXY_PATH } = require('../middleware/jellyfin-proxy.middleware');
const { MEDIA_CLIENT_IDENTITY } = require('../config/gpu-orchestration');
const { version: CODE_VERSION } = require('../package.json');

const { sequelize } = db;
const SELECT = { type: db.Sequelize.QueryTypes.SELECT };

/** A known, plain-language refusal; the routes turn it into a 400 or 404. */
class StepError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

const q = (sql, replacements, t) => sequelize.query(sql, { replacements, transaction: t, ...SELECT });
const run = (sql, replacements, t) => sequelize.query(sql, { replacements, transaction: t });

async function project(projectId) {
    const [p] = await q('SELECT project_id AS id, name FROM projects WHERE project_id = :projectId', { projectId });
    if (!p) throw new StepError('There is no such project.', 404);
    return p;
}

/** Imported positions: rows a MARP run did not make. */
async function hasImportedPositions(diveIdOrProject, byProject = false) {
    const [r] = await q(
        `SELECT EXISTS (SELECT 1 FROM position_samples p ${byProject ? 'JOIN dives d ON d.id = p.dive_id WHERE d.project_id = :id' : 'WHERE p.dive_id = :id'}
                AND p.run_id IS NULL) AS yes`, { id: diveIdOrProject });
    return r.yes;
}

// ---------------------------------------------------------------------------------- overview

/** Everything the dashboard shows for a project, step by step. */
async function overview(projectId) {
    const p = await project(projectId);
    const [setup] = await q(`SELECT s.vehicle_id AS "vehicleId", v.name AS vehicle, s.utm_zone AS "utmZone"
                               FROM positional_setups s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.project_id = :projectId`, { projectId });
    const dives = await q(
        `SELECT d.id, d.dive_number AS dive, d.start_utc AS start, d.end_utc AS "end", d.notes, (SELECT code FROM sites WHERE id = d.site_id) AS site,
                (SELECT COUNT(*)::int FROM position_samples ps WHERE ps.dive_id = d.id) AS seconds,
                (SELECT COUNT(*)::int FROM position_samples ps WHERE ps.dive_id = d.id AND ps.run_id IS NULL) AS "importedSeconds",
                (SELECT row_to_json(r) FROM (SELECT id, source, status, error, started_at AS "startedAt", finished_at AS "finishedAt", reason
                   FROM positional_runs WHERE dive_id = d.id ORDER BY started_at DESC LIMIT 1) r) AS "lastRun",
                (SELECT COUNT(*)::int FROM cleaning_decisions c WHERE c.dive_id = d.id AND c.withdrawn_at IS NULL) AS cleanings,
                (SELECT string_agg(c.name || CASE WHEN c.role <> '' THEN ' (' || c.role || ')' ELSE '' END, ', ' ORDER BY c.role, c.name) FROM dive_crew c WHERE c.dive_id = d.id) AS crew
           FROM dives d WHERE d.project_id = :projectId
          ORDER BY CASE WHEN d.dive_number ~ '^[0-9]+$' THEN d.dive_number::int END, d.dive_number`, { projectId });
    const lines = await q(
        `SELECT x.id, d.dive_number AS dive, x.label AS line, x.start_utc AS start, x.end_utc AS "end", x.notes, x.do_not_process AS "doNotProcess", (SELECT code FROM sites WHERE id = x.site_id) AS site
           FROM transects x JOIN dives d ON d.id = x.dive_id WHERE d.project_id = :projectId AND x.kind = 'survey'
          ORDER BY x.start_utc NULLS LAST, x.label`, { projectId });
    const stops = await q(
        `SELECT g.id, d.dive_number AS dive, x.label AS line, g.type, g.start_utc AS start, g.end_utc AS "end", g.notes
           FROM transect_segments g JOIN transects x ON x.id = g.transect_id JOIN dives d ON d.id = x.dive_id
          WHERE d.project_id = :projectId ORDER BY g.start_utc`, { projectId });
    const files = await q(
        `SELECT f.id, f.kind, f.file_name AS name, f.size_bytes::bigint AS bytes, f.sha256, f.uploaded_at AS "uploadedAt",
                f.read_at AS "readAt", f.column_layout_id AS "layoutId", f.storage_key IS NOT NULL AS stored,
                (SELECT COUNT(*)::int FROM raw_readings r WHERE r.raw_file_id = f.id) AS readings
           FROM raw_files f WHERE f.project_id = :projectId ORDER BY f.kind, f.file_name`, { projectId });
    const marks = await cleanedMarks(dives.map((d) => d.id));
    for (const d of dives) d.cleaned = marks.get(d.id) || null;
    const fixSteps = await stepsOf(projectId, { all: true });
    // The dashboard's Corrections step lists the clock shifts as it always has.
    const corrections = fixSteps.filter((f) => f.kind === 'time_offset' && !f.supersededAt).map((f) => ({
        id: f.id, kind: f.kind, timeOffsetSeconds: f.definition.seconds, reason: f.reason,
        fileId: f.scope.fileId ?? null, fileName: f.scope.fileId ? files.find((x) => x.id === f.scope.fileId)?.name ?? null : null,
        diveId: f.scope.diveIds?.[0] ?? null, dive: f.scope.diveIds?.length ? dives.find((x) => x.id === f.scope.diveIds[0])?.dive ?? null : null,
        createdAt: f.createdAt, withdrawnAt: f.withdrawnAt, withdrawnReason: f.withdrawnReason }));
    // The full-rate logs a Bridge project file lists: taken by name when they are dropped in with it.
    const bridgeLogs = (await q("SELECT DISTINCT l->>'name' AS name FROM bridge_dives b JOIN dives d ON d.id = b.dive_id, jsonb_array_elements(b.logs) l WHERE d.project_id = :projectId", { projectId })).map((l) => l.name);
    return { project: p, setup: setup ?? null, bridgeLogs, imported: await hasImportedPositions(projectId, true), dives, lines, stops, files, corrections, fixSteps };
}

// ---------------------------------------------------------------------------------- setup

async function saveSetup(projectId, { vehicleId, utmZone }, userId) {
    await project(projectId);
    if (!Number.isInteger(utmZone) || utmZone < 1 || utmZone > 60) throw new StepError('The UTM zone is a whole number from 1 to 60 (California is 10 or 11).');
    const [v] = await q('SELECT id FROM vehicles WHERE id = :vehicleId', { vehicleId });
    if (!v) throw new StepError('Choose the ROV.');
    await run(`INSERT INTO positional_setups (project_id, vehicle_id, utm_zone, changed_by_user_id) VALUES (:projectId, :vehicleId, :utmZone, :userId)
               ON CONFLICT (project_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, utm_zone = EXCLUDED.utm_zone,
                  changed_by_user_id = EXCLUDED.changed_by_user_id, changed_at = NOW()`, { projectId, vehicleId, utmZone, userId });
    await run('UPDATE dives SET vehicle_id = :vehicleId WHERE project_id = :projectId AND vehicle_id IS NULL', { projectId, vehicleId });
    return overview(projectId);
}

const vehicles = () => q(`SELECT v.id, v.name,
    COALESCE((SELECT json_agg(json_build_object('id', vv.id, 'name', vv.name, 'from', vv.effective_from,
        'mid', vv.width_midscreen, 'bottom', vv.width_bottomscreen, 'lasers', vv.laser_spacing_m) ORDER BY vv.effective_from NULLS FIRST)
      FROM vehicle_versions vv WHERE vv.vehicle_id = v.id), '[]') AS versions
    FROM vehicles v ORDER BY v.name`);

// ---------------------------------------------------------------------------------- tables

async function diveId(projectId, dive, t, create = false, vehicleId = null) {
    const [d] = await q('SELECT id FROM dives WHERE project_id = :projectId AND dive_number = :dive', { projectId, dive }, t);
    if (d) return d.id;
    if (!create) return null;
    const [n] = await q('INSERT INTO dives (project_id, dive_number, vehicle_id) VALUES (:projectId, :dive, :vehicleId) RETURNING id', { projectId, dive, vehicleId }, t);
    return n.id;
}

/**
 * Pasted or uploaded rows of one table, saved: a row matching an existing dive, line or stop
 * updates it, a new one is added. Nothing is saved when any row cannot be read.
 */
/**
 * A site as a dive log writes it, matched to MARP's sites by code: case, spaces, hyphens and
 * underscores do not count, so "PSG-2" is PSG2. A code no site has is a new site, added with the
 * code as written (Isaac, 2026-12-23); one that matches two sites is left out -- never a guess.
 *
 * @param {Set<string>} [created] - Collects the codes added.
 * @returns {Promise<number|null>} null when it matches more than one site.
 */
async function siteIdOf(text, t, created = null) {
    const code = String(text ?? '').trim();
    if (!code) return null;
    const found = await q(`SELECT id FROM sites WHERE upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g')) = upper(regexp_replace(:s, '[^A-Za-z0-9]', '', 'g')) LIMIT 2`, { s: code }, t);
    if (found.length === 1) return found[0].id;
    if (found.length > 1) return null;
    const [row] = await q(`INSERT INTO sites (code, name, created_at, updated_at) VALUES (:code, :code, NOW(), NOW())
                           ON CONFLICT (code) DO UPDATE SET updated_at = sites.updated_at RETURNING id`, { code }, t);
    created?.add(code);
    return row.id;
}

/** A dive's site, and its lines' that have none of their own or had the dive's old one. */
async function setDiveSite(did, siteId, t) {
    const [old] = await q('SELECT site_id FROM dives WHERE id = :did', { did }, t);
    await run('UPDATE dives SET site_id = :siteId WHERE id = :did', { did, siteId }, t);
    await run('UPDATE transects SET site_id = :siteId WHERE dive_id = :did AND (site_id IS NULL OR site_id = :old)', { did, siteId, old: old?.site_id ?? null }, t);
}

async function importTable(projectId, kind, text, options = {}) {
    await project(projectId);
    const { rows, problems, pastMidnight } = parseTable(kind, text, options);
    if (problems.length) return { saved: 0, problems, pastMidnight };
    const [setup] = await q('SELECT vehicle_id FROM positional_setups WHERE project_id = :projectId', { projectId });
    const vehicleId = setup?.vehicle_id ?? null;
    const missing = [];
    const unmatched = new Set();
    const created = new Set();
    await sequelize.transaction(async (t) => {
        for (const r of rows) {
            const siteId = r.site ? await siteIdOf(r.site, t, created) : null;
            if (r.site && !siteId) unmatched.add(r.site);
            if (kind === 'dives') {
                const id = await diveId(projectId, r.dive, t, true, vehicleId);
                await run('UPDATE dives SET start_utc = :start, end_utc = :end, notes = COALESCE(:notes, notes) WHERE id = :id', { id, ...r }, t);
                if (siteId) await setDiveSite(id, siteId, t);
                continue;
            }
            const did = await diveId(projectId, r.dive, t, kind === 'lines', vehicleId);
            if (!did) { missing.push(`dive ${r.dive}`); continue; }
            if (kind === 'lines') {
                // A line's own site, or else its dive's.
                await run(`INSERT INTO transects (dive_id, label, kind, start_utc, end_utc, do_not_process, notes, site_id)
                           VALUES (:did, :line, 'survey', :start, :end, :dnp, :notes, COALESCE(:siteId, (SELECT site_id FROM dives WHERE id = :did)))
                           ON CONFLICT (dive_id, kind, label) DO UPDATE SET start_utc = EXCLUDED.start_utc, end_utc = EXCLUDED.end_utc,
                              do_not_process = EXCLUDED.do_not_process, notes = COALESCE(EXCLUDED.notes, transects.notes),
                              site_id = COALESCE(:siteId, transects.site_id, EXCLUDED.site_id)`,
                { did, line: r.line, start: r.start, end: r.end, dnp: r.doNotProcess, notes: r.notes, siteId }, t);
                continue;
            }
            const [x] = await q(`SELECT id FROM transects WHERE dive_id = :did AND label = :line AND kind = 'survey'`, { did, line: r.line }, t);
            if (!x) { missing.push(`line ${r.line} on dive ${r.dive}`); continue; }
            for (const type of r.types) {
                await run(`INSERT INTO transect_segments (transect_id, type, start_utc, end_utc, notes) VALUES (:x, :type, :start, :end, :notes)
                           ON CONFLICT (transect_id, type, start_utc) DO UPDATE SET end_utc = EXCLUDED.end_utc, notes = EXCLUDED.notes`,
                { x: x.id, type, start: r.start, end: r.end, notes: r.notes }, t);
            }
        }
        if (missing.length) throw new StepError(`Nothing was saved: these are not in the project yet -- ${[...new Set(missing)].join(', ')}. Add the ${kind === 'stops' ? 'lines' : 'dives'} first.`);
    });
    if (kind !== 'stops') await linkSessions(projectId);
    return { saved: rows.length, problems: [], unmatchedSites: [...unmatched], createdSites: [...created] };
}

/**
 * The cruise's sessions with no transect yet, linked to one now it may exist -- a run on a line
 * typed in after the run (2026-12-23). The same rule as the position importer (R6) and a run's
 * own session: the dive and line, a transect before a whole line, marine debris never.
 */
async function linkSessions(projectId) {
    await q(`UPDATE sessions s SET transect_id = (SELECT x.id FROM transects x JOIN dives d ON d.id = x.dive_id
                                                 WHERE d.project_id = s.project_id AND d.dive_number = s.dive AND x.label = s.line
                                                 ORDER BY (x.kind = 'line'), x.id LIMIT 1)
              WHERE s.project_id = :projectId AND s.transect_id IS NULL AND s.type <> 'MarineDebris'`, { projectId });
}

/**
 * One row typed or edited on the page: the same reading of dates and times as a pasted table. A new
 * row is added; an existing one (by id) is changed in place, so a dive keeps its positions.
 */
async function saveRow(projectId, kind, row, id = null) {
    let createdSites = [];
    const header = { dives: 'Dive,Site,BDate,BTC,EDate,ETC,Notes', lines: 'Dive,Line,Site,BDate,BTC,EDate,ETC,Do Not Process,Notes', stops: 'Dive,Line,Type,BDate,BTC,EDate,ETC,Notes' }[kind];
    if (!header) throw new StepError('A row is a dive, a line or a stop.');
    const cells = { dives: [row.dive, row.site, row.startDate, row.startTime, row.endDate, row.endTime, row.notes],
        lines: [row.dive, row.line, row.site, row.startDate, row.startTime, row.endDate, row.endTime, row.doNotProcess ? 1 : 0, row.notes],
        stops: [row.dive, row.line, row.type, row.startDate, row.startTime, row.endDate, row.endTime, row.notes] }[kind];
    const text = `${header}\n${cells.map(csvCell).join(',')}`;
    const options = { pastMidnight: row.pastMidnight === true };
    if (!id) return importTable(projectId, kind, text, options);
    const { rows, problems, pastMidnight } = parseTable(kind, text, options);
    if (problems.length) return { saved: 0, problems: problems.map((p) => p.replace(/^Row 2: /, '')), pastMidnight };
    const [r] = rows;
    if (kind === 'dives') {
        const [hit] = await q(`UPDATE dives SET dive_number = :dive, start_utc = :start, end_utc = :end, notes = :notes
                                WHERE id = :id AND project_id = :projectId RETURNING id`, { id, projectId, ...r });
        if (!hit) throw new StepError('There is no such dive in this project.', 404);
        if (r.site) {
            const created = new Set();
            const siteId = await siteIdOf(r.site, undefined, created);
            if (!siteId) return { saved: 1, problems: [], unmatchedSites: [r.site] };
            if (created.size) createdSites = [...created];
            await sequelize.transaction((t) => setDiveSite(id, siteId, t));
        }
    } else if (kind === 'lines') {
        const did = await diveId(projectId, r.dive);
        if (!did) throw new StepError(`Dive ${r.dive} is not in the project; add it first.`);
        const [hit] = await q(`UPDATE transects x SET dive_id = :did, label = :line, start_utc = :start, end_utc = :end, do_not_process = :dnp, notes = :notes
                                FROM dives d WHERE x.id = :id AND d.id = x.dive_id AND d.project_id = :projectId RETURNING x.id`,
        { id, projectId, did, line: r.line, start: r.start, end: r.end, dnp: r.doNotProcess, notes: r.notes });
        if (!hit) throw new StepError('There is no such line in this project.', 404);
        if (r.site) {
            const created = new Set();
            const siteId = await siteIdOf(r.site, undefined, created);
            if (!siteId) return { saved: 1, problems: [], unmatchedSites: [r.site] };
            if (created.size) createdSites = [...created];
            await run('UPDATE transects SET site_id = :siteId WHERE id = :id', { id, siteId });
        }
    } else {
        if (r.types.length !== 1) throw new StepError('Edit one stop type at a time.');
        const did = await diveId(projectId, r.dive);
        const [x] = did ? await q(`SELECT id FROM transects WHERE dive_id = :did AND label = :line AND kind = 'survey'`, { did, line: r.line }) : [];
        if (!x) throw new StepError(`Line ${r.line} on dive ${r.dive} is not in the project; add it first.`);
        const [hit] = await q(`UPDATE transect_segments g SET transect_id = :x, type = :type, start_utc = :start, end_utc = :end, notes = :notes
                                FROM transects t JOIN dives d ON d.id = t.dive_id
                               WHERE g.id = :id AND t.id = g.transect_id AND d.project_id = :projectId RETURNING g.id`,
        { id, projectId, x: x.id, type: r.types[0], start: r.start, end: r.end, notes: r.notes });
        if (!hit) throw new StepError('There is no such stop in this project.', 404);
    }
    if (kind !== 'stops') await linkSessions(projectId);
    return { saved: 1, problems: [], createdSites };
}
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/** Delete a dive, line or stop. A dive with positions, or a line with sessions linked, is refused. */
async function deleteRow(projectId, kind, id) {
    if (kind === 'dives') {
        const [d] = await q(`SELECT (SELECT COUNT(*) FROM position_samples p WHERE p.dive_id = :id)::int AS seconds FROM dives WHERE id = :id AND project_id = :projectId`, { id, projectId });
        if (!d) throw new StepError('There is no such dive in this project.', 404);
        if (d.seconds) throw new StepError('This dive has positions; it cannot be deleted.');
        await run('DELETE FROM dives WHERE id = :id', { id });
    } else if (kind === 'lines') {
        const [x] = await q(`SELECT (SELECT COUNT(*) FROM sessions s WHERE s.transect_id = x.id)::int AS sessions
                               FROM transects x JOIN dives d ON d.id = x.dive_id WHERE x.id = :id AND d.project_id = :projectId`, { id, projectId });
        if (!x) throw new StepError('There is no such line in this project.', 404);
        if (x.sessions) throw new StepError('Video sessions are linked to this line; it cannot be deleted.');
        await run('DELETE FROM transects WHERE id = :id', { id });
    } else {
        const [g] = await q(`SELECT g.id FROM transect_segments g JOIN transects x ON x.id = g.transect_id JOIN dives d ON d.id = x.dive_id
                              WHERE g.id = :id AND d.project_id = :projectId`, { id, projectId });
        if (!g) throw new StepError('There is no such stop in this project.', 404);
        await run('DELETE FROM transect_segments WHERE id = :id', { id });
    }
    return { deleted: id };
}

// ---------------------------------------------------------------------------------- files

/** What a file name says it is: SM is .out, Hypack raw .RAW, OSD a .txt. */
async function addFile(projectId, { name, buffer, kind }, userId) {
    await project(projectId);
    const sha256 = require('crypto').createHash('sha256').update(buffer).digest('hex');
    // What is in the file says what it is; anything that is none of the three is left out, by name.
    let k = kind || kindOf(name, buffer.subarray(0, 65536).toString('latin1'));
    // A full-rate log a Bridge project file lists is kept with it: it is the raw record, whatever its format.
    if (!k && await listedByBridge(projectId, sha256)) k = 'bridge_log';
    if (!['osd', 'sm', 'hypack', 'ctd', 'bridge', 'bridge_log'].includes(k)) throw new StepError(`${name} is not an SM, OSD, Hypack raw, CTD or Bridge project file, so it was left out.`);
    const [dupe] = await q('SELECT id, file_name, storage_key FROM raw_files WHERE project_id = :projectId AND sha256 = :sha256', { projectId, sha256 });
    // MARP once removed older cruises' files, and asks for one again when it is needed: put it back.
    if (dupe && !(await storage.has(dupe.storage_key))) {
        const back = await storage.keep(projectId, dupe.id, dupe.file_name, buffer);
        await run('UPDATE raw_files SET storage_key = :key WHERE id = :id', { key: back.storageKey, id: dupe.id });
        return { id: dupe.id, kind: k, restored: true, backedUp: back.backedUp, backupProblem: back.backupProblem, message: `${dupe.file_name} was missing from this server and is back.` };
    }
    if (dupe) return { id: dupe.id, duplicate: true, message: `${name} is the same file as ${dupe.file_name}, already uploaded.` };
    if (k === 'bridge') return addBridgeFile(projectId, { name, buffer, sha256 }, userId);
    const [row] = await q(`INSERT INTO raw_files (project_id, kind, file_name, sha256, size_bytes, uploaded_by_user_id)
                           VALUES (:projectId, :k, :name, :sha256, :size, :userId) RETURNING id`, { projectId, k, name, sha256, size: buffer.length, userId });
    const kept = await storage.keep(projectId, row.id, name, buffer);
    // A file with nothing in it has nothing to read: it is read as it arrives, so it never waits on the Read step.
    const empty = k === 'bridge_log' || !buffer.toString('latin1').trim();
    await run(`UPDATE raw_files SET storage_key = :key${empty ? ', read_at = NOW()' : ''} WHERE id = :id`, { key: kept.storageKey, id: row.id });
    // A power or error log's format is fixed, and a CTD file names its own columns: read now, with nothing to map.
    const read = ['power', 'errors', 'ctd'].includes(k) ? await readLog(row.id, buffer.toString('latin1'), k, name) : null;
    if (k === 'ctd' && read.stored) await ctdForFile(row.id);
    return { id: row.id, kind: k, backedUp: kept.backedUp, backupProblem: kept.backupProblem, ...(empty && k !== 'bridge_log' ? { empty: true } : {}), ...(read ? { read } : {}) };
}

/**
 * A MARE Bridge project file, kept and imported in one go: it names its own columns and carries the
 * dives and lines, so there is nothing to map and no table to type. All of it is saved, or none.
 */
async function addBridgeFile(projectId, { name, buffer, sha256 }, userId) {
    let file;
    try { file = readBridgeFile(buffer); } catch (error) { throw new StepError(`${name}: ${error.message}`); }
    const { id, kept, imported } = await sequelize.transaction(async (t) => {
        const [row] = await q(`INSERT INTO raw_files (project_id, kind, file_name, sha256, size_bytes, uploaded_by_user_id)
                               VALUES (:projectId, 'bridge', :name, :sha256, :size, :userId) RETURNING id`, { projectId, name, sha256, size: buffer.length, userId }, t);
        const done = await importBridge(projectId, row, file, userId, { StepError, siteIdOf, latLonToUtm }, t);
        // Last, so a file that could not be imported is not kept either.
        const stored = await storage.keep(projectId, row.id, name, buffer);
        await run('UPDATE raw_files SET storage_key = :key WHERE id = :id', { key: stored.storageKey, id: row.id }, t);
        return { id: row.id, kept: stored, imported: done };
    });
    await linkSessions(projectId);
    const clocks = await setVideoClocks(file, userId);
    return { id, kind: 'bridge', backedUp: kept.backedUp, backupProblem: kept.backupProblem,
        imported: { ...imported, project: file.project.name, simulated: file.simulated, clocks: clocks.set.length, notes: [...imported.notes, ...clocks.notes] } };
}

/** Whether one of a cruise's Bridge project files lists a file with this checksum. */
async function listedByBridge(projectId, sha256) {
    const [r] = await q(`SELECT 1 AS yes FROM bridge_dives b JOIN dives d ON d.id = b.dive_id WHERE d.project_id = :projectId AND b.logs @> CAST(:one AS jsonb) LIMIT 1`,
        { projectId, one: JSON.stringify([{ sha256 }]) });
    return Boolean(r);
}

/**
 * A cruise made from a Bridge project file, or brought up to date when MARP already has that
 * project: the file names it, so there is nothing to set up first.
 */
async function startFromBridge({ name, buffer }, userId) {
    let file;
    try { file = readBridgeFile(buffer); } catch (error) { throw new StepError(`${name}: ${error.message}`); }
    const [known] = await q("SELECT project_id AS id FROM raw_files WHERE kind = 'bridge' AND details->'project'->>'uid' = :uid LIMIT 1", { uid: file.project.uid });
    if (known) return { projectId: known.id, created: false, ...await addFile(known.id, { name, buffer }, userId) };
    const title = String(file.project.name ?? '').trim();
    if (!title) throw new StepError(`${name} does not name its project. Start a cruise by name, then add the file to it.`);
    const [same] = await q('SELECT project_id AS id FROM projects WHERE lower(name) = lower(:title)', { title });
    if (same) throw new StepError(`There is already a cruise called "${title}". Open it and add the file there, or ask for the project to be named differently in Bridge.`);
    const [made] = await q('INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:title, NOW(), NOW()) RETURNING project_id AS id', { title });
    try { return { projectId: made.id, created: true, ...await addFile(made.id, { name, buffer }, userId) }; }
    catch (error) { await run('DELETE FROM projects WHERE project_id = :id', { id: made.id }); throw error; }
}

/** How a dive was recorded, from its Bridge project file: null for any other dive. */
async function diveSetup(did) {
    const [b] = await q('SELECT b.rov, b.cameras, b.videos, b.logs, d.project_id AS "projectId" FROM bridge_dives b JOIN dives d ON d.id = b.dive_id WHERE b.dive_id = :did', { did });
    if (!b) return null;
    const kept = new Set((await q('SELECT sha256 FROM raw_files WHERE project_id = :p', { p: b.projectId })).map((f) => f.sha256));
    return { rov: b.rov, cameras: b.cameras, videos: b.videos.map(({ checks, ...v }) => ({ ...v, checks: checks.length })), logs: b.logs.map((l) => ({ ...l, kept: kept.has(l.sha256) })),
        crew: await q('SELECT name, role FROM dive_crew WHERE dive_id = :did ORDER BY role, name', { did }) };
}

/** What each of a cruise's sensors says it is. */
const sensorsOfProject = (projectId) => q('SELECT * FROM project_sensors WHERE project_id = :projectId ORDER BY key, effective_from NULLS FIRST', { projectId });

/** A cruise's sensors that MARP has no column for, as the query designer names them. */
async function otherSensors(projectId) {
    const seen = new Map();
    for (const s of await sensorsOfProject(projectId)) if (!s.marp_reading) seen.set(sensorsLib.PREFIX + s.key, `${s.name || s.key}${s.unit ? ` (${s.unit})` : ''}`);
    return [...seen];
}

/**
 * Each sensor's readings on a dive, for its checks: how many MARP holds and their range, in the
 * sensor's own unit, from the readings as recorded.
 */
async function sensorValues(did, sensors) {
    const [d] = await q('SELECT project_id AS p, start_utc AS a, end_utc AS b FROM dives WHERE id = :did', { did });
    const from = `FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id WHERE f.project_id = :p AND f.kind = 'bridge' AND r.stamped_at BETWEEN :a AND :b`;
    const byName = new Map((await q(`SELECT o.key, COUNT(*)::int AS n, MIN(CASE WHEN jsonb_typeof(o.value) = 'number' THEN o.value::float8 END) AS min,
                                            MAX(CASE WHEN jsonb_typeof(o.value) = 'number' THEN o.value::float8 END) AS max
                                       FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id, jsonb_each(r.other) o
                                      WHERE f.project_id = :p AND f.kind = 'bridge' AND r.stamped_at BETWEEN :a AND :b GROUP BY 1`, d)).map((v) => [v.key, v]));
    // The ones with a column of their own. Positions are in `other` as degrees, under MARP's name.
    const columns = [...sensors.values()].filter((s) => s.marp_reading && READINGS[s.marp_reading] && !byName.has(s.marp_reading)).map((s) => s.marp_reading);
    if (sensors.size && [...sensors.values()].some((s) => s.marp_reading === 'pressure')) columns.push('pressure');
    const [row] = columns.length ? await q(`SELECT ${columns.map((c) => `COUNT(r.${c})::int AS n_${c}, MIN(r.${c}) AS lo_${c}, MAX(r.${c}) AS hi_${c}`).join(', ')} ${from}`, d) : [{}];
    const out = new Map();
    for (const [key, s] of sensors) {
        const c = s.marp_reading;
        if (!c || byName.has(c)) { const v = byName.get(c || key); if (v) out.set(key, { n: v.n, min: v.min, max: v.max }); continue; }
        if (!row?.[`n_${c}`]) continue;
        const scale = sensorsLib.COLUMN_UNITS[c][s.unit ?? ''](1);
        out.set(key, { n: row[`n_${c}`], min: row[`lo_${c}`] / scale, max: row[`hi_${c}`] / scale });
    }
    return out;
}

/** What the crew and Bridge logged on a dive, in order, cancelled entries included. */
const eventsOfDive = (did) => diveLog.logOfDive(did);

/** When a dive's cameras lost their video, in seconds. A gap is half open: it ends at the first frame back. */
async function gapsOfDive(did) {
    return (await q('SELECT camera, main_camera AS main, start_utc, end_utc, confirmed FROM video_gaps WHERE dive_id = :did ORDER BY start_utc', { did }))
        .map((g) => ({ camera: g.camera, main: g.main, confirmed: g.confirmed, start: secondOf(g.start_utc), end: g.end_utc ? Math.ceil((g.end_utc.getTime() - 946684800000) / 1000) - 1 : null }));
}

/** A CTD file's readings on the dives it covers. A dive entered or processed later gets them when it is processed. */
async function ctdForFile(fileId) {
    const dives = await q(`SELECT d.id FROM dives d JOIN raw_files f ON f.project_id = d.project_id
                            WHERE f.id = :fileId AND EXISTS (SELECT 1 FROM raw_readings r WHERE r.raw_file_id = f.id AND r.stamped_at BETWEEN d.start_utc AND d.end_utc)`, { fileId });
    return fillCtd(dives.map((d) => d.id));
}

async function fileText(fileId) {
    const [f] = await q('SELECT id, project_id, kind, file_name, storage_key FROM raw_files WHERE id = :fileId', { fileId });
    if (!f) throw new StepError('There is no such file.', 404);
    const buf = await storage.read(f.storage_key);
    if (!buf) throw new StepError(`${f.file_name} is not on this server. Upload it again to read it.`);
    return { file: f, text: buf.toString('latin1') };
}

/** The first data lines of a file, with fields numbered, for the mapping screen. */
async function sample(fileId) {
    const { file, text } = await fileText(fileId);
    const lines = fileLinesOf(text).filter((l) => l.trim());
    if (file.kind === 'hypack') {
        const pos = lines.filter((l) => /^POS \d+ /.test(l)).slice(0, 4);
        const msg = lines.filter((l) => /^MSG \d+ \S+ \$PDOEC/.test(l)).slice(0, 2);
        return { kind: file.kind, lines: [...pos, ...msg], devices: lines.filter((l) => l.startsWith('DEV ')),
            osdFields: msg[0] ? numberedFields(msg[0].replace(/^MSG \d+ \S+ /, ''), 'comma') : [] };
    }
    const separator = separatorOf(file.kind, text);
    const data = file.kind === 'osd' ? lines.filter((l) => l.startsWith('$PDOEC')) : lines;
    return { kind: file.kind, separator, lines: data.slice(0, 5), fields: data[0] ? numberedFields(data[0], separator) : [] };
}

/**
 * A stretch of a file as it is on disk, for looking through it: each line with its fields
 * numbered, and what MARP read from it, if it has been read. `find` starts at the first line
 * from `from` containing that text.
 */
async function fileLines(fileId, { from = 1, count = 200, find = '' } = {}) {
    const { file, text } = await fileText(fileId);
    if (['bridge', 'bridge_log'].includes(file.kind)) throw new StepError(`${file.file_name} is kept as it is, and not shown line by line. What MARP read from a Bridge project is on the Tables and Process steps.`);
    // A power log has no line breaks: its records are its lines, numbered as its readings are.
    const all = file.kind === 'power' ? powerRecords(text).map((m) => m[0].trim()) : fileLinesOf(text);
    if (all.length && all[all.length - 1] === '') all.pop();
    let start = Math.max(1, Math.floor(Number(from) || 1));
    const n = Math.min(1000, Math.max(1, Math.floor(Number(count) || 200)));
    const needle = String(find || '').trim();
    let found = null;
    if (needle) {
        const i = all.findIndex((l, k) => k + 1 >= start && l.includes(needle));
        found = i >= 0 ? i + 1 : null;
        if (found) start = found;
    }
    const slice = all.slice(start - 1, start - 1 + n);
    const separator = file.kind === 'hypack' ? null : separatorOf(file.kind, text);
    const read = await q(`SELECT * FROM raw_readings WHERE raw_file_id = :fileId AND line_number BETWEEN :a AND :b ORDER BY line_number`,
        { fileId, a: start, b: start + slice.length - 1 });
    const byLine = new Map(read.map((r) => [r.line_number, r]));
    const keep = (r) => (r ? Object.fromEntries(Object.entries(r).filter(([k, v]) => v !== null && !['raw_file_id', 'line_number'].includes(k))) : null);
    return {
        id: file.id, name: file.file_name, kind: file.kind, total: all.length, from: start, found, find: needle || null,
        lines: slice.map((t, k) => {
            const body = file.kind === 'hypack' ? t.replace(/^MSG \d+ \S+ /, '') : t;
            const sep = file.kind === 'hypack' ? (/^\$/.test(body) ? 'comma' : 'spaces') : separator;
            const fields = file.kind === 'power' ? t.split(/\s*:\s(?=\s*-?\d)|\s+(?=\d{1,2}:)/).map((x) => x.trim())
                : file.kind === 'errors' ? (/^(\S+)\s+(.*)$/.exec(t.trim()) || [null, t.trim()]).slice(1).filter((x) => x !== undefined)
                    : t.trim() ? numberedFields(body, sep).map((fv) => fv.value) : [];
            return { n: start + k, text: t, fields, reading: keep(byLine.get(start + k)) };
        }),
    };
}

/** The starting mapping for a kind of file: a header config file's, or 5.8's own. */
function defaultLayout(kind, headerText = null) {
    if (kind === 'hypack') return { layout: { rovDevice: 1, osd: layoutFromHeaderConfig(headerText || DEFAULT_HEADER_CONFIG.osd, 'osd').layout }, notes: [] };
    return layoutFromHeaderConfig(headerText || DEFAULT_HEADER_CONFIG[kind], kind);
}

async function saveLayout({ vehicleId, kind, name, fields }, userId) {
    const problems = kind === 'hypack' ? [] : layoutProblems(fields, kind === 'sm' ? 'position' : 'sensors');
    if (problems.length) return { id: null, problems };
    const [row] = await q(`INSERT INTO column_layouts (vehicle_id, kind, name, fields, created_by_user_id) VALUES (:vehicleId, :kind, :name, :fields, :userId) RETURNING id`,
        { vehicleId, kind, name, fields: JSON.stringify(fields), userId });
    return { id: row.id, problems: [] };
}

const layouts = (vehicleId) => q(`SELECT id, kind, name, fields, created_at AS "createdAt" FROM column_layouts WHERE vehicle_id = :vehicleId ORDER BY created_at DESC`, { vehicleId });

/** Read files with a layout; each file's result, in plain words. */
async function readFiles(fileIds, layoutId) {
    const out = [];
    for (const id of fileIds) {
        try {
            const { file, text } = await fileText(id);
            out.push({ id, name: file.file_name, ...(await readFile(id, text, layoutId)) });
        } catch (error) {
            if (!(error instanceof StepError)) throw error;
            out.push({ id, stored: 0, problems: [error.message], skipped: 0 });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------------- the UTM zone the files state

// A file never changes once uploaded, so what its header says is worked out once per server.
const zoneCache = new Map();

/**
 * The UTM zone the cruise's own files state: each Hypack raw file's header names its projection.
 * The setup step shows it beside the cruise's zone, and says so when they differ.
 */
async function zoneHints(projectId) {
    await project(projectId);
    const files = await q("SELECT id, file_name AS name FROM raw_files WHERE project_id = :projectId AND kind = 'hypack' AND storage_key IS NOT NULL ORDER BY file_name", { projectId });
    const out = [];
    for (const f of files) {
        if (!zoneCache.has(f.id)) {
            let hint = null;
            try { hint = zoneFromHypackHeader((await fileText(f.id)).text); } catch (error) { if (!(error instanceof StepError)) throw error; }
            zoneCache.set(f.id, hint);
        }
        const hint = zoneCache.get(f.id);
        if (hint) out.push({ file: f.name, ...hint });
    }
    const zones = [...new Set(out.map((h) => h.zone))];
    return { files: out, zone: zones.length === 1 ? zones[0] : null, zones };
}

// ---------------------------------------------------------------------------------- the Read step: shapes and a dry run

/** A file's data lines: an OSD file's are its `$PDOEC` sentences, an SM file's every non-blank line. */
const dataLines = (kind, text) => fileLinesOf(text).filter((l) => l.trim() && (kind !== 'osd' || l.startsWith('$PDOEC')));
// A file never changes once uploaded, so its shape is worked out once per server.
const shapeCache = new Map();

/**
 * How many fields most of a file's data lines have (its first 500 are enough to say), what separates
 * them, and which field an SM file's date is.
 */
async function shapeOf(file) {
    if (shapeCache.has(file.id)) return shapeCache.get(file.id);
    let count = null; let separator = null; let dateField = null; let startHeader = null;
    try {
        const { text } = await fileText(file.id);
        const tally = new Map();
        separator = separatorOf(file.kind, text);
        dateField = file.kind === 'sm' ? smShape(text)?.dateField ?? null : null;
        for (const l of dataLines(file.kind, text).slice(0, 500)) { const n = fieldsOf(l, separator).length; tally.set(n, (tally.get(n) || 0) + 1); }
        // A file with no data lines at all is empty: 0, so it is grouped and named as that.
        count = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
        startHeader = file.kind === 'sm' ? smHeaderFor(text, count) : null;
    } catch (error) { if (!(error instanceof StepError)) throw error; }
    const shape = { fieldCount: count, separator, dateField, startHeader };
    shapeCache.set(file.id, shape);
    return shape;
}

/**
 * A cruise's files grouped by the shape of their lines: one group per kind, number of fields and
 * way of writing an SM line, each read with its own mapping. Hypack raw files are one group. A file no longer on the server
 * has no shape to find and is grouped as "not on this server".
 */
async function shapesOf(projectId) {
    await project(projectId);
    const files = await q(`SELECT f.id, f.kind, f.file_name AS name, f.read_at AS "readAt", f.column_layout_id AS "layoutId", l.name AS "layoutName", f.storage_key IS NOT NULL AS stored
                             FROM raw_files f LEFT JOIN column_layouts l ON l.id = f.column_layout_id WHERE f.project_id = :projectId ORDER BY f.file_name`, { projectId });
    const groups = new Map();
    for (const f of files) {
        const { fieldCount, separator, dateField, startHeader } = ['hypack', 'power', 'errors', 'ctd', 'bridge', 'bridge_log'].includes(f.kind) || !f.stored
            ? { fieldCount: null, separator: null, dateField: null, startHeader: null } : await shapeOf(f);
        const lineFirst = dateField === 2;
        const key = `${f.kind}|${fieldCount ?? (f.stored ? '' : 'gone')}${f.kind === 'sm' && separator === 'comma' ? '|comma' : ''}${lineFirst ? '|line first' : ''}`;
        // startHeader: the header a new mapping starts from, when more is known of these lines than 5.8's own says.
        if (!groups.has(key)) groups.set(key, { key, kind: f.kind, fieldCount, separator, dateField, startHeader, stored: f.stored, files: [] });
        groups.get(key).files.push({ id: f.id, name: f.name, readAt: f.readAt, layoutId: f.layoutId, layoutName: f.layoutName });
    }
    const order = { sm: 0, osd: 1, hypack: 2, ctd: 3, power: 4, errors: 5, bridge: 6, bridge_log: 7 };
    return [...groups.values()].map((g) => ({ ...g, read: g.files.filter((f) => f.readAt).length,
        layouts: [...new Set(g.files.map((f) => f.layoutName).filter(Boolean))] }))
        .sort((a, b) => order[a.kind] - order[b.kind] || b.files.length - a.files.length);
}

/**
 * Read files with a mapping that is not saved yet, storing nothing: what the Read step shows
 * before the button is pressed. Figures for every reading the mapping gives, the problems each
 * kind of line has, whether time goes forward, and the first lines as MARP would read them.
 */
async function previewRead({ fileIds, kind, fields }, projectId = null) {
    if (!['sm', 'osd'].includes(kind)) throw new StepError('A dry run is for SM or OSD files.');
    const ids = (fileIds || []).map(Number).filter(Number.isInteger);
    if (!ids.length) throw new StepError('Say which files.');
    const layoutKind = kind === 'sm' ? 'position' : 'sensors';
    const separator = fields?.separator ?? (kind === 'osd' ? 'comma' : separatorOf(kind, (await fileText(ids[0])).text));
    const mapping = { separator, ...(kind === 'osd' ? { lineStartsWith: '$PDOEC' } : {}), ...fields };
    const bad = layoutProblems(mapping, layoutKind);
    const out = { files: 0, lines: 0, read: 0, skipped: 0, problems: bad, backwards: 0, stepS: null, from: null, to: null, readings: [], utm: null, shipM: null, sample: [] };
    if (bad.length) return out;
    const names = Object.keys(mapping.fields).filter((n) => n !== 'date' && n !== 'time' && !TEXT_READINGS.includes(n));
    const stats = Object.fromEntries(names.map((n) => [n, { min: Infinity, max: -Infinity, missing: 0, zeros: 0 }]));
    const steps = []; const ship = []; let utmOk = 0; let utmOut = 0; const problems = [];
    for (const id of ids) {
        const { file, text } = await fileText(id);
        if (projectId && file.project_id !== projectId) throw new StepError('That file is not in this cruise.', 404);
        out.files += 1;
        const all = fileLinesOf(text);
        let prev = null;
        all.forEach((line, i) => {
            const r = readRawLine(line, mapping, layoutKind);
            if (r === null) { out.skipped += 1; return; }
            out.lines += 1;
            if (out.sample.length < 6 && out.files === 1) out.sample.push({ file: file.file_name, line: i + 1, fields: fieldsOf(line, mapping.separator), ...(r.problem ? { problem: r.problem } : { reading: r.reading }) });
            if (r.problem) { if (problems.length < 5000) problems.push({ line: `${file.file_name}:${i + 1}`, problem: r.problem }); return; }
            out.read += 1;
            const x = r.reading;
            const t = x.stamped_at.getTime();
            if (prev !== null) { if (t < prev) out.backwards += 1; else if (t > prev && steps.length < 200000) steps.push(t - prev); }
            prev = t;
            if (out.from === null || t < out.from) out.from = t;
            if (out.to === null || t > out.to) out.to = t;
            for (const n of names) {
                const v = x[n]; const s = stats[n];
                if (v === null || v === undefined) { s.missing += 1; continue; }
                if (v === 0) s.zeros += 1;
                if (v < s.min) s.min = v; if (v > s.max) s.max = v;
            }
            if (kind === 'sm' && x.x && x.y) {
                // Inside what a UTM easting and northing can be at all; anything else is not a position.
                if (x.x >= 100000 && x.x <= 900000 && x.y >= 0 && x.y <= 9400000) utmOk += 1; else utmOut += 1;
                if (x.ship_x && x.ship_y && ship.length < 200000) ship.push(Math.hypot(x.x - x.ship_x, x.y - x.ship_y));
            }
        });
    }
    const median = (a) => { if (!a.length) return null; const s = [...a].sort((p, r) => p - r); return s[Math.floor(s.length / 2)]; };
    out.problems = summariseProblems(problems);
    out.stepS = steps.length ? median(steps) / 1000 : null;
    out.from = out.from === null ? null : new Date(out.from).toISOString();
    out.to = out.to === null ? null : new Date(out.to).toISOString();
    out.readings = names.map((n) => ({ name: n, label: READINGS[n] || n, ...stats[n], min: Number.isFinite(stats[n].min) ? stats[n].min : null, max: Number.isFinite(stats[n].max) ? stats[n].max : null }));
    if (kind === 'sm') { out.utm = { ok: utmOk, outside: utmOut }; out.shipM = median(ship); }
    return out;
}

// ---------------------------------------------------------------------------------- fix steps (R8)

/**
 * A cruise's fix steps, in order. In force only, unless `all`: then every version and withdrawn
 * step too, for the record.
 */
async function stepsOf(projectId, { all = false } = {}) {
    const rows = await q(`SELECT s.id, s.position, s.kind, s.name, s.scope, s.definition, s.reason, s.replaces_step_id AS "replacesStepId",
                                 s.created_at AS "createdAt", cu.name AS "createdBy", s.superseded_at AS "supersededAt",
                                 s.withdrawn_at AS "withdrawnAt", wu.name AS "withdrawnBy", s.withdrawn_reason AS "withdrawnReason"
                            FROM positional_fix_steps s
                            LEFT JOIN users cu ON cu.user_id = s.created_by_user_id LEFT JOIN users wu ON wu.user_id = s.withdrawn_by_user_id
                           WHERE s.project_id = :projectId ${all ? '' : 'AND s.superseded_at IS NULL AND s.withdrawn_at IS NULL'}
                           ORDER BY s.position, s.created_at, s.id`, { projectId });
    const fileNames = new Map((await q('SELECT id, file_name FROM raw_files WHERE project_id = :projectId', { projectId })).map((f) => [f.id, f.file_name]));
    const diveNames = new Map((await q('SELECT id, dive_number FROM dives WHERE project_id = :projectId', { projectId })).map((d) => [d.id, `dive ${d.dive_number}`]));
    const names = { file: (id) => fileNames.get(id), dive: (id) => diveNames.get(id) };
    return rows.map((r) => ({ ...r, words: `${fixes.KINDS[r.kind]?.words(r.definition) ?? r.kind}, ${fixes.scopeWords(r.scope, names)}` }));
}

/** A step's scope checked against the project: its dives and file must be the project's. */
async function checkScope(projectId, scope) {
    const out = {};
    if (scope?.fileId) {
        const [f] = await q('SELECT id FROM raw_files WHERE id = :id AND project_id = :projectId', { id: scope.fileId, projectId });
        if (!f) throw new StepError('That file is not in this cruise.');
        out.fileId = f.id;
    } else if (Array.isArray(scope?.diveIds) && scope.diveIds.length) {
        const found = await q('SELECT id FROM dives WHERE id IN (:ids) AND project_id = :projectId', { ids: scope.diveIds, projectId });
        if (found.length !== new Set(scope.diveIds).size) throw new StepError('Some of those dives are not in this cruise.');
        out.diveIds = [...new Set(scope.diveIds)].sort((a, b) => a - b);
    }
    // A stretch: kept as given (it was being dropped here, so a fix for a stretch covered its whole dive or file).
    for (const k of ['from', 'to']) {
        if (!scope?.[k]) continue;
        const t = Date.parse(scope[k]);
        if (Number.isNaN(t)) throw new StepError(`"${scope[k]}" is not a time.`);
        out[k] = new Date(t).toISOString();
    }
    if (out.from && out.to && out.from > out.to) throw new StepError('The stretch ends before it starts.');
    return out;
}

/** Add a step at the end of the cruise's list. */
async function addStep(projectId, { kind, scope = {}, definition = {}, reason, name = null }, userId) {
    await project(projectId);
    const bad = fixes.stepProblem(kind, definition);
    if (bad) throw new StepError(bad);
    if (!String(reason ?? '').trim()) throw new StepError('Say why: the reason is part of the record.');
    const sc = await checkScope(projectId, scope);
    const [{ next }] = await q('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM positional_fix_steps WHERE project_id = :projectId', { projectId });
    const [row] = await q(`INSERT INTO positional_fix_steps (project_id, position, kind, name, scope, definition, reason, created_by_user_id)
                           VALUES (:projectId, :next, :kind, :name, :scope, :definition, :reason, :userId) RETURNING id`,
    { projectId, next, kind, name: String(name ?? '').trim() || null, scope: JSON.stringify(sc), definition: JSON.stringify(definition), reason: String(reason).trim(), userId });
    return { id: row.id };
}

/** Edit a step: a new version in its place; the old one is kept, superseded. */
async function editStep(projectId, stepId, { scope, definition, reason, name }, userId) {
    const [old] = await q(`SELECT * FROM positional_fix_steps WHERE id = :stepId AND project_id = :projectId
                            AND superseded_at IS NULL AND withdrawn_at IS NULL`, { stepId, projectId });
    if (!old) throw new StepError('There is no such fix step in force.', 404);
    const def = definition ?? old.definition;
    const bad = fixes.stepProblem(old.kind, def);
    if (bad) throw new StepError(bad);
    if (!String(reason ?? '').trim()) throw new StepError('Say why it changed: the reason is part of the record.');
    const sc = scope === undefined ? old.scope : await checkScope(projectId, scope);
    return sequelize.transaction(async (t) => {
        await run('UPDATE positional_fix_steps SET superseded_at = NOW() WHERE id = :stepId', { stepId }, t);
        const [row] = await q(`INSERT INTO positional_fix_steps (project_id, position, kind, name, scope, definition, reason, replaces_step_id, created_by_user_id)
                               VALUES (:projectId, :position, :kind, :name, :scope, :definition, :reason, :stepId, :userId) RETURNING id`,
        { projectId, position: old.position, kind: old.kind, name: name === undefined ? old.name : (String(name ?? '').trim() || null), scope: JSON.stringify(sc), definition: JSON.stringify(def), reason: String(reason).trim(), stepId, userId }, t);
        return { id: row.id, replaces: stepId };
    });
}

/** Move a fix step one place earlier or later among those in force: fixes run in this order. */
async function moveStep(projectId, stepId, direction) {
    const list = await stepsOf(projectId);
    const i = list.findIndex((x) => x.id === stepId);
    if (i < 0) throw new StepError('There is no such fix step in force.', 404);
    const j = direction === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= list.length) return { moved: false };
    // Positions are swapped; equal positions are spread first so the swap means something.
    await sequelize.transaction(async (t) => {
        for (let k = 0; k < list.length; k++) await run('UPDATE positional_fix_steps SET position = :p WHERE id = :id', { p: k + 1, id: list[k].id }, t);
        await run('UPDATE positional_fix_steps SET position = :p WHERE id = :id', { p: j + 1, id: list[i].id }, t);
        await run('UPDATE positional_fix_steps SET position = :p WHERE id = :id', { p: i + 1, id: list[j].id }, t);
    });
    return { moved: true };
}

/** Withdraw a step; it stays in the record. */
async function withdrawStep(projectId, stepId, reason, userId) {
    if (!String(reason ?? '').trim()) throw new StepError('Say why the step is withdrawn.');
    const [row] = await q(`UPDATE positional_fix_steps SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE id = :stepId AND project_id = :projectId AND withdrawn_at IS NULL AND superseded_at IS NULL RETURNING id`,
    { stepId, projectId, userId, reason: String(reason).trim() });
    if (!row) throw new StepError('There is no such fix step in force.', 404);
    return { withdrawn: stepId };
}

/** A clock shift for a file or a dive, as the Corrections step records it: a time_offset fix step. */
async function addCorrection(projectId, { fileId = null, diveId: did = null, timeOffsetSeconds, reason }, userId) {
    if (!fileId && !did) throw new StepError('Say which file or dive the correction is for.');
    return addStep(projectId, { kind: 'time_offset', scope: fileId ? { fileId } : { diveIds: [did] }, definition: { seconds: timeOffsetSeconds }, reason }, userId);
}

async function withdrawCorrection(projectId, id, reason, userId) {
    if (!String(reason ?? '').trim()) throw new StepError('Say why the correction is withdrawn.');
    return withdrawStep(projectId, id, reason, userId);
}

/**
 * What one step changes on a dive, worked out again from the stored readings and the steps in
 * force (decided 2026-12-22: recomputed when asked, not stored).
 */
async function stepChanges(did, stepId, { limit = 500 } = {}) {
    const g = await gather(did, (await lastSource(did)) ?? 'sm_osd', { keepAll: true });
    if (!g.steps.some((s) => s.id === stepId)) throw new StepError('That fix step is not in force on this dive\'s cruise.', 404);
    const all = fixes.changesOf(g.readings, g.steps, did, stepId);
    return { stepId, total: all.length, shown: Math.min(all.length, limit), changes: all.slice(0, limit) };
}

/** The source of the dive's latest successful run, if any. */
async function lastSource(did) {
    const [r] = await q(`SELECT source FROM positional_runs WHERE dive_id = :did AND status = 'succeeded' ORDER BY started_at DESC, id DESC LIMIT 1`, { did });
    return r?.source ?? null;
}

// ---------------------------------------------------------------------------------- processing

/**
 * Everything processing a dive needs: the dive, its ROV version, the fix steps in force, its
 * readings near its window with those steps applied, and its cleaning.
 */
async function gather(did, source = 'sm_osd', { keepAll = false } = {}) {
    const [d] = await q(`SELECT d.id, d.project_id AS "projectId", d.dive_number AS dive, d.start_utc AS start, d.end_utc AS "end",
                                s.vehicle_id AS "vehicleId", s.utm_zone AS "utmZone"
                           FROM dives d LEFT JOIN positional_setups s ON s.project_id = d.project_id WHERE d.id = :did`, { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    if (!d.vehicleId) throw new StepError('Set the project up first: choose the ROV and the UTM zone.');
    if (!d.start || !d.end) throw new StepError(`Dive ${d.dive} has no start or end time in the dive table.`);
    if (await hasImportedPositions(did)) throw new StepError(`Dive ${d.dive} already has positions from an import; MARP does not process it again.`);
    if (!SOURCE_FILES[source]) throw new StepError('The source is SM and OSD, Hypack raw, or Bridge.');

    const [version] = await q(`SELECT id, width_midscreen, width_bottomscreen FROM vehicle_versions
                                WHERE vehicle_id = :v AND (effective_from IS NULL OR effective_from <= :day)
                                ORDER BY effective_from DESC NULLS LAST LIMIT 1`, { v: d.vehicleId, day: d.start });
    const steps = await stepsOf(d.projectId);
    // Readings near the window, wide enough for any clock shift in force; processing crops exactly.
    const shifts = steps.filter((st) => st.kind === 'time_offset').map((st) => Math.abs(st.definition.seconds));
    const margin = Math.max(3600, shifts.reduce((a, b) => a + b, 0)) * 1000;
    const stored = await q(
        `SELECT r.*, f.kind AS file_kind FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id
          WHERE f.project_id = :p AND r.reading_kind <> 'ctd' AND r.stamped_at BETWEEN :from AND :to`,
        { p: d.projectId, from: new Date(d.start.getTime() - margin), to: new Date(d.end.getTime() + margin) });
    // The fix steps in force, in order, on copies of the stored readings (R8).
    const { readings: shifted, report: fixReport } = fixes.applySteps(stored.map(sensorsLib.flatten), steps, did);
    const described = source === 'bridge' ? sensorsLib.inForce(await sensorsOfProject(d.projectId), d.start) : new Map();
    const positions = shifted.filter((r) => r.reading_kind === 'position' && r.file_kind === SOURCE_FILES[source].kind);
    const sensors = sensorsFor(source, shifted);
    const powers = shifted.filter((r) => r.reading_kind === 'power');
    const errors = shifted.filter((r) => r.reading_kind === 'error');
    if (!positions.length) throw new StepError(`There are no ${SOURCE_FILES[source].name} positions inside dive ${d.dive}'s times. Check the files are read and any clock correction.`);

    const cleaning = await q(`SELECT c.id, c.kind, s.start_utc, s.end_utc, s.via FROM cleaning_decisions c JOIN cleaning_stretches s ON s.decision_id = c.id
                               WHERE c.dive_id = :did AND c.withdrawn_at IS NULL`, { did });
    const window = { start: secondOf(d.start), end: secondOf(d.end) };
    const settings = { ...DEFAULTS, utmZone: d.utmZone, ...(await settingsFor(d.projectId, did)) };
    return { d, source, version, positions, sensors, described, powers, errors, settings, window, steps, fixReport, readings: keepAll ? stored : undefined,
        cleaningIds: [...new Set(cleaning.map((c) => c.id))],
        removals: cleaning.filter((c) => c.kind === 'remove').map((c) => ({ start: secondOf(c.start_utc), end: secondOf(c.end_utc), via: c.via || null })),
        compass: cleaning.filter((c) => c.kind === 'compass_to_track').map((c) => ({ start: secondOf(c.start_utc), end: secondOf(c.end_utc) })),
        moves: cleaning.filter((c) => c.kind === 'move_point').map((c) => ({ second: secondOf(c.start_utc), to: c.via?.[0] || null })) };
}

/** Each source: the kind of file its positions are in, and what that is called. */
const SOURCE_FILES = { sm_osd: { kind: 'sm', name: 'SM' }, hypack: { kind: 'hypack', name: 'Hypack raw' }, bridge: { kind: 'bridge', name: 'Bridge' } };

/**
 * The sensor readings a dive is processed with. From Bridge: its own file's. From Hypack: Hypack's and the OSD files'. From SM:
 * the OSD files', and Hypack's only for seconds no OSD file has -- a day whose OSD file was not
 * recorded, as Hypack logs the same sentences (CAMPA 2024, 2026-12-23).
 */
function sensorsFor(source, readings) {
    const sensors = readings.filter((r) => r.reading_kind === 'sensors');
    if (source === 'bridge') return sensors.filter((r) => r.file_kind === 'bridge');
    if (source === 'hypack') return sensors.filter((r) => ['hypack', 'osd'].includes(r.file_kind));
    const osd = sensors.filter((r) => r.file_kind === 'osd');
    const covered = new Set(osd.map((r) => Math.floor(r.stamped_at.getTime() / 1000)));
    const gaps = sensors.filter((r) => r.file_kind === 'hypack' && !covered.has(Math.floor(r.stamped_at.getTime() / 1000)));
    return gaps.length ? [...osd, ...gaps].sort((a, b) => a.stamped_at - b.stamped_at) : osd;
}

/** The dive's track from what `gather` found, with the given seconds removed and refilled. */
function trackOf(g, removals, report = null, compass = g.compass || []) {
    let track = runDive({ positions: g.positions, sensors: g.sensors, window: g.window, settings: g.settings, report });
    // Moved points first, so a removal beside one is redrawn to meet it.
    if (g.moves?.length) track = movePoints(track, g.moves);
    if (removals.length) track = applyCleaning(track, removals);
    // After the removals, so the direction is the cleaned track's.
    if (compass.length) track = compassToTrack(track, compass);
    return withLatLon(track, g.d.utmZone);
}

/**
 * Process one dive: its readings, with the fix steps in force, through 5.8's steps; its cleaning
 * decisions applied; latitude and longitude added. The dive's positions are replaced by the result
 * and the run is recorded with everything it used.
 *
 * @param {number} did - The dive.
 * @param {{source?: 'sm_osd'|'hypack'|'bridge', reason?: string}} options - With no source: Bridge when
 *   the dive came from a Bridge project file, otherwise SM and OSD.
 */
/**
 * The step each dive being processed is on, for the page to show while it waits. Kept in memory:
 * it only says what is happening now, and a restart has nothing running.
 */
const runSteps = new Map();
const nextTick = () => new Promise((ok) => setImmediate(ok));
async function stepOf(did, text) { runSteps.set(did, { step: text, at: new Date() }); await nextTick(); }
function runProgress(did) { return runSteps.get(did) || null; }

async function processDive(did, { source = null, reason = null } = {}, userId = null) {
    if (!source) {
        const [b] = await q("SELECT 1 AS yes FROM bridge_records WHERE kind = 'dive' AND record_id = :did", { did });
        source = b ? 'bridge' : 'sm_osd';
    }
    try { return await processDiveSteps(did, { source, reason }, userId); } finally { runSteps.delete(did); }
}

async function processDiveSteps(did, { source = 'sm_osd', reason = null } = {}, userId = null) {
    await stepOf(did, 'Reading the files and applying the fixes');
    const g = await gather(did, source);
    const { d } = g;
    const result = await sequelize.transaction(async (t) => {
        // A fix step catching a different number of readings than last time is said (R8).
        const [prev] = await q(`SELECT fixes_applied FROM positional_runs WHERE dive_id = :did AND status = 'succeeded'
                                 ORDER BY started_at DESC, id DESC LIMIT 1`, { did }, t);
        // Fixes are numbered by their order among those in force, as the dashboard shows them.
        const nameOf = (id) => { const i = g.steps.findIndex((x) => x.id === id); return i >= 0 ? `Fix ${i + 1} (${g.steps[i].words})` : `Fix step ${id}`; };
        const warnings = fixes.countWarnings(g.fixReport, prev?.fixes_applied, nameOf);
        const [runRow] = await q(`INSERT INTO positional_runs (dive_id, source, vehicle_version_id, settings, code_version, corrections_applied, fixes_applied, cleaning_applied, reason, started_by_user_id)
                                  VALUES (:did, :source, :version, :settings, :code, '[]', :fixes, :clean, :reason, :userId) RETURNING id`,
        { did, source, version: g.version?.id ?? null, settings: JSON.stringify(g.settings), code: CODE_VERSION,
            fixes: JSON.stringify(g.fixReport), clean: JSON.stringify(g.cleaningIds), reason, userId }, t);
        const report = {};
        await stepOf(did, `Processing the track (${g.positions.length.toLocaleString()} tracking fixes, ${g.sensors.length.toLocaleString()} sensor readings)`);
        const track = trackOf(g, g.removals, report);
        await stepOf(did, 'Lines, stops and distance');
        report.fixes = { applied: g.fixReport.map((f) => ({ stepId: f.stepId, caught: f.caught, name: nameOf(f.stepId) })), warnings };
        const more = await labelsAndDistance(did, track);
        Object.assign(report, { labels: more.labels, distance: more.distance });
        if (report.sensors) Object.assign(report.sensors, more.depth);
        // Places to look (R19), from this run's track; the video's are added when it has been read.
        await stepOf(did, 'Finding places to look');
        report.marks = await marksFromRun(did, track, g);
        // What each stage did is kept; it is judged when shown, so a changed limit needs no new run.
        await run('UPDATE positional_runs SET stages = :stages WHERE id = :id', { id: runRow.id, stages: JSON.stringify({ report, window: g.window }) }, t);
        await run('DELETE FROM position_samples WHERE dive_id = :did', { did }, t);
        const cols = [['dive_id', 'int'], ['recorded_at', 'timestamptz'], ['latitude', 'float8'], ['longitude', 'float8'], ['utm_zone', 'int2'],
            ['easting', 'float8'], ['northing', 'float8'], ['easting_raw', 'float8'], ['northing_raw', 'float8'], ['depth_m', 'float8'],
            ['heading', 'float8'], ['pitch', 'float8'], ['roll', 'float8'], ['camera_tilt', 'float8'], ['altitude_m', 'float8'],
            ['forward_range_m', 'float8'], ['temperature', 'float8'], ['conductivity', 'float8'], ['total_dissolved_solids', 'float8'],
            ['salinity', 'float8'], ['specific_gravity', 'float8'], ['dissolved_oxygen', 'float8'], ['o2_saturation', 'float8'],
            ['run_id', 'int'], ['origin', 'text'], ['power_v', 'float8'], ['other', 'jsonb']];
        // The power system's volts at each second: the reading in that second, or the one either side.
        // The sensors MARP has no column for, at each second.
        const others = sensorsLib.perSecond(g.sensors, g.window, g.described);
        const volts = new Map(g.powers.map((p) => [Math.floor((p.stamped_at.getTime() - 946684800000) / 1000), p.power_v]));
        const rows = [...track].map(([s, r]) => ({ ...r, dive_id: did, recorded_at: momentOf(s), utm_zone: d.utmZone, easting: r.x, northing: r.y,
            easting_raw: r.x_raw, northing_raw: r.y_raw, run_id: runRow.id, other: others.has(s) ? JSON.stringify(others.get(s)) : null, power_v: volts.get(s) ?? volts.get(s - 1) ?? volts.get(s + 1) ?? null }));
        for (let i = 0; i < rows.length; i += 5000) {
            await stepOf(did, `Saving the positions: ${Math.round((100 * i) / rows.length)}% of ${rows.length.toLocaleString()} seconds`);
            const part = rows.slice(i, i + 5000);
            await sequelize.query(`INSERT INTO position_samples (${cols.map(([c]) => c).join(', ')})
                                   SELECT * FROM unnest(${cols.map(([, ty], k) => `$${k + 1}::${ty}[]`).join(', ')})`,
            { bind: cols.map(([c]) => part.map((r) => r[c] ?? null)), transaction: t });
        }
        await stepOf(did, 'CTD readings');
        await fillCtd([did], { transaction: t });
        await run(`UPDATE positional_runs SET status = 'succeeded', finished_at = NOW() WHERE id = :id`, { id: runRow.id }, t);
        return { runId: runRow.id, seconds: rows.length, filled: rows.filter((r) => r.origin === 'filled').length, cleaned: rows.filter((r) => r.origin === 'cleaned').length, fixes: g.fixReport.map((f) => ({ ...f, words: g.steps.find((x) => x.id === f.stepId)?.words })), warnings };
    });
    // The dive's recordings are looked for on the video server on every processing, so later
    // uploads are picked up (R19). Its video is read only when someone asks (Isaac, 2026-12-23).
    // Not in tests: they stand in for the database, and finding asks the real video server.
    if (videoQueueOn()) {
        findRecordings(did, userId)
            .catch((error) => logger.error(`positional: finding dive ${did}'s recordings failed: ${error.message}`));
    }
    return result;
}

// ---------------------------------------------------------------------------------- cleaning

/** The dive's latest successful run, or a refusal saying to process it first. */
async function currentRun(did) {
    const [r] = await q(`SELECT r.*, d.dive_number AS dive FROM positional_runs r JOIN dives d ON d.id = r.dive_id
                          WHERE r.dive_id = :did AND r.status = 'succeeded' ORDER BY r.started_at DESC, r.id DESC LIMIT 1`, { did });
    if (!r) {
        const [d] = await q('SELECT dive_number AS dive FROM dives WHERE id = :did', { did });
        if (!d) throw new StepError('There is no such dive.', 404);
        throw new StepError(`Process dive ${d.dive} first: there is no track to clean yet.`);
    }
    return r;
}

async function linesOf(did) {
    return (await q(`SELECT label, start_utc, end_utc FROM transects WHERE dive_id = :did AND kind = 'survey' AND start_utc IS NOT NULL AND end_utc IS NOT NULL ORDER BY start_utc`, { did }))
        .map((l) => ({ label: l.label, start: secondOf(l.start_utc), end: secondOf(l.end_utc) }));
}

/** The dive's cleaning decisions, each with its stretches and whether it needs another look. */
async function decisionsOf(did, now) {
    const rows = await q(
        `SELECT c.id, c.kind, c.reason, c.created_at AS "createdAt", cu.name AS "createdBy",
                c.withdrawn_at AS "withdrawnAt", wu.name AS "withdrawnBy", c.withdrawn_reason AS "withdrawnReason",
                c.checked_at AS "checkedAt", ku.name AS "checkedBy", COALESCE(c.checked_on_run_id, c.made_on_run_id) AS "againstRun",
                (SELECT json_agg(json_build_object('start', s.start_utc, 'end', s.end_utc, 'bent', s.via IS NOT NULL) ORDER BY s.start_utc) FROM cleaning_stretches s WHERE s.decision_id = c.id) AS stretches
           FROM cleaning_decisions c
           LEFT JOIN users cu ON cu.user_id = c.created_by_user_id
           LEFT JOIN users wu ON wu.user_id = c.withdrawn_by_user_id
           LEFT JOIN users ku ON ku.user_id = c.checked_by_user_id
          WHERE c.dive_id = :did ORDER BY c.created_at DESC, c.id DESC`, { did });
    const runIds = [...new Set(rows.map((r) => r.againstRun).filter(Boolean))];
    const runs = runIds.length ? await q('SELECT * FROM positional_runs WHERE id IN (:runIds)', { runIds }) : [];
    const lines = await linesOf(did);
    return rows.map((r) => {
        const stretches = (r.stretches || []).map((s) => ({ start: secondOf(new Date(s.start)), end: secondOf(new Date(s.end)), bent: Boolean(s.bent) }));
        const touched = [...new Set(stretches.flatMap((s) => lines.filter((l) => s.start <= l.end && s.end >= l.start).map((l) => l.label)))];
        const changed = r.withdrawnAt ? [] : whatChanged(runs.find((x) => x.id === r.againstRun) || null, now);
        return { ...r, againstRun: undefined, stretches, lines: touched, seconds: stretches.reduce((t, s) => t + s.end - s.start + 1, 0), changed };
    });
}

/**
 * Everything the cleaning map and its seconds table show for a dive: the track, one row per
 * second, with the lines, stops and pulls and the cleaning decisions.
 */
async function cleaningView(did) {
    const now = await currentRun(did);
    const [d] = await q(`SELECT d.id, d.project_id AS "projectId", d.dive_number AS dive, p.name AS project
                           FROM dives d JOIN projects p ON p.project_id = d.project_id WHERE d.id = :did`, { did });
    const lines = await linesOf(did);
    const segments = (await q(`SELECT g.type, g.start_utc, g.end_utc, g.notes, x.label AS line FROM transect_segments g JOIN transects x ON x.id = g.transect_id
                                WHERE x.dive_id = :did AND g.start_utc IS NOT NULL ORDER BY g.start_utc`, { did }))
        .map((g) => ({ type: g.type, line: g.line, start: secondOf(g.start_utc), end: secondOf(g.end_utc ?? g.start_utc), notes: g.notes || null }));
    const samples = await q(`SELECT recorded_at, latitude AS lat, longitude AS lon, easting AS x, northing AS y, heading, depth_m AS depth, origin, power_v AS power
                               FROM position_samples WHERE dive_id = :did ORDER BY recorded_at`, { did });
    const errorAt = await errorsOfDive(did);
    let prev = null;
    const track = samples.map((p) => {
        const second = secondOf(p.recorded_at);
        const moved = prev && prev.x !== null && p.x !== null ? Math.round(Math.hypot(p.x - prev.x, p.y - prev.y) * 100) / 100 : null;
        prev = p;
        return { second, time: p.recorded_at, lat: p.lat, lon: p.lon, heading: p.heading, depth: p.depth, origin: p.origin, moved, line: lineOf(second, lines),
            power: p.power, error: errorAt.get(second) || null };
    });
    return { ...d, runId: now.id, source: now.source, lines, segments, track, events: await eventsOfDive(did), decisions: await decisionsOf(did, now), cleaned: (await cleanedMarks([did])).get(did) || null,
        places: await marksOfDive(did).catch(() => ({ list: [], counts: {} })), video: await videoReadOf(did).catch(() => null) };
}

/** The raw tracking fixes inside the dive's window, as measured: before jumps are removed or anything is smoothed. */
async function rawFixes(did) {
    const now = await currentRun(did);
    const g = await gather(did, now.source);
    const out = [];
    for (const r of g.positions) {
        const second = secondOf(r.stamped_at);
        if (second < g.window.start || second > g.window.end || r.x === null || r.y === null) continue;
        const p = utmToLatLon(r.x, r.y, g.d.utmZone);
        if (p) out.push({ second, lat: p.lat, lon: p.lon });
    }
    return out.sort((a, b) => a.second - b.second);
}

// The readings behind a dive's current run, kept for a few dives so clicking along a track is quick.
const gathered = new Map();
async function gatheredFor(did, now) {
    const key = `${did}:${now.id}`;
    if (!gathered.has(key)) {
        gathered.set(key, gather(did, now.source, { keepAll: true }).catch((e) => { gathered.delete(key); throw e; }));
        while (gathered.size > 4) gathered.delete(gathered.keys().next().value);
    }
    return gathered.get(key);
}

/** The ROV's errors logged during a dive (with an hour either side), by second: the message(s) at each. */
async function errorsOfDive(did) {
    const rows = await q(`SELECT r.stamped_at, r.message FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id JOIN dives d ON d.project_id = f.project_id
                           WHERE d.id = :did AND r.reading_kind = 'error'
                             AND r.stamped_at BETWEEN d.start_utc - INTERVAL '1 hour' AND d.end_utc + INTERVAL '1 hour' ORDER BY r.stamped_at`, { did });
    const out = new Map();
    for (const r of rows) { const s = secondOf(r.stamped_at); out.set(s, out.has(s) ? `${out.get(s)}; ${r.message}` : r.message); }
    return out;
}

const READING_COLUMNS = ['x', 'y', 'depth_m', 'heading', 'pitch', 'roll', 'camera_tilt', 'forward_range_m', 'altitude_m', 'temperature',
    'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation',
    'ship_x', 'ship_y', 'ship_heading', 'ship_satellites', 'ship_gps_mode', 'power_v', 'message', 'hypack_line', 'speed'];

/**
 * Everything MARP holds for one second of a dive: the processed row, the line and any stop, pull or
 * off it falls in, any cleaning covering it, and the raw readings either side that it was made
 * from -- each with its file and line number, as the fix steps left it, and what a fix changed.
 */
async function secondDetail(did, second) {
    const sec = Number(second);
    if (!Number.isInteger(sec)) throw new StepError('Say which second: seconds since 2000-01-01 UTC.');
    const now = await currentRun(did);
    const at = momentOf(sec);
    const [row] = await q(`SELECT * FROM position_samples WHERE dive_id = :did AND recorded_at = :at`, { did, at });
    const lines = await linesOf(did);
    const [segment] = await q(`SELECT g.type, g.start_utc AS start, g.end_utc AS "end", g.notes, x.label AS line
                                 FROM transect_segments g JOIN transects x ON x.id = g.transect_id
                                WHERE x.dive_id = :did AND g.start_utc <= :at AND COALESCE(g.end_utc, g.start_utc) >= :at LIMIT 1`, { did, at });
    const [cleaning] = await q(`SELECT c.id, c.kind, c.reason, c.created_at AS "createdAt", u.name AS "createdBy"
                                  FROM cleaning_decisions c JOIN cleaning_stretches s ON s.decision_id = c.id LEFT JOIN users u ON u.user_id = c.created_by_user_id
                                 WHERE c.dive_id = :did AND c.withdrawn_at IS NULL AND s.start_utc <= :at AND s.end_utc >= :at LIMIT 1`, { did, at });
    const g = await gatheredFor(did, now);
    const names = new Map((await q('SELECT id, file_name FROM raw_files WHERE project_id = :p', { p: g.d.projectId })).map((f) => [f.id, f.file_name]));
    const stored = new Map((g.readings || []).map((r) => [`${r.raw_file_id}:${r.line_number}`, sensorsLib.flatten(r)]));
    // The cruise's own sensors, by the names they gave themselves.
    const named = new Map([...g.described.values()].map((s) => [s.key, { name: s.name || s.key, unit: s.unit }]));
    const plain = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [named.has(k) ? `${named.get(k).name}${named.get(k).unit ? ` (${named.get(k).unit})` : ''}` : k, v]));
    // The readings each side of the second: the ones its value was interpolated from.
    const near = (list) => {
        const t = at.getTime();
        const sorted = list.filter((r) => Math.abs(r.stamped_at.getTime() - t) <= 2000).sort((a, b) => a.stamped_at - b.stamped_at);
        return sorted.map((r) => {
            const was = stored.get(`${r.raw_file_id}:${r.line_number}`);
            const fixed = was ? [...READING_COLUMNS, 'stamped_at', ...Object.keys(was).filter(sensorsLib.isSensorColumn)].filter((c) => String(was[c]) !== String(r[c])) : [];
            const values = { ...Object.fromEntries(READING_COLUMNS.filter((c) => r[c] !== null && r[c] !== undefined).map((c) => [c, r[c]])), ...plain(r.other) };
            return { file: names.get(r.raw_file_id) || `file ${r.raw_file_id}`, fileId: r.raw_file_id, line: r.line_number, kind: r.reading_kind,
                time: r.stamped_at, offsetS: Math.round((r.stamped_at.getTime() - t)) / 1000, values, fixed, ...(r.quality ? { quality: r.quality } : {}) };
        });
    };
    return {
        second: sec, time: at, runId: now.id, source: now.source,
        processed: row ? Object.fromEntries(Object.entries(row).filter(([k, v]) => !['dive_id', 'import_id', 'source_id', 'run_id', 'other'].includes(k) && v !== null).concat(Object.entries(plain(row.other)))) : null,
        line: lineOf(sec, lines), segment: segment || null, cleaning: cleaning || null,
        // The note written against the line in the dive log, if any.
        lineNote: lineOf(sec, lines) ? ((await q(`SELECT notes FROM transects WHERE dive_id = :did AND label = :l AND notes IS NOT NULL LIMIT 1`, { did, l: lineOf(sec, lines) }))[0]?.notes || null) : null,
        positions: near(g.positions), sensors: near(g.sensors), power: near(g.powers), errors: near(g.errors),
    };
}

/**
 * The ship's track during a dive, from the SM logs' own GPS columns (R10a), with the fix steps in
 * force (a clock shift moves the ship with the ROV). Empty when the files were read without them.
 */
async function shipTrack(did) {
    const now = await currentRun(did);
    const g = await gatheredFor(did, now);
    const out = [];
    for (const r of g.positions) {
        const second = secondOf(r.stamped_at);
        // A GPS without a fix writes zeros rather than nothing.
        if (second < g.window.start || second > g.window.end || !r.ship_x || !r.ship_y) continue;
        const p = utmToLatLon(r.ship_x, r.ship_y, g.d.utmZone);
        if (p) out.push({ second, lat: p.lat, lon: p.lon, heading: r.ship_heading ?? null, satellites: r.ship_satellites ?? null, gpsMode: r.ship_gps_mode ?? null });
    }
    return out.sort((a, b) => a.second - b.second);
}

/** A pick of seconds, with line ends kept, as stretches; refused when nothing is left to remove. */
async function pick(did, seconds) {
    if (!Array.isArray(seconds) || !seconds.length) throw new StepError('Select the seconds to remove first.');
    const lines = await linesOf(did);
    const kept = protectLineEnds(seconds.map(Number).filter(Number.isInteger), lines);
    const stretches = stretchesOf(kept.seconds);
    if (!stretches.length) throw new StepError("Only lines' first and last points are selected, and those are never removed.");
    return { lines, stretches, protected: kept.protected };
}

/**
 * What removing these seconds would do, without doing it: the dive is processed in memory with
 * its cleaning and this pick, so the preview is exactly what confirming will store.
 */
async function previewCleaning(did, seconds, bends = null) {
    const now = await currentRun(did);
    const { lines, stretches: picked, protected: kept } = await pick(did, seconds);
    const g = await gather(did, now.source);
    const stretches = withBends(picked, bends, g.d.utmZone);
    const after = trackOf(g, g.removals.concat(stretches));
    const samples = await q('SELECT recorded_at, easting AS x, northing AS y FROM position_samples WHERE dive_id = :did', { did });
    const before = new Map(samples.map((p) => [secondOf(p.recorded_at), p]));
    const summary = summarise(before, after, stretches, lines);
    const paths = stretches.map((st) => {
        const path = [];
        for (let s = st.start - 1; s <= st.end + 1; s += 1) {
            const p = after.get(s);
            if (p && p.latitude !== null && p.latitude !== undefined) path.push([p.latitude, p.longitude]);
        }
        return path;
    });
    return { stretches: summary, paths, protected: kept };
}

/**
 * Latitude and longitude to UTM in a given zone: utmToLatLon run backwards, a few steps of
 * correcting the guess by how far its answer is off. Millimetres within a handful of steps.
 */
function latLonToUtm(lat, lon, zone) {
    let x = 500000; let y = lat * 110946;
    const perLon = 111320 * Math.cos((lat * Math.PI) / 180);
    for (let i = 0; i < 40; i += 1) {
        const p = utmToLatLon(x, y, zone);
        const dx = (lon - p.lon) * perLon; const dy = (lat - p.lat) * 110946;
        x += dx; y += dy;
        if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) break;
    }
    return { x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 };
}

/** The UTM zone a dive is processed in: its project's. */
async function diveZone(did) {
    const [r] = await q('SELECT s.utm_zone AS zone FROM dives d JOIN positional_setups s ON s.project_id = d.project_id WHERE d.id = :did', { did });
    return r?.zone ?? null;
}

/** The bends drawn on the map, keyed by each stretch's first second, put onto the stretches in UTM. */
function withBends(stretches, bends, zone) {
    if (!bends || typeof bends !== 'object') return stretches;
    return stretches.map((st) => {
        const pts = Array.isArray(bends[st.start]) ? bends[st.start].filter((p) => Number.isFinite(Number(p?.lat)) && Number.isFinite(Number(p?.lon))) : [];
        return pts.length ? { ...st, via: pts.slice(0, 50).map((p) => latLonToUtm(Number(p.lat), Number(p.lon), zone)) } : st;
    });
}

/** Remove the seconds: record the decision and process the dive again with it. */
async function addCleaning(did, { seconds, reason = null, kind = 'remove', bends = null, to = null }, userId) {
    const now = await currentRun(did);
    if (!['remove', 'compass_to_track', 'move_point'].includes(kind)) throw new StepError(`Unknown cleaning: ${kind}.`);
    const compass = kind === 'compass_to_track';
    const picked = (Array.isArray(seconds) ? seconds : []).map(Number).filter(Number.isInteger);
    if (kind === 'move_point' && (picked.length !== 1 || !Number.isFinite(Number(to?.lat)) || !Number.isFinite(Number(to?.lon)))) {
        throw new StepError('Move one point: select it, drag its handle, then move it.');
    }
    // Only a removal keeps lines' ends: setting the compass or moving a point takes none away.
    const { stretches, protected: kept } = kind === 'move_point'
        ? { stretches: [{ start: picked[0], end: picked[0], via: [latLonToUtm(Number(to.lat), Number(to.lon), await diveZone(did))] }], protected: [] }
        : compass ? { stretches: stretchesOf(picked), protected: [] }
            : await pick(did, seconds).then(async (p) => ({ ...p, stretches: withBends(p.stretches, bends, (await diveZone(did))) }));
    if (!stretches.length) throw new StepError('Select the seconds first.');
    const decisionId = await sequelize.transaction(async (t) => {
        const [row] = await q(`INSERT INTO cleaning_decisions (dive_id, kind, reason, created_by_user_id, made_on_run_id)
                               VALUES (:did, :kind, :reason, :userId, :runId) RETURNING id`,
        { did, kind, reason: String(reason ?? '').trim() || null, userId, runId: now.id }, t);
        for (const st of stretches) {
            await run('INSERT INTO cleaning_stretches (decision_id, start_utc, end_utc, via) VALUES (:id, :start, :end, :via)',
                { id: row.id, start: momentOf(st.start), end: momentOf(st.end), via: st.via ? JSON.stringify(st.via) : null }, t);
        }
        return row.id;
    });
    try {
        const what = kind === 'move_point' ? 'moved a point in' : compass ? 'compass set to track on' : 'removed';
        const result = await processDive(did, { source: now.source, reason: `Cleaning: ${what} ${stretches.length} stretch${stretches.length === 1 ? '' : 'es'} (decision ${decisionId})` }, userId);
        // The person approved the preview, which used today's corrections and settings -- exactly what
        // this run used. So that run, not the one on screen before, is what later changes are measured from.
        await run('UPDATE cleaning_decisions SET made_on_run_id = :runId WHERE id = :decisionId', { runId: result.runId, decisionId });
        return { id: decisionId, protected: kept, ...result };
    } catch (error) {
        // A decision that never took effect is not part of the record.
        await run('DELETE FROM cleaning_decisions WHERE id = :decisionId', { decisionId });
        throw error;
    }
}

/** Undo: the decision is withdrawn (kept, with who and why) and the dive processed again without it. */
async function withdrawCleaning(did, decisionId, reason, userId) {
    const now = await currentRun(did);
    const [row] = await q(`UPDATE cleaning_decisions SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE id = :decisionId AND dive_id = :did AND withdrawn_at IS NULL RETURNING id`,
    { decisionId, did, userId, reason: String(reason ?? '').trim() || 'Undone' });
    if (!row) throw new StepError('There is no such cleaning in force on this dive.', 404);
    const result = await processDive(did, { source: now.source, reason: `Cleaning: undid decision ${decisionId}` }, userId);
    return { withdrawn: decisionId, ...result };
}

// ---------------------------------------------------------------------------------- places to look (R19)

/** The dive's lines and its stops, pulls and offs, in seconds. */
async function segmentsOf(did) {
    return (await q(`SELECT g.type, g.start_utc, g.end_utc FROM transect_segments g JOIN transects x ON x.id = g.transect_id
                      WHERE x.dive_id = :did AND g.start_utc IS NOT NULL`, { did }))
        .map((g) => ({ type: g.type, start: secondOf(g.start_utc), end: secondOf(g.end_utc ?? g.start_utc) }));
}

/** Seconds of the dive where a raw altimeter reading was 0: the ROV lost the bottom. */
const lostBottomOf = (sensors, window) => new Set(sensors.filter((r) => r.altitude_m === 0).map((r) => secondOf(r.stamped_at)).filter((x) => x >= window.start && x <= window.end));

/** The dive's video motion by second, once read (empty until then). */
async function videoMotionOf(did) {
    const rows = await q('SELECT second, yaw_dps, fwd_h, side_h, points, fit_px FROM positional_video_motion WHERE dive_id = :did', { did }).catch(() => []);
    return new Map(rows.map((r) => [r.second, { yaw: r.yaw_dps, fwd: r.fwd_h, side: r.side_h, points: r.points, fitPx: r.fit_px }]));
}

/** Places to look from a run's track as processing made it, with what is known now. */
async function marksFromRun(did, track, g) {
    const rows = [...track].map(([second, r]) => ({ second, x: r.x, y: r.y, heading: r.heading, altitude: r.altitude_m }));
    const marks = marksLib.marksOf({ rows, lines: await linesOf(did), segments: await segmentsOf(did), lostBottom: lostBottomOf(g.sensors, g.window), video: await videoMotionOf(did) });
    return { list: marks, counts: countMarks(marks) };
}
const countMarks = (marks) => ({ track: marks.filter((m) => m.kind === 'track').length, video: marks.filter((m) => m.kind === 'video').length, bottom: marks.filter((m) => m.kind === 'bottom').length });

/** Places to look on the dive's current track, worked out now (the map asks for this). */
async function marksOfDive(did) {
    const now = await currentRun(did);
    const samples = await q(`SELECT recorded_at, easting AS x, northing AS y, heading, altitude_m AS altitude FROM position_samples WHERE dive_id = :did ORDER BY recorded_at`, { did });
    const rows = samples.map((p) => ({ second: secondOf(p.recorded_at), x: p.x, y: p.y, heading: p.heading, altitude: p.altitude }));
    const g = await gatheredFor(did, now);
    const marks = marksLib.marksOf({ rows, lines: await linesOf(did), segments: await segmentsOf(did), lostBottom: lostBottomOf(g.sensors, g.window), video: await videoMotionOf(did) });
    marks.push(...gapMarks(await gapsOfDive(did), await linesOf(did), rows[rows.length - 1]?.second));
    marks.sort((a, b) => a.start - b.start);
    return { list: marks, counts: countMarks(marks) };
}

/**
 * The main camera's gaps on a line that the crew never confirmed: a person decides whether that time
 * counts as surveyed, so MARP leaves it on transect and points at it.
 */
function gapMarks(gaps, lines, last) {
    const clock = (s) => momentOf(s).toISOString().slice(11, 19);
    return gaps.filter((g) => g.main && !g.confirmed).map((g) => ({ ...g, end: g.end ?? last }))
        .map((g) => ({ g, line: lines.find((l) => g.start <= l.end && g.end >= l.start)?.label ?? null })).filter((x) => x.line !== null)
        .map(({ g, line }) => ({ kind: 'gap', start: g.start, end: g.end, seconds: g.end - g.start + 1, line, words: 'no video, not confirmed', from: clock(g.start), to: clock(g.end) }));
}

// ---------------------------------------------------------------------------------- saved queries (R8a)

/**
 * One of the designer's tables for a cruise, a dive or a file, as rows in time order per dive and
 * file (so the tests that compare a row with its neighbours see the right ones). Raw readings are
 * taken as the fix steps leave them (`basis` 'fixed', what processing sees) or as stored.
 * `stepsBefore` replaces the steps in force: the ones before a fix being previewed.
 */
async function loadTable(projectId, table, scope = {}, { basis = 'fixed', stepsBefore = null, crop = true } = {}) {
    const t = queries.TABLES[table];
    if (!t) throw new StepError('Choose the table to look in.');
    const dives = (await q(`SELECT id, dive_number AS dive, start_utc AS start, end_utc AS "end" FROM dives WHERE project_id = :projectId ORDER BY start_utc NULLS LAST`, { projectId }))
        .filter((d) => !scope.diveIds?.length || scope.diveIds.includes(d.id));
    const ids = dives.map((d) => d.id);
    const lineRows = ids.length ? await q(`SELECT x.dive_id, x.label, x.start_utc, x.end_utc, x.do_not_process, x.notes FROM transects x
                                            WHERE x.dive_id IN (:ids) AND x.kind = 'survey' ORDER BY x.start_utc`, { ids }) : [];
    const linesBy = new Map();
    for (const l of lineRows) {
        if (!linesBy.has(l.dive_id)) linesBy.set(l.dive_id, []);
        if (l.start_utc && l.end_utc) linesBy.get(l.dive_id).push({ label: l.label, start: l.start_utc.getTime(), end: l.end_utc.getTime() });
    }
    const lineAt = (did, ms) => (linesBy.get(did) || []).find((l) => ms >= l.start && ms <= l.end)?.label ?? null;
    const from = scope.from ? Date.parse(scope.from) : -Infinity;
    const to = scope.to ? Date.parse(scope.to) : Infinity;
    const inTime = (ms) => ms >= from && ms <= to;
    const sequences = [];

    if (table === 'lines' || table === 'stops') {
        const byId = new Map(dives.map((d) => [d.id, d.dive]));
        const rows = table === 'lines'
            ? lineRows.map((l) => ({ dive: byId.get(l.dive_id), line: l.label, start: l.start_utc, end: l.end_utc, do_not_process: l.do_not_process ? 'yes' : 'no', notes: l.notes }))
            : (ids.length ? await q(`SELECT x.dive_id, x.label, g.type, g.start_utc, g.end_utc, g.notes FROM transect_segments g JOIN transects x ON x.id = g.transect_id
                                     WHERE x.dive_id IN (:ids) ORDER BY g.start_utc`, { ids }) : [])
                .map((g) => ({ dive: byId.get(g.dive_id), line: g.label, type: g.type, start: g.start_utc, end: g.end_utc, notes: g.notes }));
        const out = rows.map((r) => ({ ...r, seconds: r.start && r.end ? Math.round((r.end - r.start) / 1000) : null, stamped_at: r.start || new Date(0) }))
            .filter((r) => inTime(r.stamped_at.getTime()));
        sequences.push(out);
        return { sequences, dives };
    }

    if (table === 'seconds') {
        for (const d of dives) {
            const samples = await q(`SELECT * FROM position_samples WHERE dive_id = :did ORDER BY recorded_at`, { did: d.id });
            let prev = null;
            const rows = [];
            for (const p of samples) {
                const ms = p.recorded_at.getTime();
                const moved = prev && prev.easting !== null && p.easting !== null ? Math.round(Math.hypot(p.easting - prev.easting, p.northing - prev.northing) * 100) / 100 : null;
                prev = p;
                if (!inTime(ms)) continue;
                rows.push({ ...sensorsLib.flatten(p), stamped_at: p.recorded_at, time: p.recorded_at, dive: d.dive, line: lineAt(d.id, ms), moved, diveId: d.id });
            }
            sequences.push(rows);
        }
        return { sequences, dives };
    }

    // Raw readings: each dive's, by its window, as processing gathers them.
    const steps = stepsBefore ?? (basis === 'fixed' ? await stepsOf(projectId) : []);
    const names = new Map((await q('SELECT id, file_name FROM raw_files WHERE project_id = :projectId', { projectId })).map((f) => [f.id, f.file_name]));
    const shifts = steps.filter((st) => st.kind === 'time_offset').map((st) => Math.abs(st.definition.seconds));
    const margin = Math.max(3600, shifts.reduce((a, b) => a + b, 0)) * 1000;
    for (const d of dives) {
        if (!d.start || !d.end) continue;
        const stored = await q(`SELECT r.*, f.kind AS file_kind FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id
                                 WHERE f.project_id = :projectId AND r.reading_kind = :kind ${scope.fileId ? 'AND r.raw_file_id = :fileId' : ''}
                                   AND r.stamped_at BETWEEN :a AND :b`,
        { projectId, kind: t.readings, fileId: scope.fileId, a: new Date(d.start.getTime() - margin), b: new Date(d.end.getTime() + margin) });
        const fixed = steps.length ? fixes.applySteps(stored.map(sensorsLib.flatten), steps, d.id).readings : stored.map((r) => ({ ...sensorsLib.flatten(r) }));
        const byFile = new Map();
        for (const r of fixed) {
            const ms = r.stamped_at.getTime();
            const inside = ms >= d.start.getTime() && ms <= d.end.getTime();
            // Uncropped (a fix's preview): the hour either side too, as processing applies fixes to it.
            if ((crop && !inside) || !inTime(ms)) continue;
            Object.assign(r, { dive: d.dive, line: lineAt(d.id, ms), file: names.get(r.raw_file_id), time: r.stamped_at, diveId: d.id, inside });
            if (!byFile.has(r.raw_file_id)) byFile.set(r.raw_file_id, []);
            byFile.get(r.raw_file_id).push(r);
        }
        for (const rows of byFile.values()) sequences.push(rows.sort((a, b) => (a.stamped_at - b.stamped_at) || (a.line_number - b.line_number)));
    }
    return { sequences, dives };
}

/** Run a query: its rows (or totals), how many, and where in each dive they fall. */
async function runQuery(projectId, { scope = {}, query = {} } = {}) {
    await project(projectId);
    const sc = await checkScope(projectId, scope);
    const tables = queries.tablesWith(await otherSensors(projectId));
    const { groups, problem } = queries.groupsFrom(query, tables);
    if (problem) throw new StepError(problem);
    const { sequences } = await loadTable(projectId, query.table, sc, { basis: query.basis === 'stored' ? 'stored' : 'fixed' });
    const matched = queries.matchRows(sequences, groups);
    const out = queries.answer(matched, query, { tables });
    return { ...out, matched: matched.length, where: queries.TABLES[query.table].time ? queries.whereInTime(matched) : [] };
}

const FIX_KINDS = ['time_offset', 'mark_bad', 'formula', 'delete'];

/**
 * A fix built in the designer, as the fix step it is stored as: the query's criteria become the
 * step's conditions, and the action its kind. The designer's state is kept with it to open it again.
 */
function fixFrom(kind, query, action = {}, tables = queries.TABLES) {
    if (kind === 'time_offset') return { seconds: Number(action.seconds), query };
    const t = tables[query?.table];
    if (!t?.readings) throw new StepError('A fix changes readings: look in the tracking fixes or the sensor readings.');
    const { groups, problem } = queries.groupsFrom(query, tables);
    if (problem) throw new StepError(problem);
    for (const c of groups.flat()) {
        if (!fixes.COLUMNS[t.readings].includes(c.column) && !sensorsLib.isSensorColumn(c.column)) throw new StepError(`A fix tests the readings' own values; choose the dive or file in "Look in" rather than testing ${c.column}.`);
    }
    const base = { readings: t.readings, whenAny: groups, query };
    if (kind === 'mark_bad') return { ...base, fill: action.fill === 'hold' ? 'hold' : 'interpolate', ...(action.mark?.length ? { mark: action.mark } : {}) };
    if (kind === 'formula') return { ...base, column: action.column, formula: String(action.formula ?? '') };
    if (kind === 'delete') return base;
    throw new StepError('That is not a kind of fix MARP knows.');
}

/**
 * What a fix would change, before it is saved: the readings in scope as the fixes before it leave
 * them, against the same with it applied -- each changed value, before and after.
 */
async function previewFix(projectId, { kind, scope = {}, query = {}, action = {}, stepId = null } = {}) {
    await project(projectId);
    if (!FIX_KINDS.includes(kind)) throw new StepError('That is not a kind of fix MARP knows.');
    const sc = await checkScope(projectId, scope);
    const definition = fixFrom(kind, query, action, queries.tablesWith(await otherSensors(projectId)));
    const bad = fixes.stepProblem(kind, definition);
    if (bad) throw new StepError(bad);
    const all = await stepsOf(projectId);
    const at = stepId ? all.findIndex((x) => x.id === stepId) : -1;
    const before = at >= 0 ? all.slice(0, at) : all;
    const table = kind === 'time_offset' ? (query.table === 'sensors' ? 'sensors' : 'position') : query.table;
    // As processing sees them: the hour either side of each dive included, so the count matches the run's.
    const { sequences } = await loadTable(projectId, table, sc.diveIds ? { diveIds: sc.diveIds } : {}, { stepsBefore: before, crop: false });
    const step = { id: -1, kind, scope: sc, definition };
    const changes = [];
    let caught = 0;
    const touched = [];
    for (const rows of sequences) {
        if (!rows.length) continue;
        const did = rows[0].diveId;
        const { readings: after, report } = fixes.applySteps(rows, [step], did);
        caught += report[0].caught;
        const kept = new Map(after.map((r) => [`${r.raw_file_id}:${r.line_number}`, r]));
        for (const r of rows) {
            const a = kept.get(`${r.raw_file_id}:${r.line_number}`);
            const cols = kind === 'delete' ? ['(row)'] : fixes.KINDS[kind].columns(definition);
            for (const col of cols) {
                const b = r[col];
                const v = kind === 'delete' ? (a ? undefined : 'deleted') : a?.[col];
                const same = kind === 'delete' ? !!a : (b instanceof Date ? b.getTime() === v?.getTime() : b === v);
                if (same || !r.inside) continue;
                touched.push(r);
                if (changes.length < 2000) changes.push({ dive: r.dive, file: r.file, line_number: r.line_number, time: r.stamped_at, column: col, before: kind === 'delete' ? 'kept' : b, after: v });
            }
        }
    }
    const fmt = (v) => (v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : v);
    return { caught, inside: new Set(touched).size, total: touched.length, changes: changes.map((c) => ({ ...c, time: fmt(c.time), before: fmt(c.before), after: fmt(c.after) })), where: queries.whereInTime(touched),
        words: fixes.KINDS[kind].words(definition) };
}

/** A formula as typed, checked as saving it would: the sentence saying what is wrong, or null. */
function formulaCheck({ table, column, formula: text } = {}) {
    const t = queries.TABLES[table];
    if (!t?.readings) return { problem: 'A formula changes readings: look in the tracking fixes or the sensor readings.' };
    return { problem: fixes.stepProblem('formula', { readings: t.readings, column, formula: String(text ?? ''), whenAny: [] }) };
}

/** The cruise's saved look-ups and checks: in force, or every version and withdrawn one. */
async function queriesOf(projectId, { all = false } = {}) {
    return q(`SELECT s.id, s.kind, s.name, s.scope, s.definition, s.reason, s.replaces_query_id AS "replacesQueryId", s.created_at AS "createdAt",
                     cu.name AS "createdBy", s.superseded_at AS "supersededAt", s.withdrawn_at AS "withdrawnAt", wu.name AS "withdrawnBy", s.withdrawn_reason AS "withdrawnReason"
                FROM positional_queries s LEFT JOIN users cu ON cu.user_id = s.created_by_user_id LEFT JOIN users wu ON wu.user_id = s.withdrawn_by_user_id
               WHERE s.project_id = :projectId ${all ? '' : 'AND s.superseded_at IS NULL AND s.withdrawn_at IS NULL'} ORDER BY s.kind, s.created_at, s.id`, { projectId });
}

/** Everything the Queries page starts from: the tables, the fixes in order, the look-ups and checks. */
async function queriesView(projectId) {
    await project(projectId);
    return { tables: queries.tablesWith(await otherSensors(projectId)), totals: queries.TOTALS, totalWords: queries.TOTAL_WORDS,
        formula: { functions: Object.keys(FORMULA_FUNCTIONS), columns: { position: fixes.COLUMNS.position.filter((c) => c !== 'position'), sensors: fixes.COLUMNS.sensors } }, fixes: await stepsOf(projectId, { all: true }), queries: await queriesOf(projectId, { all: true }) };
}

/**
 * Save what the designer holds: a look-up or a check as a saved query, any other kind as a fix
 * step. `replaces` ({type: 'query'|'fix', id}) saves it as a new version of that one.
 */
async function saveDesign(projectId, { kind, name, scope = {}, query = {}, action = {}, reason, replaces = null } = {}, userId) {
    await project(projectId);
    if (!String(name ?? '').trim()) throw new StepError('Give it a name.');
    if (FIX_KINDS.includes(kind)) {
        const definition = fixFrom(kind, query, action, queries.tablesWith(await otherSensors(projectId)));
        if (replaces?.type === 'fix') return editStep(projectId, Number(replaces.id), { scope, definition, reason, name }, userId);
        return addStep(projectId, { kind, scope, definition, reason, name }, userId);
    }
    if (!['lookup', 'check'].includes(kind)) throw new StepError('Save it as a look-up, a check or a fix.');
    const { problem } = queries.groupsFrom(query, queries.tablesWith(await otherSensors(projectId)));
    if (problem) throw new StepError(problem);
    const sc = await checkScope(projectId, scope);
    const definition = JSON.stringify({ table: query.table, basis: query.basis === 'stored' ? 'stored' : 'fixed', fields: query.fields || [] });
    return sequelize.transaction(async (t) => {
        let old = null;
        if (replaces?.type === 'query') {
            [old] = await q(`SELECT id FROM positional_queries WHERE id = :id AND project_id = :projectId AND superseded_at IS NULL AND withdrawn_at IS NULL`, { id: Number(replaces.id), projectId }, t);
            if (!old) throw new StepError('There is no such query in force.', 404);
            if (!String(reason ?? '').trim()) throw new StepError('Say why it changed: the reason is part of the record.');
            await run('UPDATE positional_queries SET superseded_at = NOW() WHERE id = :id', { id: old.id }, t);
        }
        const [row] = await q(`INSERT INTO positional_queries (project_id, kind, name, scope, definition, reason, replaces_query_id, created_by_user_id)
                               VALUES (:projectId, :kind, :name, :scope, :definition, :reason, :old, :userId) RETURNING id`,
        { projectId, kind, name: String(name).trim(), scope: JSON.stringify(sc), definition, reason: String(reason ?? '').trim() || null, old: old?.id ?? null, userId }, t);
        return { id: row.id, replaces: old?.id ?? null };
    });
}

async function withdrawQuery(projectId, id, reason, userId) {
    if (!String(reason ?? '').trim()) throw new StepError('Say why it is withdrawn.');
    const [row] = await q(`UPDATE positional_queries SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE id = :id AND project_id = :projectId AND withdrawn_at IS NULL AND superseded_at IS NULL RETURNING id`, { id, projectId, userId, reason: String(reason).trim() });
    if (!row) throw new StepError('There is no such query in force.', 404);
    return { withdrawn: id };
}

/** The cruise's saved checks on one dive: each expects no rows, so any row is a finding. */
async function savedChecksOn(projectId, did) {
    const out = [];
    for (const c of (await queriesOf(projectId)).filter((x) => x.kind === 'check' && (!x.scope?.diveIds?.length || x.scope.diveIds.includes(did)))) {
        try {
            const r = await runQuery(projectId, { scope: { ...c.scope, diveIds: [did], fileId: c.scope.fileId }, query: c.definition });
            out.push({ scope: 'dive', check: 'saved check', status: r.total ? 'warning' : 'ok', message: r.total ? `${c.name}: ${r.total} row${r.total === 1 ? '' : 's'}.` : `${c.name}: no rows.` });
        } catch (e) {
            if (!(e instanceof StepError)) throw e;
            out.push({ scope: 'dive', check: 'saved check', status: 'warning', message: `${c.name}: ${e.message}` });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------------- process stages

/** Stage 8 and 9 of a run: the lines and stops against the track, and how far each second moved. */
async function labelsAndDistance(did, track) {
    const seconds = [...track.keys()];
    const first = seconds[0]; const last = seconds[seconds.length - 1];
    const lines = await linesOf(did);
    const [{ n: stops }] = await q(`SELECT COUNT(*)::int AS n FROM transect_segments g JOIN transects x ON x.id = g.transect_id WHERE x.dive_id = :did`, { did });
    const empty = []; const clipped = [];
    for (const l of lines) {
        if (first === undefined || l.end < first || l.start > last) { empty.push(l.label); continue; }
        if (l.start < first) clipped.push({ line: l.label, which: 'start', at: first });
        if (l.end > last) clipped.push({ line: l.label, which: 'end', at: last });
    }
    // Every second's move over 1 m is kept, so the manual's 2 m (or a cruise's own number) is counted when shown.
    let prev = null; const steps = []; let max = { m: 0, at: null }; let noLatLon = 0; let deep = { m: null, at: null };
    for (const [sec, r] of track) {
        if (r.latitude === null || r.latitude === undefined) noLatLon += 1;
        if (r.depth_m !== null && r.depth_m !== undefined && (deep.m === null || r.depth_m > deep.m)) deep = { m: r.depth_m, at: sec };
        if (prev && r.x !== null && prev.x !== null) {
            const m = Math.hypot(r.x - prev.x, r.y - prev.y);
            if (m > 1 && steps.length < 20000) steps.push([sec, Math.round(m * 100) / 100]);
            if (m > max.m) max = { m, at: sec };
        }
        prev = r;
    }
    return { labels: { lines: lines.length, stops, empty, clipped }, distance: { steps, maxStepM: Math.round(max.m * 100) / 100, maxAt: max.at, noLatLon },
        depth: { maxDepth: deep.m === null ? null : Math.round(deep.m * 10) / 10, maxDepthAt: deep.at } };
}

const SETTING_NAMES = { outlierLimitM: 'Largest move in a second (m)', smoothWindow: 'Smoothing window (seconds)',
    maxDistanceM: 'Most a second may move (m)', maxDepthM: 'Deepest a second may be (m)', maxDepthJumpM: 'Most the depth may change in a second (m)',
    ...Object.fromEntries(Object.keys(RANGE_DEFAULTS).map((k) => [k, `${RANGE_NAMES[k.replace(/M(in|ax)$/, '')]}: ${k.endsWith('Min') ? 'lowest' : 'highest'}`])) };
/** Settings whose number may be 0 or below: the ends of a sensor's range. */
const RANGE_KEYS = Object.keys(RANGE_DEFAULTS);
/** QA checks with MARP's own number rather than the manual's: what they say, changed per cruise or dive (2026-12-24). */
const QA_KEYS = ['maxDepthJumpM'];
/** Settings that change the processing; the others only change what a check says. */
const PROCESSING_KEYS = ['outlierLimitM', 'smoothWindow'];
const DEFAULT_OF = { outlierLimitM: DEFAULTS.outlierLimitM, smoothWindow: DEFAULTS.smoothWindow, ...stagesOf.CHECK_DEFAULTS, maxDepthJumpM: QA_DEFAULTS.maxDepthJumpM, ...RANGE_DEFAULTS };

/**
 * Whether the fixes for one dive changed since its last run: the steps that apply to it now against
 * the ones that did then. A fix for other dives only is no reason to run this one again (2026-12-23).
 *
 * @param {Array<{stepId: number}>} applied - The last run's record of its fix steps.
 * @param {Array<{id: number, scope: object}>} inForce - The steps in force now.
 * @param {Map<number, object>} scopeOf - Every step's scope, withdrawn and earlier versions too.
 * @param {number} did - The dive.
 */
function fixesChanged(applied, inForce, scopeOf, did) {
    const forDive = (scope) => !scope?.diveIds?.length || scope.diveIds.includes(did);
    const ids = (list) => JSON.stringify(list.sort((a, b) => a - b));
    const had = (applied || []).map((x) => x.stepId).filter((id) => forDive(scopeOf.get(id)));
    const now = inForce.filter((x) => forDive(x.scope)).map((x) => x.id);
    return ids(had) !== ids(now);
}

/** The processing settings changed on a cruise, in force or (with `all`) every one, for the record. */
async function settingsOf(projectId, { all = false } = {}) {
    return q(`SELECT s.id, s.scope, s.key, s.value, s.reason, s.created_at AS "createdAt", cu.name AS "createdBy",
                     s.withdrawn_at AS "withdrawnAt", wu.name AS "withdrawnBy", s.withdrawn_reason AS "withdrawnReason"
                FROM positional_settings s LEFT JOIN users cu ON cu.user_id = s.created_by_user_id LEFT JOIN users wu ON wu.user_id = s.withdrawn_by_user_id
               WHERE s.project_id = :projectId ${all ? '' : 'AND s.withdrawn_at IS NULL'} ORDER BY s.created_at, s.id`, { projectId });
}

/**
 * The settings one dive is processed with: for each, the cruise's value, then the dive's, then any
 * stretch's, the most particular winning and the newest among equals. A setting changed on a
 * stretch becomes (second) => value; `overrides` is what the run records.
 */
async function settingsFor(projectId, did) {
    const rows = (await settingsOf(projectId)).filter((r) => PROCESSING_KEYS.includes(r.key) && (!r.scope?.diveIds?.length || r.scope.diveIds.includes(did)));
    const rank = (r) => (r.scope?.from || r.scope?.to ? 2 : r.scope?.diveIds?.length ? 1 : 0);
    // Only a run with changed settings records them, so older runs still compare as unchanged.
    const out = rows.length ? { overrides: rows.map((r) => ({ id: r.id, key: r.key, value: r.value, scope: r.scope })) } : {};
    for (const key of PROCESSING_KEYS) {
        const mine = rows.filter((r) => r.key === key).sort((a, b) => (rank(a) - rank(b)) || (new Date(a.createdAt) - new Date(b.createdAt)));
        if (!mine.length) continue;
        const flat = mine.filter((r) => rank(r) < 2);
        const base = flat.length ? flat[flat.length - 1].value : DEFAULTS[key];
        const stretches = mine.filter((r) => rank(r) === 2).map((r) => ({ from: r.scope.from ? secondOf(new Date(r.scope.from)) : -Infinity, to: r.scope.to ? secondOf(new Date(r.scope.to)) : Infinity, value: r.value }));
        out[key] = stretches.length ? (sec) => { let v = base; for (const st of stretches) if (sec >= st.from && sec <= st.to) v = st.value; return v; } : base;
    }
    return out;
}

/** The check numbers one dive is judged by: the manual's, then the cruise's, then the dive's own. */
function checkLimitsOf(settings, did) {
    const out = {};
    for (const key of [...Object.keys(stagesOf.CHECK_DEFAULTS), ...QA_KEYS, ...RANGE_KEYS, ...new Set(settings.map((r) => r.key).filter(sensorsLib.isSensorColumn))]) {
        const mine = settings.filter((r) => r.key === key && (!r.scope?.diveIds?.length || r.scope.diveIds.includes(did)))
            .sort((a, b) => ((a.scope?.diveIds?.length ? 1 : 0) - (b.scope?.diveIds?.length ? 1 : 0)) || (new Date(a.createdAt) - new Date(b.createdAt)));
        if (mine.length) out[key] = mine[mine.length - 1].value;
    }
    return out;
}

/**
 * The ranges of a cruise's own sensors as settings, as the built-in sensors' are: their names, and
 * the range each sensor says to expect. Sensors MARP already has a range for are not repeated.
 */
async function sensorSettings(projectId) {
    const names = {}; const defaults = {};
    for (const s of sensorsLib.inForce(await sensorsOfProject(projectId), new Date(8.64e15)).values()) {
        if (!s.described || SENSOR_RANGES[s.marp_reading] || ['switch', 'text'].includes(s.value_kind)) continue;
        for (const [end, value, word] of [['Min', s.expected_min, 'lowest'], ['Max', s.expected_max, 'highest']]) {
            names[`${sensorsLib.PREFIX}${s.key}:${end}`] = `${s.name || s.key}${s.unit ? ` (${s.unit})` : ''}: ${word}`;
            defaults[`${sensorsLib.PREFIX}${s.key}:${end}`] = value;
        }
    }
    return { names, defaults };
}

/** MARP's starting range for a built-in sensor, or the one the cruise's own sensor says to expect, in MARP's unit. */
function describedRanges(sensors) {
    const out = {};
    for (const s of sensors.values()) {
        if (!s.described || !SENSOR_RANGES[s.marp_reading]) continue;
        const scale = sensorsLib.COLUMN_UNITS[s.marp_reading][s.unit ?? ''];
        if (s.expected_min !== null) out[`${s.marp_reading}Min`] = scale(s.expected_min);
        if (s.expected_max !== null) out[`${s.marp_reading}Max`] = scale(s.expected_max);
    }
    return out;
}

/** Change a processing setting for the whole cruise, some dives, or a stretch. */
async function addSetting(projectId, { key, value, scope = {}, reason }, userId) {
    const name = SETTING_NAMES[key] || (sensorsLib.isSensorColumn(key) ? (await sensorSettings(projectId)).names[key] : null);
    if (!name) throw new StepError('That is not a setting MARP has.');
    const v = Number(value);
    if (!Number.isFinite(v)) throw new StepError(`${name} must be a number.`);
    if (v <= 0 && !RANGE_KEYS.includes(key) && !sensorsLib.isSensorColumn(key)) throw new StepError(`${name} must be a number above 0.`);
    if (key === 'smoothWindow' && (!Number.isInteger(v) || v % 2 === 0)) throw new StepError('The smoothing window is an odd number of seconds, like 21.');
    if (!String(reason ?? '').trim()) throw new StepError('Say why, so it is kept with the setting.');
    if (!PROCESSING_KEYS.includes(key) && (scope.from || scope.to)) throw new StepError('A check number is set for the cruise or a dive, not a stretch.');
    await checkScope(projectId, scope);
    const [row] = await q(`INSERT INTO positional_settings (project_id, scope, key, value, reason, created_by_user_id) VALUES (:projectId, :scope, :key, :v, :reason, :userId) RETURNING id`,
        { projectId, scope: JSON.stringify(scope), key, v, reason: String(reason).trim(), userId });
    return { id: row.id };
}

async function withdrawSetting(projectId, id, reason, userId) {
    const [row] = await q(`UPDATE positional_settings SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE id = :id AND project_id = :projectId AND withdrawn_at IS NULL RETURNING id`, { id, projectId, userId, reason: String(reason ?? '').trim() || 'Withdrawn' });
    if (!row) throw new StepError('There is no such setting in force.', 404);
    return { withdrawn: id };
}

/** Somebody looked at a stage on the dive's current run and says it is right. */
async function reviewStage(did, stage, note, userId) {
    if (!stagesOf.STAGES.some((x) => x.key === stage)) throw new StepError('There is no such stage.', 404);
    const now = await currentRun(did);
    await q(`INSERT INTO positional_stage_reviews (dive_id, run_id, stage, note, reviewed_by_user_id) VALUES (:did, :runId, :stage, :note, :userId) RETURNING id`,
        { did, runId: now.id, stage, note: String(note ?? '').trim() || null, userId });
    return { reviewed: stage, runId: now.id };
}

/**
 * Every dive of a cruise against every stage: the latest run's results and checks, who looked at
 * which stage, and whether the dive needs running again (and why, in a few words).
 */
async function processView(projectId) {
    const p = await project(projectId);
    const dives = await q(`SELECT d.id, d.dive_number AS dive, d.start_utc AS start, d.end_utc AS "end",
                                  (SELECT COUNT(*)::int FROM position_samples ps WHERE ps.dive_id = d.id AND ps.run_id IS NULL) AS imported
                             FROM dives d WHERE d.project_id = :projectId
                            ORDER BY CASE WHEN d.dive_number ~ '^[0-9]+$' THEN d.dive_number::int END, d.dive_number`, { projectId });
    const ids = dives.map((d) => d.id);
    const latest = ids.length ? await q(`SELECT DISTINCT ON (dive_id) * FROM positional_runs WHERE dive_id IN (:ids) ORDER BY dive_id, started_at DESC, id DESC`, { ids }) : [];
    const reviews = ids.length ? await q(`SELECT r.dive_id, r.run_id, r.stage, r.note, r.reviewed_at, u.name FROM positional_stage_reviews r
                                           LEFT JOIN users u ON u.user_id = r.reviewed_by_user_id WHERE r.dive_id IN (:ids) ORDER BY r.reviewed_at`, { ids }) : [];
    const runIds = [...new Set(reviews.map((r) => r.run_id).filter(Boolean))];
    const reviewRuns = runIds.length ? await q('SELECT * FROM positional_runs WHERE id IN (:runIds)', { runIds }) : [];
    const steps = await stepsOf(projectId);
    // Every version and withdrawn step too: a run's record names steps that may be gone now.
    const scopeOf = new Map((await stepsOf(projectId, { all: true })).map((x) => [x.id, x.scope]));
    const lastRead = (await q('SELECT MAX(read_at) AS at FROM raw_files WHERE project_id = :projectId', { projectId }))[0]?.at;
    const settings = await settingsOf(projectId);
    const reads = ids.length ? await q(`SELECT DISTINCT ON (dive_id, line_label) dive_id, line_label, status, error FROM positional_video_reads
                                         WHERE dive_id IN (:ids) AND line_label IS NOT NULL ORDER BY dive_id, line_label, id DESC`, { ids }).catch(() => []) : [];
    const out = [];
    for (const d of dives) {
        const run = latest.find((r) => r.dive_id === d.id) || null;
        let needs = null;
        if (d.imported) needs = null;
        else if (!run) needs = d.start ? 'not run yet' : 'no start or end time';
        else if (run.status === 'failed') needs = 'last run failed';
        else if (fixesChanged(run.fixes_applied, steps, scopeOf, d.id)) needs = 'fixes changed';
        else {
            const mine = settings.filter((x) => PROCESSING_KEYS.includes(x.key) && (!x.scope?.diveIds?.length || x.scope.diveIds.includes(d.id))).map((x) => x.id).sort((a, b) => a - b);
            const had = (run.settings?.overrides || []).map((x) => x.id).sort((a, b) => a - b);
            if (JSON.stringify(mine) !== JSON.stringify(had)) needs = 'settings changed';
            else if (lastRead && new Date(lastRead) > new Date(run.started_at)) needs = 'files read again';
            else if (!run.stages?.report) needs = 'run again for stages';
        }
        const looked = {};
        for (const r of reviews.filter((x) => x.dive_id === d.id)) {
            const was = reviewRuns.find((x) => x.id === r.run_id);
            looked[r.stage] = { by: r.name, at: r.reviewed_at, note: r.note, changed: run && was ? whatChanged(was, run) : [] };
        }
        out.push({ id: d.id, dive: d.dive, imported: d.imported > 0, start: d.start, end: d.end, needs,
            run: run ? { id: run.id, status: run.status, error: run.error, source: run.source, at: run.finished_at || run.started_at } : null,
            stages: run?.status === 'succeeded' && run.stages?.report ? stagesOf.judge(run.stages.report, run.stages.window, checkLimitsOf(settings, d.id)) : {}, looked,
            video: (() => {
                const mine = reads.filter((r) => r.dive_id === d.id);
                if (!mine.length) return null;
                const reading = mine.filter((r) => ['reading', 'queued'].includes(r.status)).length;
                return { status: reading ? 'reading' : mine.some((r) => r.status === 'failed') ? 'failed' : mine.every((r) => r.status === 'none') ? 'none' : 'done',
                    lines: mine.length, done: mine.filter((r) => ['done', 'none'].includes(r.status)).length, error: mine.find((r) => r.error)?.error || null };
            })() });
    }
    const own = await sensorSettings(projectId);
    const ranges = describedRanges(sensorsLib.inForce(await sensorsOfProject(projectId), new Date(8.64e15)));
    return { project: p, stages: stagesOf.STAGES, defaults: { ...DEFAULT_OF, ...ranges, ...own.defaults }, processingKeys: PROCESSING_KEYS, settingNames: { ...SETTING_NAMES, ...own.names }, settings, dives: out };
}

// ---------------------------------------------------------------------------------- cleaned marks

/**
 * The cleaned marks in force on some dives, each with what changed since it was made: a mark made
 * before an earlier step changed the dive needs another look, the same as a cleaning decision.
 */
async function cleanedMarks(diveIds) {
    if (!diveIds.length) return new Map();
    const marks = await q(`SELECT m.id, m.dive_id AS "diveId", m.note, m.marked_at AS "markedAt", u.name AS "markedBy", m.made_on_run_id AS "runId"
                             FROM dive_cleaned_marks m LEFT JOIN users u ON u.user_id = m.marked_by_user_id
                            WHERE m.dive_id IN (:diveIds) AND m.withdrawn_at IS NULL`, { diveIds });
    if (!marks.length) return new Map();
    const runIds = marks.map((m) => m.runId).filter(Boolean);
    const then = runIds.length ? await q('SELECT * FROM positional_runs WHERE id IN (:runIds)', { runIds }) : [];
    const latest = await q(`SELECT DISTINCT ON (dive_id) * FROM positional_runs WHERE dive_id IN (:ids) AND status = 'succeeded'
                             ORDER BY dive_id, started_at DESC, id DESC`, { ids: marks.map((m) => m.diveId) });
    return new Map(marks.map((m) => {
        const now = latest.find((r) => r.dive_id === m.diveId) || null;
        const was = then.find((r) => r.id === m.runId) || null;
        return [m.diveId, { id: m.id, note: m.note, markedAt: m.markedAt, markedBy: m.markedBy, changed: was && now ? whatChanged(was, now) : [] }];
    }));
}

/** "This dive is cleaned", against the run on screen. Marking again replaces the mark in force; the old one stays in the record. */
async function markCleaned(did, note, userId) {
    const now = await currentRun(did);
    await sequelize.transaction(async (t) => {
        await q(`UPDATE dive_cleaned_marks SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = 'Marked cleaned again'
                  WHERE dive_id = :did AND withdrawn_at IS NULL RETURNING id`, { did, userId }, t);
        await q(`INSERT INTO dive_cleaned_marks (dive_id, made_on_run_id, note, marked_by_user_id) VALUES (:did, :runId, :note, :userId) RETURNING id`,
            { did, runId: now.id, note: String(note ?? '').trim() || null, userId }, t);
    });
    return (await cleanedMarks([did])).get(did);
}

/** Take the mark back: it is kept, with who and why. */
async function unmarkCleaned(did, reason, userId) {
    const [row] = await q(`UPDATE dive_cleaned_marks SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE dive_id = :did AND withdrawn_at IS NULL RETURNING id`, { did, userId, reason: String(reason ?? '').trim() || 'Not cleaned after all' });
    if (!row) throw new StepError('This dive is not marked cleaned.', 404);
    return { unmarked: row.id };
}

/** How far back a recording may have started and still cover a second: longer than any one file. */
const VIDEO_LOOKBACK_HOURS = 6;

/**
 * The videos that were recording at one second of a dive, and how far into each it is.
 *
 * Nothing links a video to a dive directly, so this goes by time: each video's recorded start
 * (its clock, `videos.recorded_start`) plus its length in Jellyfin has to cover the second.
 */
async function videoAt(did, second) {
    const [d] = await q('SELECT id FROM dives WHERE id = :did', { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    const sec = Number(second);
    if (!Number.isInteger(sec)) throw new StepError('Say which second to find the video for.');
    const at = momentOf(sec);
    const candidates = await q(`SELECT video_source, recorded_start, start_source FROM videos
                                 WHERE recorded_start <= :at AND recorded_start > :at::timestamptz - make_interval(hours => :hours)
                                 ORDER BY recorded_start DESC`, { at, hours: VIDEO_LOOKBACK_HOURS });
    const known = [];
    for (const v of candidates) {
        let item = null;
        const { itemId } = await resolveVideo(v.video_source);
        if (itemId) {
            try { item = await jellyfinRepository.getItem(itemId, MEDIA_CLIENT_IDENTITY); }
            catch (error) { throw new StepError(`The video server could not be reached to check ${v.video_source}: ${error.message}`, 502); }
        }
        known.push({ videoSource: v.video_source, jellyfinItemId: itemId, recordedStart: v.recorded_start, clockFrom: v.start_source,
            inServer: Boolean(item), lengthS: item && item.runtimeTicks ? Number(item.runtimeTicks) / 1e7 : null });
    }
    const { videos, message } = videosAt(at, known);
    return { second: sec, time: at.toISOString(), jellyfinServer: jellyfinRepository.baseUrl ? PROXY_PATH : null, videos, message };
}

// ---------------------------------------------------------------------------------- finding a dive's recordings

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIND_IDENTITY = { name: 'MARP positional video' };

/** The file name observations and `videos` use, from a Jellyfin item. */
const fileOf = (item) => String(item?.path || '').replace(/\\/g, '/').split('/').pop() || item?.name || '';

/** The dive's start and end, or a refusal. */
async function diveSpan(did) {
    const [d] = await q('SELECT id, dive_number AS dive, start_utc AS start, end_utc AS "end" FROM dives WHERE id = :did', { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    if (!d.start || !d.end) throw new StepError(`Dive ${d.dive} has no start and end yet.`);
    return { ...d, from: new Date(d.start).getTime(), to: new Date(d.end).getTime() };
}

/**
 * Find the dive's recordings on the video server, by name (never by a stored item id).
 *
 * Every camera recording whose name puts it inside the dive -- started before the dive ends, and
 * still recording after it starts -- is added to MARP with the clock its name gives, unless MARP
 * has a clock for it already (an entered or synced one is better than the name). Lines an added
 * forward recording covers are read again. Runs on every processing, so later uploads are found.
 *
 * @returns {Promise<{found: number, added: string[], retimed: number, failed: Array<{name: string, error: string}>, reread: number}>}
 */
async function findRecordings(did, userId = null) {
    const d = await diveSpan(did);
    // Recordings are found by the day in their name; one started the evening before can still run.
    const days = new Set();
    for (let t = Math.floor((d.from - VIDEO_LOOKBACK_HOURS * HOUR_MS) / DAY_MS) * DAY_MS; t <= d.to; t += DAY_MS) {
        days.add(new Date(t).toISOString().slice(0, 10).replace(/-/g, ''));
    }
    const found = new Map();
    for (const day of days) {
        let items;
        try { items = await jellyfinRepository.searchVideoItems(day, 500, FIND_IDENTITY); }
        catch (error) { throw new StepError(`The video server could not be searched: ${error.message}`, 502); }
        for (const item of items) {
            const name = fileOf(item);
            const start = videoClock.isRecordingName(name) ? videoClock.startFromName(name) : null;
            if (!start) continue;
            const s = start.getTime();
            const lengthMs = item.runtimeTicks ? Number(item.runtimeTicks) / 1e4 : null;
            const overlaps = s <= d.to && (lengthMs ? s + lengthMs >= d.from : s >= d.from - VIDEO_LOOKBACK_HOURS * HOUR_MS);
            if (overlaps) found.set(name.toLowerCase(), { name, start, lengthMs });
        }
    }
    // Only the names found are checked: a clock MARP has, however it was set, is left alone.
    const names = [...found.keys()];
    const held = new Set(names.length ? (await q('SELECT lower(video_source) AS name FROM videos WHERE recorded_start IS NOT NULL AND lower(video_source) IN (:names)', { names }))
        .map((r) => r.name) : []);
    const added = []; const failed = []; let retimed = 0;
    // Annotation saved with a stream link takes its session's video first, so the clocks below time it (#408).
    try { await videoClock.nameStreamLinks({ diveId: did }); }
    catch (error) { failed.push({ name: 'stream links', error: error.message }); }
    for (const [key, r] of found) {
        if (held.has(key)) {
            // A clock MARP had: annotation naming the recording since, or named another way, is timed by it (#408).
            try { retimed += await videoClock.retime(r.name); }
            catch (error) { failed.push({ name: r.name, error: error.message }); }
            continue;
        }
        // One recording that cannot be added does not stop the others.
        try { await videoClock.setClock({ videoSource: r.name, start: r.start.toISOString(), source: 'file-name', userId }); added.push(r); }
        catch (error) { failed.push({ name: r.name, error: error.message }); }
    }
    const reread = await rereadUnder(did, added);
    return { found: found.size, added: added.map((r) => r.name), retimed, failed, reread };
}

/**
 * The dive's lines a newly added forward recording covers need reading again: their reads are
 * marked out of date, so the next time someone asks for the video they are read. Nothing is queued.
 */
async function rereadUnder(did, recordings) {
    const fwd = recordings.filter((r) => VIDEO_READ.camera.test(r.name));
    if (!fwd.length) return 0;
    const lines = await q(`SELECT dive_id AS "diveId", label, start_utc AS start, end_utc AS "end" FROM transects
                            WHERE dive_id = :did AND kind = 'survey' AND start_utc IS NOT NULL AND end_utc IS NOT NULL`, { did });
    const under = lines.filter((l) => fwd.some((r) => r.start.getTime() <= new Date(l.end).getTime()
        && r.start.getTime() + (r.lengthMs ?? VIDEO_LOOKBACK_HOURS * HOUR_MS) >= new Date(l.start).getTime()));
    if (under.length) {
        await q(`UPDATE positional_video_reads SET code_version = 'out of date' WHERE dive_id = :did AND line_label IN (:labels) AND status IN ('done', 'none')`,
            { did, labels: under.map((l) => l.label) });
    }
    return under.length;
}

/**
 * The recordings MARP knows inside a dive, each with its clock and whether the video server has
 * it, and how much of each line a forward recording covers: what the manual fallback shows.
 */
async function recordingsOfDive(did) {
    const d = await diveSpan(did);
    const rows = await q(`SELECT v.video_source AS name, v.recorded_start AS start, v.start_source AS "clockFrom", v.start_set_at AS "setAt", u.name AS "setBy"
                            FROM videos v LEFT JOIN users u ON u.user_id = v.start_set_by
                           WHERE v.recorded_start <= :end AND v.recorded_start > :start::timestamptz - make_interval(hours => :hours)
                           ORDER BY v.recorded_start`, { start: d.start, end: d.end, hours: VIDEO_LOOKBACK_HOURS });
    const recordings = [];
    for (const r of rows) {
        const { itemId } = await resolveVideo(r.name);
        const item = itemId ? await jellyfinRepository.getItem(itemId, FIND_IDENTITY).catch(() => null) : null;
        const lengthS = item?.runtimeTicks ? Number(item.runtimeTicks) / 1e7 : null;
        const s = new Date(r.start).getTime();
        if (lengthS && s + lengthS * 1000 < d.from) continue;
        recordings.push({ ...r, inServer: Boolean(item), lengthS, forward: VIDEO_READ.camera.test(r.name) });
    }
    const lines = await q(`SELECT label, start_utc AS start, end_utc AS "end" FROM transects
                            WHERE dive_id = :did AND kind = 'survey' AND start_utc IS NOT NULL AND end_utc IS NOT NULL ORDER BY start_utc`, { did });
    // Only a forward recording the server has counts: it is the only one the reader can read.
    const spans = recordings.filter((r) => r.forward && r.lengthS).map((r) => [new Date(r.start).getTime(), new Date(r.start).getTime() + r.lengthS * 1000]);
    return {
        dive: d.dive,
        start: d.start,
        end: d.end,
        recordings,
        lines: lines.map((l) => {
            const a = new Date(l.start).getTime(); const b = new Date(l.end).getTime();
            return { label: l.label, start: l.start, end: l.end, covered: coveredShare(a, b, spans) };
        }),
    };
}

/** The share (0-1) of [a, b] that some span covers. */
function coveredShare(a, b, spans) {
    if (b <= a) return 0;
    const parts = spans.map(([x, y]) => [Math.max(a, x), Math.min(b, y)]).filter(([x, y]) => y > x).sort((p, r) => p[0] - r[0]);
    let total = 0; let reach = a;
    for (const [x, y] of parts) { if (y > reach) { total += y - Math.max(x, reach); reach = y; } }
    return total / (b - a);
}

/** Recordings on the video server matching what someone typed: the manual fallback's search. */
async function searchRecordings(text) {
    const term = String(text ?? '').trim();
    if (term.length < 3) throw new StepError('Type at least three letters of the file name.');
    let items;
    try { items = await jellyfinRepository.searchVideoItems(term, 25, FIND_IDENTITY); }
    catch (error) { throw new StepError(`The video server could not be searched: ${error.message}`, 502); }
    const names = items.map(fileOf).filter(Boolean);
    const held = new Map(names.length ? (await q('SELECT video_source AS name, recorded_start AS start, start_source AS "clockFrom" FROM videos WHERE video_source IN (:names)', { names }))
        .map((r) => [r.name, r]) : []);
    return items.map((item) => {
        const name = fileOf(item);
        const suggested = videoClock.startFromName(name);
        // `recording`: named as a camera recording is; a clip's time is not its recording's start.
        return { name, recording: videoClock.isRecordingName(name), lengthS: item.runtimeTicks ? Number(item.runtimeTicks) / 1e7 : null,
            suggestedStart: suggested ? suggested.toISOString() : null, start: held.get(name)?.start ?? null, clockFrom: held.get(name)?.clockFrom ?? null };
    }).filter((r) => r.name);
}

/** A typed date and time, read as UTC when it names no zone (file-name times are UTC too). */
const typedUtc = (v) => new Date(/(Z|[+-]\d{2}:?\d{2})$/i.test(String(v).trim()) ? String(v).trim() : `${String(v).trim().replace(' ', 'T')}Z`);
/** A file name without its extension, lower case: what two spellings of one recording share. */
const bareName = (n) => String(n).toLowerCase().replace(/\.[a-z0-9]+$/, '');

/**
 * Add a recording by hand: one the search found, with the start typed in when its name has no
 * time, or to put right a clock its name got wrong. Without a typed start, a clock MARP already
 * has is kept. A recording the start puts outside the dive is refused. Lines of the dive it
 * covers are read again.
 */
async function addRecording(did, { videoSource, start } = {}, userId = null) {
    const d = await diveSpan(did);
    const asked = String(videoSource ?? '').trim();
    if (!asked) throw new StepError('Say which recording.');
    const { itemId } = await resolveVideo(asked);
    const item = itemId ? await jellyfinRepository.getItem(itemId, FIND_IDENTITY).catch(() => null) : null;
    // The lookup matches loosely: only the recording that was asked for is added, under its own file name.
    const name = item ? fileOf(item) : '';
    if (!item || bareName(name) !== bareName(asked)) throw new StepError(`The video server has no recording called ${asked}.`, 404);
    const typed = start !== undefined && start !== null && String(start).trim() !== '';
    const [have] = await q('SELECT recorded_start AS start, start_source AS "clockFrom" FROM videos WHERE video_source = :name AND recorded_start IS NOT NULL', { name });
    if (!typed && have) return { added: name, start: new Date(have.start).toISOString(), clockFrom: have.clockFrom, kept: true, reread: 0 };
    const at = typed ? typedUtc(start) : videoClock.startFromName(name);
    if (!at || Number.isNaN(at.getTime())) throw new StepError(typed ? 'The start is not a date and time.' : 'This name has no time in it: say when it started.');
    const lengthMs = item.runtimeTicks ? Number(item.runtimeTicks) / 1e4 : null;
    if (at.getTime() > d.to || at.getTime() + (lengthMs ?? VIDEO_LOOKBACK_HOURS * HOUR_MS) < d.from) {
        throw new StepError(`Starting ${at.toISOString().replace('T', ' ').slice(0, 19)}, ${name} is not inside dive ${d.dive}.`);
    }
    await videoClock.setClock({ videoSource: name, start: at.toISOString(), source: typed ? 'entered' : 'file-name', userId });
    const reread = await rereadUnder(did, [{ name, start: at, lengthMs }]);
    return { added: name, start: at.toISOString(), clockFrom: typed ? 'entered' : 'file-name', kept: false, reread };
}

// ---------------------------------------------------------------------------------- the dive video's motion (R19)

/**
 * How MARP reads a dive's video (A18-A25): its forward camera only -- the camera the motion fit
 * assumes -- at 10 frames a second and 640x360, streamed from Jellyfin at that size, one line of
 * one dive at a time (only the lines: the places to look are on them). Bump `version` when the
 * reading changes, so lines are read again on their dive's next processing.
 */
const VIDEO_READ = { fps: 10, camera: /fwd|forward/i, size: { maxWidth: 640, maxHeight: 360, maxStreamingBitrate: 1_500_000 }, identity: { name: 'MARP positional video' }, version: 'video-motion 3' };
// The queue is the table itself: a line waiting to be read is a 'queued' row, so a restart loses
// nothing but the line being read, which starts again (resumeVideoReads).
let pumping = false;
// The line being read now: its row and its worker, so a person can stop it (2026-12-23).
let reading = { readId: null, worker: null, stopped: false };

/** The dive's forward-camera recordings overlapping a stretch, with the part of each to read. */
async function recordingsOf(from, to) {
    const candidates = await q(`SELECT video_source, recorded_start FROM videos
                                 WHERE recorded_start <= :end AND recorded_start > :start::timestamptz - make_interval(hours => :hours)
                                 ORDER BY recorded_start`, { start: momentOf(from), end: momentOf(to), hours: VIDEO_LOOKBACK_HOURS });
    const out = [];
    for (const v of candidates.filter((x) => VIDEO_READ.camera.test(x.video_source))) {
        const { itemId } = await resolveVideo(v.video_source);
        const item = itemId ? await jellyfinRepository.getItem(itemId, VIDEO_READ.identity).catch(() => null) : null;
        const lengthS = item?.runtimeTicks ? Number(item.runtimeTicks) / 1e7 : null;
        if (!lengthS) continue;
        const start = v.recorded_start.getTime() / 1000 - 946684800;
        const a = Math.max(start, from); const b = Math.min(start + lengthS, to + 1);
        if (b - a < 5) continue;
        out.push({ name: v.video_source, itemId, start, from: a, to: b });
    }
    return out;
}

/** One stretch of a recording read in a worker thread: its frames, on the file-name clock. */
function readStretch({ url, seekS, durationS, startT }, onProgress) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const worker = new Worker(path.join(__dirname, 'positional-video-worker.js'),
            { workerData: { url, seekS, durationS, startT, fps: VIDEO_READ.fps, ffmpeg: FFMPEG_PATH } });
        reading.worker = worker;
        worker.on('message', (m) => {
            if (m.type === 'progress') onProgress?.(m.doneS);
            else if (m.type === 'done') { settled = true; resolve(m.frames); worker.terminate(); } else if (m.type === 'error') { settled = true; reject(new Error(m.message)); worker.terminate(); }
        });
        worker.on('error', (e) => { settled = true; reject(e); });
        // Ended from outside -- someone stopped the reading -- before it had finished.
        worker.on('exit', () => { if (!settled) reject(new Error('Stopped before it finished.')); });
    });
}

/**
 * Stop reading a cruise's video: its waiting lines are taken off the queue, and the line being
 * read, if it is the cruise's, is stopped where it is and kept as stopped. Nothing read is stored
 * from a stopped line; it is read again from its start when asked for again.
 *
 * @returns {Promise<{removed: number, stopped: (string|null)}>}
 */
async function stopVideoReads(projectId) {
    await project(projectId);
    const removed = await q(`DELETE FROM positional_video_reads r USING dives d WHERE d.id = r.dive_id AND d.project_id = :projectId AND r.status = 'queued' RETURNING r.id`, { projectId });
    const [now] = await q(`SELECT r.id, d.dive_number AS dive, r.line_label AS line FROM positional_video_reads r JOIN dives d ON d.id = r.dive_id
                            WHERE r.status = 'reading' AND d.project_id = :projectId`, { projectId });
    if (now && reading.readId === now.id) {
        reading.stopped = true;
        await reading.worker?.terminate();
    } else if (now) {
        // Being read by another server on this database: marked stopped; that server's read fails.
        await q(`UPDATE positional_video_reads SET status = 'failed', error = 'Stopped before it finished.', finished_at = NOW() WHERE id = :id RETURNING id`, { id: now.id });
    }
    return { removed: removed.length, stopped: now ? `dive ${now.dive} line ${now.line}` : null };
}

/**
 * A recording's clock offset found on another line already (A22): a straight line often has too
 * little turning to match on its own, so a recording matched anywhere is matched everywhere.
 */
async function knownOffset(name) {
    const rows = await q(`SELECT recordings FROM positional_video_reads WHERE status = 'done' AND recordings::text LIKE :like ORDER BY id DESC LIMIT 50`, { like: `%${name}%` });
    for (const r of rows) for (const x of r.recordings || []) if (x.name === name && x.match) return x.match.offsetS;
    return null;
}

/**
 * Read one line of a dive: each forward recording over it, its clock lined up with the compass
 * (on this line, or as found on another), and the motion stored per second on the OSD clock,
 * replacing what was stored for those seconds. Then the dive's places to look are worked out again.
 */
async function readLine(readId) {
    const set = (fields) => q(`UPDATE positional_video_reads SET ${Object.keys(fields).map((k) => `${k} = :${k}`).join(', ')} WHERE id = :readId RETURNING id`,
        { readId, ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v])) });
    const [row] = await q('SELECT * FROM positional_video_reads WHERE id = :readId', { readId });
    if (!row || row.status !== 'queued') return;
    const did = row.dive_id; const from = secondOf(row.from_utc); const to = secondOf(row.to_utc);
    reading = { readId, worker: null, stopped: false };
    try {
        await set({ status: 'reading', started_at: new Date(), progress: { doneS: 0, totalS: to - from + 1 } });
        const recs = await recordingsOf(from, to);
        if (!recs.length) { await set({ status: 'none', finished_at: new Date(), error: 'No forward-camera video over this line.' }); return; }
        const heading = new Map((await q('SELECT recorded_at, heading FROM position_samples WHERE dive_id = :did AND recorded_at BETWEEN :a AND :b',
            { did, a: momentOf(from - 5), b: momentOf(to + 5) })).map((r) => [secondOf(r.recorded_at), r.heading]));
        const total = recs.reduce((t, r) => t + (r.to - r.from), 0);
        let done = 0;
        const seconds = new Map();
        const info = [];
        for (const r of recs) {
            const url = await jellyfinRepository.buildTranscodeStreamUrl(r.itemId, VIDEO_READ.size, VIDEO_READ.identity);
            if (reading.stopped) throw new Error('Stopped before it finished.');
            const frames = await readStretch({ url, seekS: r.from - r.start, durationS: r.to - r.from, startT: r.from }, (doneS) => {
                set({ progress: { doneS: Math.round(done + doneS), totalS: Math.round(total) } }).catch(() => {});
            });
            const match = motion.clockOffset(frames, heading);
            const offsetS = match?.offsetS ?? (await knownOffset(r.name)) ?? 0;
            for (const [sec, v] of motion.perSecond(frames, offsetS)) {
                if (sec < from || sec > to) continue;
                if (!seconds.has(sec) || (seconds.get(sec).points ?? 0) < v.points) seconds.set(sec, v);
            }
            info.push({ name: r.name, itemId: r.itemId, offsetS, clock: match ? 'matched to the compass' : offsetS ? 'matched on another line' : 'file name', match });
            done += r.to - r.from;
        }
        if (reading.stopped) throw new Error('Stopped before it finished.');
        await sequelize.transaction(async (t) => {
            await run('DELETE FROM positional_video_motion WHERE dive_id = :did AND second BETWEEN :from AND :to', { did, from, to }, t);
            const rows = [...seconds].map(([second, v]) => ({ second, ...v }));
            const cols = [['dive_id', 'int'], ['second', 'int'], ['read_id', 'int'], ['yaw_dps', 'float8'], ['fwd_h', 'float8'], ['side_h', 'float8'], ['down_h', 'float8'], ['points', 'int'], ['fit_px', 'float8']];
            const val = (r, c) => ({ dive_id: did, second: r.second, read_id: readId, yaw_dps: r.yaw, fwd_h: r.fwd, side_h: r.side, down_h: r.down, points: r.points, fit_px: r.fitPx }[c]);
            for (let i = 0; i < rows.length; i += 5000) {
                const part = rows.slice(i, i + 5000);
                await sequelize.query(`INSERT INTO positional_video_motion (${cols.map(([c]) => c).join(', ')}) SELECT * FROM unnest(${cols.map(([, ty], k) => `$${k + 1}::${ty}[]`).join(', ')})`,
                    { bind: cols.map(([c]) => part.map((x) => val(x, c) ?? null)), transaction: t });
            }
        });
        await set({ status: 'done', finished_at: new Date(), recordings: info, progress: { doneS: Math.round(total), totalS: Math.round(total) }, error: null });
        // The places to look again, now with this line's video.
        const now = await currentRun(did).catch(() => null);
        if (now?.stages?.report) {
            const marks = await marksOfDive(did);
            await q(`UPDATE positional_runs SET stages = jsonb_set(stages, '{report,marks}', CAST(:marks AS jsonb)) WHERE id = :id RETURNING id`, { id: now.id, marks: JSON.stringify(marks) });
        }
    } catch (error) {
        await set({ status: 'failed', finished_at: new Date(), error: String(error.message || error).slice(0, 500) }).catch(() => {});
    }
}

/**
 * Queue lines to be read, one after another. `lines` are {diveId, label}; with `again`, lines
 * already read are read again; without it they are skipped. Returns how many were queued.
 *
 * Queueing is off in tests. Reading is off there too, and on a server started with
 * POSITIONAL_VIDEO_READ "off": that server still queues lines, and the one that reads takes them,
 * so two servers on one database never read the same line twice.
 */
const videoQueueOn = () => !process.env.JEST_WORKER_ID;
const videoReadingOn = () => videoQueueOn() && process.env.POSITIONAL_VIDEO_READ !== 'off';

/** Read the waiting lines, oldest first, one at a time, until none is left. */
async function pumpVideoReads() {
    if (pumping || !videoReadingOn()) return;
    pumping = true;
    try {
        for (;;) {
            // Lines a person asked for first, in the order asked; then the rest, oldest first.
            const [next] = await q(`SELECT id FROM positional_video_reads WHERE status = 'queued' AND line_label IS NOT NULL
                                    ORDER BY asked_at IS NULL, asked_at, id LIMIT 1`);
            if (!next) break;
            await readLine(next.id);
        }
    } finally { pumping = false; }
}

/**
 * When MARP starts: a line that was being read when it stopped goes back in the queue (it starts
 * again from its beginning), and every line that was waiting is still waiting. Then they are read.
 * Returns how many lines are waiting.
 */
async function resumeVideoReads() {
    if (!videoReadingOn()) return 0;
    await q(`UPDATE positional_video_reads SET status = 'queued', started_at = NULL, progress = '{}' WHERE status = 'reading' AND line_label IS NOT NULL RETURNING id`);
    // Readings from before they went line by line have no line to resume: they are kept as they were.
    await q(`UPDATE positional_video_reads SET status = 'failed', error = 'Read before line-by-line reading', finished_at = NOW() WHERE status IN ('queued', 'reading') AND line_label IS NULL RETURNING id`);
    const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM positional_video_reads WHERE status = 'queued'`);
    pumpVideoReads().catch(() => {});
    return n;
}

async function queueLines(lines, { again = false, asked = false } = {}) {
    if (!videoQueueOn()) return asked ? { queued: 0, moved: 0, reading: 0 } : 0;
    let n = 0; let moved = 0; let reading = 0;
    for (const { diveId: did, label } of lines) {
        const [l] = await q(`SELECT start_utc, end_utc FROM transects WHERE dive_id = :did AND label = :label AND kind = 'survey' AND start_utc IS NOT NULL AND end_utc IS NOT NULL`, { did, label });
        if (!l) continue;
        const [last] = await q(`SELECT id, status, code_version FROM positional_video_reads WHERE dive_id = :did AND line_label = :label ORDER BY id DESC LIMIT 1`, { did, label });
        if (last?.status === 'reading') { reading += 1; continue; }
        // Already waiting: asked for now, so it goes to the front.
        if (last?.status === 'queued') {
            if (asked) { await q('UPDATE positional_video_reads SET asked_at = NOW() WHERE id = :id', { id: last.id }); moved += 1; }
            continue;
        }
        if (!again && last && last.code_version === VIDEO_READ.version && ['done', 'none'].includes(last.status)) continue;
        await q(`INSERT INTO positional_video_reads (dive_id, line_label, from_utc, to_utc, status, code_version, asked_at) VALUES (:did, :label, :a, :b, 'queued', :v, :asked) RETURNING id`,
            { did, label, a: l.start_utc, b: l.end_utc, v: VIDEO_READ.version, asked: asked ? new Date() : null });
        n += 1;
    }
    pumpVideoReads().catch(() => {});
    return asked ? { queued: n, moved, reading } : n;
}

/** Queue every line of some dives (a dive, or every dive of a cruise). */
async function queueDives(diveIds, options = {}) {
    if (!diveIds.length) return 0;
    const lines = await q(`SELECT dive_id AS "diveId", label FROM transects WHERE dive_id IN (:diveIds) AND kind = 'survey' AND start_utc IS NOT NULL AND end_utc IS NOT NULL
                            ORDER BY start_utc`, { diveIds });
    return queueLines(lines, options);
}

/** Processing a dive reads its unread lines in the background (A19): nothing anyone has to start. */
const queueVideoRead = (did) => queueDives([did]);

/**
 * Where reading the video stands for a cruise: per dive, every line's latest reading with its
 * progress, and the dive's total.
 */
async function videoOf(projectId) {
    await project(projectId);
    const lines = await q(`SELECT x.dive_id AS "diveId", d.dive_number AS dive, x.label, x.start_utc AS start, x.end_utc AS "end"
                             FROM transects x JOIN dives d ON d.id = x.dive_id
                            WHERE d.project_id = :projectId AND x.kind = 'survey' AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL ORDER BY x.start_utc`, { projectId });
    const reads = await q(`SELECT DISTINCT ON (r.dive_id, r.line_label) r.id, r.dive_id AS "diveId", r.line_label AS label, r.status, r.progress, r.recordings, r.error, r.code_version AS version
                             FROM positional_video_reads r JOIN dives d ON d.id = r.dive_id WHERE d.project_id = :projectId AND r.line_label IS NOT NULL
                            ORDER BY r.dive_id, r.line_label, r.id DESC`, { projectId });
    const byKey = new Map(reads.map((r) => [`${r.diveId}|${r.label}`, r]));
    const dives = new Map();
    for (const l of lines) {
        const r = byKey.get(`${l.diveId}|${l.label}`) || null;
        const totalS = Math.max(1, Math.round((l.end - l.start) / 1000) + 1);
        const doneS = !r ? 0 : r.status === 'done' || r.status === 'none' ? totalS : Math.min(totalS, r.progress?.doneS || 0);
        if (!dives.has(l.diveId)) dives.set(l.diveId, { diveId: l.diveId, dive: l.dive, lines: [] });
        dives.get(l.diveId).lines.push({ label: l.label, status: r?.status || 'not read', current: !r || r.version === VIDEO_READ.version, doneS, totalS, error: r?.error || null,
            clock: r?.recordings?.map((x) => x.clock) || [] });
    }
    for (const d of dives.values()) {
        d.totalS = d.lines.reduce((t, l) => t + l.totalS, 0);
        d.doneS = d.lines.reduce((t, l) => t + l.doneS, 0);
        d.reading = d.lines.some((l) => l.status === 'reading' || l.status === 'queued');
    }
    return { dives: [...dives.values()], reading: reads.some((r) => r.status === 'reading' || r.status === 'queued'), reader: await videoReader(projectId) };
}

/**
 * What the video reader is doing, across every cruise: the line it is reading now and how far,
 * and how many lines wait -- in all, for this cruise, and asked for by someone.
 */
async function videoReader(projectId) {
    const [now] = await q(`SELECT r.line_label AS line, r.progress, r.started_at AS "startedAt", d.id AS "diveId", d.dive_number AS dive, d.project_id AS "projectId", p.name AS project
                             FROM positional_video_reads r JOIN dives d ON d.id = r.dive_id JOIN projects p ON p.project_id = d.project_id
                            WHERE r.status = 'reading' AND r.line_label IS NOT NULL ORDER BY r.started_at DESC LIMIT 1`);
    const [w] = await q(`SELECT COUNT(*)::int AS waiting, COUNT(*) FILTER (WHERE d.project_id = :projectId)::int AS here, COUNT(*) FILTER (WHERE r.asked_at IS NOT NULL)::int AS asked
                           FROM positional_video_reads r JOIN dives d ON d.id = r.dive_id WHERE r.status = 'queued' AND r.line_label IS NOT NULL`, { projectId });
    const pct = now?.progress?.totalS ? Math.round((100 * (now.progress.doneS || 0)) / now.progress.totalS) : null;
    return { on: videoReadingOn(), now: now ? { project: now.project, here: now.projectId === projectId, diveId: now.diveId, dive: now.dive, line: now.line, pct, startedAt: now.startedAt } : null, ...w };
}

/** Where the dive's video reading stands, for the cleaning map. */
async function videoReadOf(did) {
    const rows = await q(`SELECT DISTINCT ON (line_label) line_label, status, progress FROM positional_video_reads WHERE dive_id = :did AND line_label IS NOT NULL ORDER BY line_label, id DESC`, { did });
    if (!rows.length) return null;
    const reading = rows.filter((r) => ['reading', 'queued'].includes(r.status)).length;
    const done = rows.filter((r) => ['done', 'none'].includes(r.status)).length;
    return { status: reading ? 'reading' : rows.some((r) => r.status === 'failed') ? 'failed' : 'done', lines: rows.length, done, reading };
}

/** For each dive of a cruise with cleaning in force: how many decisions need another look. */
async function cleaningOverview(projectId) {
    await project(projectId);
    const dives = await q(`SELECT DISTINCT c.dive_id AS id FROM cleaning_decisions c JOIN dives d ON d.id = c.dive_id
                            WHERE d.project_id = :projectId AND c.withdrawn_at IS NULL`, { projectId });
    const out = [];
    for (const { id: did } of dives) {
        const [now] = await q(`SELECT * FROM positional_runs WHERE dive_id = :did AND status = 'succeeded' ORDER BY started_at DESC, id DESC LIMIT 1`, { did });
        if (!now) continue;
        out.push({ diveId: did, flagged: (await decisionsOf(did, now)).filter((x) => x.changed.length).length });
    }
    // Each dive marked cleaned: who, when, its note, and whether an earlier step changed since.
    const all = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    const marks = await cleanedMarks(all.map((d) => d.id));
    for (const [diveId, cleaned] of marks) {
        const row = out.find((x) => x.diveId === diveId);
        if (row) row.cleaned = cleaned; else out.push({ diveId, flagged: 0, cleaned });
    }
    return out;
}

/** Somebody looked again after an earlier step changed, and the decision still stands. */
async function checkCleaning(did, decisionId, userId) {
    const now = await currentRun(did);
    const [row] = await q(`UPDATE cleaning_decisions SET checked_on_run_id = :runId, checked_by_user_id = :userId, checked_at = NOW()
                            WHERE id = :decisionId AND dive_id = :did AND withdrawn_at IS NULL RETURNING id`,
    { decisionId, did, userId, runId: now.id });
    if (!row) throw new StepError('There is no such cleaning in force on this dive.', 404);
    return { checked: decisionId, runId: now.id };
}

/** The dive's QA/QC findings, from its current positions. */
async function qa(did) {
    const [d] = await q(`SELECT d.id, d.start_utc AS start, s.vehicle_id AS "vehicleId" FROM dives d LEFT JOIN positional_setups s ON s.project_id = d.project_id WHERE d.id = :did`, { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    const sensors = Object.keys(SENSOR_RANGES);
    const samples = await q(`SELECT recorded_at, easting AS x, northing AS y, depth_m, forward_range_m, ${sensors.join(', ')} FROM position_samples WHERE dive_id = :did ORDER BY recorded_at`, { did });
    if (!samples.length) return { findings: [], message: 'This dive has no positions yet.' };
    const [version] = d.vehicleId ? await q(`SELECT width_midscreen, width_bottomscreen FROM vehicle_versions WHERE vehicle_id = :v AND (effective_from IS NULL OR effective_from <= :day)
                                              ORDER BY effective_from DESC NULLS LAST LIMIT 1`, { v: d.vehicleId, day: d.start || samples[0].recorded_at }) : [];
    if (!d.vehicleId) throw new StepError('Set the project up first: choose the ROV and the UTM zone.');
    const constants = version || null;
    const rows = samples.map((s) => ({ second: secondOf(s.recorded_at), x: s.x, y: s.y, depth_m: s.depth_m, forward_range_m: s.forward_range_m,
        ...Object.fromEntries(sensors.map((c) => [c, s[c]])) }));
    const lines = (await q(`SELECT t.label, t.start_utc, t.end_utc, s.code AS site FROM transects t LEFT JOIN sites s ON s.id = t.site_id
                            WHERE t.dive_id = :did AND t.kind = 'survey' AND t.start_utc IS NOT NULL ORDER BY t.start_utc`, { did }))
        .map((l) => ({ label: l.label, start: secondOf(l.start_utc), end: secondOf(l.end_utc), site: l.site ?? null }));
    // The same check numbers as the Process page: the manual's, or the cruise's or dive's own.
    const [pd] = await q('SELECT project_id FROM dives WHERE id = :did', { did });
    const limits = checkLimitsOf(await settingsOf(pd.project_id), did);
    const described = sensorsLib.inForce(await sensorsOfProject(pd.project_id), d.start || samples[0].recorded_at);
    const findings = checkDive({ rows, derived: derive(rows, constants), lines, version: constants, settings: { ...describedRanges(described), ...limits } });
    if (described.size) {
        const [span] = await q('SELECT extract(epoch FROM end_utc - start_utc)::float8 AS seconds FROM dives WHERE id = :did', { did });
        findings.push(...sensorsLib.checkSensors({ sensors: described, values: await sensorValues(did, described), limits, seconds: span.seconds,
            counts: new Map((await q('SELECT key, received, longest_gap_s FROM dive_sensor_counts WHERE dive_id = :did', { did })).map((c) => [c.key, c])),
            checkedElsewhere: new Set([...described.values()].filter((s) => SENSOR_RANGES[s.marp_reading]).map((s) => s.key)) }));
    }
    // Forward-camera video over each line: without it the models and the video reader have nothing to
    // run on (2026-12-24: two CAMPA 2026-A lines fell in gaps between recordings). Asks the video server.
    try {
        for (const l of (await recordingsOfDive(did)).lines) {
            const pct = Math.round(l.covered * 100);
            findings.push({ scope: `line ${l.label}`, line: l.label, check: 'video over the line', status: pct >= 100 ? 'ok' : 'warning', data: { coveredPct: pct },
                message: pct >= 100 ? 'Forward-camera video covers the whole line.' : pct === 0 ? 'No forward-camera video on the video server covers this line.'
                    : `Forward-camera video covers ${pct}% of this line.` });
        }
    } catch (error) {
        findings.push({ scope: 'dive', check: 'video over the line', status: 'info', message: `The video server could not be asked which lines have video: ${error.message}` });
    }
    findings.push(...gapFindings(await gapsOfDive(did), lines, await segmentsOf(did)));
    // The cruise's own saved checks (R8a): each expects no rows on the dive.
    findings.push(...await savedChecksOn(pd.project_id, did));
    // The ROV's own logs (2026-12-23): errors it logged during the dive, and seconds its power read 0.
    const [dv] = await q('SELECT start_utc, end_utc FROM dives WHERE id = :did', { did });
    const errs = [...(await errorsOfDive(did))].filter(([s]) => dv.start_utc && s >= secondOf(dv.start_utc) && s <= secondOf(dv.end_utc));
    if (errs.length) {
        findings.push({ scope: 'dive', check: 'ROV errors', status: 'warning',
            message: `${errs.length} error${errs.length === 1 ? '' : 's'} logged by the ROV during the dive (first at ${new Date((errs[0][0] + 946684800) * 1000).toISOString().slice(11, 19)} UTC: ${errs[0][1]}).` });
    }
    const [pw] = await q(`SELECT COUNT(power_v)::int AS n, COUNT(*) FILTER (WHERE power_v = 0)::int AS zero, MIN(power_v) AS lo, MAX(power_v) AS hi
                           FROM position_samples WHERE dive_id = :did`, { did });
    if (pw?.n) {
        findings.push({ scope: 'dive', check: 'power', status: pw.zero ? 'warning' : 'info',
            message: pw.zero ? `The power read 0 for ${pw.zero} second${pw.zero === 1 ? '' : 's'} of the dive (lowest ${pw.lo}, highest ${pw.hi}).`
                : `Power between ${pw.lo} and ${pw.hi} V through the dive.` });
    }
    // Places to look (R19), as the latest run found them: one line for the dive, the list is on its map.
    const [lr] = await q(`SELECT stages FROM positional_runs WHERE dive_id = :did AND status = 'succeeded' ORDER BY started_at DESC, id DESC LIMIT 1`, { did });
    const mc = lr?.stages?.report?.marks?.counts;
    if (mc) {
        const n = (mc.track || 0) + (mc.video || 0);
        findings.push({ scope: 'dive', check: 'places to look', status: n ? 'warning' : 'ok',
            message: n ? `${n} place${n === 1 ? '' : 's'} to look at on the map${mc.video ? ` (${mc.video} from the video)` : ''}${mc.bottom ? `; the altimeter lost the bottom ${mc.bottom} time${mc.bottom === 1 ? '' : 's'}` : ''}.`
                : `No places to look${mc.bottom ? `; the altimeter lost the bottom ${mc.bottom} time${mc.bottom === 1 ? '' : 's'}` : ''}.` });
    }
    // Cleaning made before an earlier step changed needs another look (R12).
    const [now] = await q(`SELECT * FROM positional_runs WHERE dive_id = :did AND status = 'succeeded' ORDER BY started_at DESC, id DESC LIMIT 1`, { did });
    if (now) {
        for (const c of (await decisionsOf(did, now)).filter((x) => x.changed.length)) {
            const where = c.lines.length ? `line${c.lines.length === 1 ? '' : 's'} ${c.lines.join(', ')}` : 'this dive';
            findings.push({ status: 'warning', scope: c.lines.length === 1 ? `line ${c.lines[0]}` : 'dive', line: c.lines.length === 1 ? c.lines[0] : undefined, check: 'cleaning',
                message: `Cleaning on ${where} needs another look: ${c.changed.join(', and ')} after it was made. Check it on the cleaning map; undo it, or mark it still right.` });
        }
    }
    return { findings };
}

/** Every dive's QA/QC findings for a whole cruise, so nobody has to open dives one at a time. */
async function qaProject(projectId) {
    await project(projectId);
    const dives = await q(`SELECT d.id, d.dive_number AS dive, EXISTS (SELECT 1 FROM position_samples p WHERE p.dive_id = d.id) AS has
                             FROM dives d WHERE d.project_id = :projectId
                            ORDER BY CASE WHEN d.dive_number ~ '^[0-9]+$' THEN d.dive_number::int END, d.dive_number`, { projectId });
    const out = [];
    for (const d of dives) {
        if (!d.has) { out.push({ diveId: d.id, dive: d.dive, findings: [], message: 'No positions yet.' }); continue; }
        try { out.push({ diveId: d.id, dive: d.dive, ...(await qa(d.id)) }); }
        catch (error) { if (!(error instanceof StepError)) throw error; out.push({ diveId: d.id, dive: d.dive, findings: [], message: error.message }); }
    }
    return out;
}

module.exports = {
    stopVideoReads,
    runProgress,
    qaProject,
    StepError, overview, vehicles, saveSetup, importTable, saveRow, deleteRow, addFile, sample, defaultLayout,
    saveLayout, layouts, readFiles, addCorrection, withdrawCorrection, stepsOf, addStep, editStep, withdrawStep, stepChanges, processDive, qa,
    cleaningView, cleaningOverview, rawFixes, videoAt, previewCleaning, addCleaning, withdrawCleaning, checkCleaning, markCleaned, unmarkCleaned, secondDetail, shipTrack, fileLines, processView, reviewStage, settingsOf, addSetting, withdrawSetting,
    queriesView, runQuery, previewFix, saveDesign, withdrawQuery, moveStep, marksOfDive, queueVideoRead, videoReadOf, queueLines, queueDives, videoOf, resumeVideoReads, shapesOf, previewRead, formulaCheck, sensorsFor, zoneHints, fixesChanged,
    gapMarks, gapsOfDive, eventsOfDive, startFromBridge, diveSetup, sensorsOfProject,
    findRecordings, recordingsOfDive, searchRecordings, addRecording, coveredShare, linkSessions,
};
