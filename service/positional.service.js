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
const { readFile } = require('./positional-read.service');
const { numberedFields, layoutFromHeaderConfig, DEFAULT_HEADER_CONFIG, layoutProblems } = require('./positional-read');
const { parseTable } = require('./positional-tables');
const { processDive: runDive, applyCleaning, withLatLon, secondOf, momentOf, DEFAULTS } = require('./positional-process');
const { derive } = require('./positional-derived');
const { checkDive } = require('./positional-qa');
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
        `SELECT d.id, d.dive_number AS dive, d.start_utc AS start, d.end_utc AS "end", d.notes,
                (SELECT COUNT(*)::int FROM position_samples ps WHERE ps.dive_id = d.id) AS seconds,
                (SELECT COUNT(*)::int FROM position_samples ps WHERE ps.dive_id = d.id AND ps.run_id IS NULL) AS "importedSeconds",
                (SELECT row_to_json(r) FROM (SELECT id, source, status, error, started_at AS "startedAt", finished_at AS "finishedAt", reason
                   FROM positional_runs WHERE dive_id = d.id ORDER BY started_at DESC LIMIT 1) r) AS "lastRun",
                (SELECT COUNT(*)::int FROM cleaning_decisions c WHERE c.dive_id = d.id AND c.withdrawn_at IS NULL) AS cleanings
           FROM dives d WHERE d.project_id = :projectId
          ORDER BY CASE WHEN d.dive_number ~ '^[0-9]+$' THEN d.dive_number::int END, d.dive_number`, { projectId });
    const lines = await q(
        `SELECT x.id, d.dive_number AS dive, x.label AS line, x.start_utc AS start, x.end_utc AS "end", x.notes, x.do_not_process AS "doNotProcess"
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
    const corrections = await q(
        `SELECT c.id, c.kind, c.time_offset_seconds AS "timeOffsetSeconds", c.reason, c.raw_file_id AS "fileId", f.file_name AS "fileName",
                c.dive_id AS "diveId", d.dive_number AS dive, c.created_at AS "createdAt", c.withdrawn_at AS "withdrawnAt", c.withdrawn_reason AS "withdrawnReason"
           FROM corrections c LEFT JOIN raw_files f ON f.id = c.raw_file_id LEFT JOIN dives d ON d.id = c.dive_id
          WHERE c.project_id = :projectId ORDER BY c.created_at`, { projectId });
    return { project: p, setup: setup ?? null, imported: await hasImportedPositions(projectId, true), dives, lines, stops, files, corrections };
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
        'mid', vv.width_midscreen, 'bottom', vv.width_bottomscreen) ORDER BY vv.effective_from NULLS FIRST)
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
async function importTable(projectId, kind, text) {
    await project(projectId);
    const { rows, problems } = parseTable(kind, text);
    if (problems.length) return { saved: 0, problems };
    const [setup] = await q('SELECT vehicle_id FROM positional_setups WHERE project_id = :projectId', { projectId });
    const vehicleId = setup?.vehicle_id ?? null;
    const missing = [];
    await sequelize.transaction(async (t) => {
        for (const r of rows) {
            if (kind === 'dives') {
                const id = await diveId(projectId, r.dive, t, true, vehicleId);
                await run('UPDATE dives SET start_utc = :start, end_utc = :end, notes = COALESCE(:notes, notes) WHERE id = :id', { id, ...r }, t);
                continue;
            }
            const did = await diveId(projectId, r.dive, t, kind === 'lines', vehicleId);
            if (!did) { missing.push(`dive ${r.dive}`); continue; }
            if (kind === 'lines') {
                await run(`INSERT INTO transects (dive_id, label, kind, start_utc, end_utc, do_not_process, notes)
                           VALUES (:did, :line, 'survey', :start, :end, :dnp, :notes)
                           ON CONFLICT (dive_id, kind, label) DO UPDATE SET start_utc = EXCLUDED.start_utc, end_utc = EXCLUDED.end_utc,
                              do_not_process = EXCLUDED.do_not_process, notes = COALESCE(EXCLUDED.notes, transects.notes)`,
                { did, line: r.line, start: r.start, end: r.end, dnp: r.doNotProcess, notes: r.notes }, t);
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
    return { saved: rows.length, problems: [] };
}

/**
 * One row typed or edited on the page: the same reading of dates and times as a pasted table. A new
 * row is added; an existing one (by id) is changed in place, so a dive keeps its positions.
 */
async function saveRow(projectId, kind, row, id = null) {
    const header = { dives: 'Dive,BDate,BTC,EDate,ETC,Notes', lines: 'Dive,Line,BDate,BTC,EDate,ETC,Do Not Process,Notes', stops: 'Dive,Line,Type,BDate,BTC,EDate,ETC,Notes' }[kind];
    if (!header) throw new StepError('A row is a dive, a line or a stop.');
    const cells = { dives: [row.dive, row.startDate, row.startTime, row.endDate, row.endTime, row.notes],
        lines: [row.dive, row.line, row.startDate, row.startTime, row.endDate, row.endTime, row.doNotProcess ? 1 : 0, row.notes],
        stops: [row.dive, row.line, row.type, row.startDate, row.startTime, row.endDate, row.endTime, row.notes] }[kind];
    const text = `${header}\n${cells.map(csvCell).join(',')}`;
    if (!id) return importTable(projectId, kind, text);
    const { rows, problems } = parseTable(kind, text);
    if (problems.length) return { saved: 0, problems: problems.map((p) => p.replace(/^Row 2: /, '')) };
    const [r] = rows;
    if (kind === 'dives') {
        const [hit] = await q(`UPDATE dives SET dive_number = :dive, start_utc = :start, end_utc = :end, notes = :notes
                                WHERE id = :id AND project_id = :projectId RETURNING id`, { id, projectId, ...r });
        if (!hit) throw new StepError('There is no such dive in this project.', 404);
    } else if (kind === 'lines') {
        const did = await diveId(projectId, r.dive);
        if (!did) throw new StepError(`Dive ${r.dive} is not in the project; add it first.`);
        const [hit] = await q(`UPDATE transects x SET dive_id = :did, label = :line, start_utc = :start, end_utc = :end, do_not_process = :dnp, notes = :notes
                                FROM dives d WHERE x.id = :id AND d.id = x.dive_id AND d.project_id = :projectId RETURNING x.id`,
        { id, projectId, did, line: r.line, start: r.start, end: r.end, dnp: r.doNotProcess, notes: r.notes });
        if (!hit) throw new StepError('There is no such line in this project.', 404);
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
    return { saved: 1, problems: [] };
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
function guessKind(name) {
    if (/\.out$/i.test(name)) return 'sm';
    if (/\.raw$/i.test(name)) return 'hypack';
    return 'osd';
}

async function addFile(projectId, { name, buffer, kind }, userId) {
    await project(projectId);
    const sha256 = require('crypto').createHash('sha256').update(buffer).digest('hex');
    const k = kind || guessKind(name);
    if (!['osd', 'sm', 'hypack'].includes(k)) throw new StepError('A file is OSD, SM or Hypack raw.');
    const [dupe] = await q('SELECT id, file_name FROM raw_files WHERE project_id = :projectId AND sha256 = :sha256', { projectId, sha256 });
    if (dupe) return { id: dupe.id, duplicate: true, message: `${name} is the same file as ${dupe.file_name}, already uploaded.` };
    const [row] = await q(`INSERT INTO raw_files (project_id, kind, file_name, sha256, size_bytes, uploaded_by_user_id)
                           VALUES (:projectId, :k, :name, :sha256, :size, :userId) RETURNING id`, { projectId, k, name, sha256, size: buffer.length, userId });
    const kept = await storage.keep(projectId, row.id, name, buffer);
    await run('UPDATE raw_files SET storage_key = :key WHERE id = :id', { key: kept.storageKey, id: row.id });
    const rotation = await storage.rotate();
    return { id: row.id, kind: k, backedUp: kept.backedUp, backupProblem: kept.backupProblem, rotation };
}

async function fileText(fileId) {
    const [f] = await q('SELECT id, project_id, kind, file_name, storage_key FROM raw_files WHERE id = :fileId', { fileId });
    if (!f) throw new StepError('There is no such file.', 404);
    const buf = await storage.read(f.storage_key);
    if (!buf) throw new StepError(`${f.file_name} is no longer in rotating storage. Upload it again from the backup to read it.`);
    return { file: f, text: buf.toString('latin1') };
}

/** The first data lines of a file, with fields numbered, for the mapping screen. */
async function sample(fileId) {
    const { file, text } = await fileText(fileId);
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (file.kind === 'hypack') {
        const pos = lines.filter((l) => /^POS \d+ /.test(l)).slice(0, 4);
        const msg = lines.filter((l) => /^MSG \d+ \S+ \$PDOEC/.test(l)).slice(0, 2);
        return { kind: file.kind, lines: [...pos, ...msg], devices: lines.filter((l) => l.startsWith('DEV ')),
            osdFields: msg[0] ? numberedFields(msg[0].replace(/^MSG \d+ \S+ /, ''), 'comma') : [] };
    }
    const separator = file.kind === 'osd' ? 'comma' : 'spaces';
    const data = file.kind === 'osd' ? lines.filter((l) => l.startsWith('$PDOEC')) : lines;
    return { kind: file.kind, separator, lines: data.slice(0, 5), fields: data[0] ? numberedFields(data[0], separator) : [] };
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

// ---------------------------------------------------------------------------------- corrections

async function addCorrection(projectId, { fileId = null, diveId: did = null, timeOffsetSeconds, reason }, userId) {
    await project(projectId);
    if (!fileId && !did) throw new StepError('Say which file or dive the correction is for.');
    if (!Number.isFinite(timeOffsetSeconds) || timeOffsetSeconds === 0) throw new StepError('Give the clock shift in seconds, for example -3600 for an hour behind.');
    if (!String(reason ?? '').trim()) throw new StepError('Say why: the reason is part of the record.');
    const [row] = await q(`INSERT INTO corrections (project_id, raw_file_id, dive_id, kind, time_offset_seconds, reason, created_by_user_id)
                           VALUES (:projectId, :fileId, :did, 'time_offset', :timeOffsetSeconds, :reason, :userId) RETURNING id`,
    { projectId, fileId, did, timeOffsetSeconds, reason: String(reason).trim(), userId });
    return { id: row.id };
}

async function withdrawCorrection(projectId, id, reason, userId) {
    if (!String(reason ?? '').trim()) throw new StepError('Say why the correction is withdrawn.');
    const [row] = await q(`UPDATE corrections SET withdrawn_at = NOW(), withdrawn_by_user_id = :userId, withdrawn_reason = :reason
                            WHERE id = :id AND project_id = :projectId AND withdrawn_at IS NULL RETURNING id`, { id, projectId, userId, reason: String(reason).trim() });
    if (!row) throw new StepError('There is no such correction in force.', 404);
    return { withdrawn: id };
}

// ---------------------------------------------------------------------------------- processing

/**
 * Process one dive: its readings, with the corrections in force, through 5.8's steps; its cleaning
 * decisions applied; latitude and longitude added. The dive's positions are replaced by the result
 * and the run is recorded with everything it used.
 *
 * @param {number} did - The dive.
 * @param {{source?: 'sm_osd'|'hypack', reason?: string}} options
 */
async function processDive(did, { source = 'sm_osd', reason = null } = {}, userId = null) {
    const [d] = await q(`SELECT d.id, d.project_id AS "projectId", d.dive_number AS dive, d.start_utc AS start, d.end_utc AS "end",
                                s.vehicle_id AS "vehicleId", s.utm_zone AS "utmZone"
                           FROM dives d LEFT JOIN positional_setups s ON s.project_id = d.project_id WHERE d.id = :did`, { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    if (!d.vehicleId) throw new StepError('Set the project up first: choose the ROV and the UTM zone.');
    if (!d.start || !d.end) throw new StepError(`Dive ${d.dive} has no start or end time in the dive table.`);
    if (await hasImportedPositions(did)) throw new StepError(`Dive ${d.dive} already has positions from an import; MARP does not process it again.`);
    if (!['sm_osd', 'hypack'].includes(source)) throw new StepError('The source is SM and OSD, or Hypack raw.');

    const [version] = await q(`SELECT id, width_midscreen, width_bottomscreen FROM vehicle_versions
                                WHERE vehicle_id = :v AND (effective_from IS NULL OR effective_from <= :day)
                                ORDER BY effective_from DESC NULLS LAST LIMIT 1`, { v: d.vehicleId, day: d.start });
    const corrections = await q(`SELECT id, raw_file_id, dive_id, time_offset_seconds FROM corrections
                                  WHERE project_id = :p AND withdrawn_at IS NULL AND kind = 'time_offset'`, { p: d.projectId });
    const shiftFor = (fileId) => corrections.filter((c) => c.raw_file_id === fileId || c.dive_id === did).reduce((t, c) => t + c.time_offset_seconds, 0);

    // Readings near the window, with each file's correction applied; processing crops exactly.
    const margin = Math.max(3600, ...corrections.map((c) => Math.abs(c.time_offset_seconds))) * 1000;
    const readings = await q(
        `SELECT r.*, f.kind AS file_kind FROM raw_readings r JOIN raw_files f ON f.id = r.raw_file_id
          WHERE f.project_id = :p AND r.stamped_at BETWEEN :from AND :to`,
        { p: d.projectId, from: new Date(d.start.getTime() - margin), to: new Date(d.end.getTime() + margin) });
    const shifted = readings.map((r) => ({ ...r, stamped_at: new Date(r.stamped_at.getTime() + shiftFor(r.raw_file_id) * 1000) }));
    const positionKinds = source === 'hypack' ? ['hypack'] : ['sm'];
    const sensorKinds = source === 'hypack' ? ['hypack', 'osd'] : ['osd'];
    const positions = shifted.filter((r) => r.reading_kind === 'position' && positionKinds.includes(r.file_kind));
    const sensors = shifted.filter((r) => r.reading_kind === 'sensors' && sensorKinds.includes(r.file_kind));
    if (!positions.length) throw new StepError(`There are no ${source === 'hypack' ? 'Hypack raw' : 'SM'} positions inside dive ${d.dive}'s times. Check the files are read and any clock correction.`);

    const cleaning = await q('SELECT id, start_utc, end_utc FROM cleaning_decisions WHERE dive_id = :did AND withdrawn_at IS NULL', { did });
    const settings = { ...DEFAULTS, utmZone: d.utmZone };
    const window = { start: secondOf(d.start), end: secondOf(d.end) };

    return sequelize.transaction(async (t) => {
        const [runRow] = await q(`INSERT INTO positional_runs (dive_id, source, vehicle_version_id, settings, code_version, corrections_applied, cleaning_applied, reason, started_by_user_id)
                                  VALUES (:did, :source, :version, :settings, :code, :corr, :clean, :reason, :userId) RETURNING id`,
        { did, source, version: version?.id ?? null, settings: JSON.stringify(settings), code: CODE_VERSION,
            corr: JSON.stringify(corrections.filter((c) => c.dive_id === did || positions.concat(sensors).some((r) => r.raw_file_id === c.raw_file_id)).map((c) => c.id)),
            clean: JSON.stringify(cleaning.map((c) => c.id)), reason, userId }, t);
        let track = runDive({ positions, sensors, window, settings });
        if (cleaning.length) track = applyCleaning(track, cleaning.map((c) => ({ start: secondOf(c.start_utc), end: secondOf(c.end_utc) })));
        withLatLon(track, d.utmZone);
        await run('DELETE FROM position_samples WHERE dive_id = :did', { did }, t);
        const cols = [['dive_id', 'int'], ['recorded_at', 'timestamptz'], ['latitude', 'float8'], ['longitude', 'float8'], ['utm_zone', 'int2'],
            ['easting', 'float8'], ['northing', 'float8'], ['easting_raw', 'float8'], ['northing_raw', 'float8'], ['depth_m', 'float8'],
            ['heading', 'float8'], ['pitch', 'float8'], ['roll', 'float8'], ['camera_tilt', 'float8'], ['altitude_m', 'float8'],
            ['forward_range_m', 'float8'], ['temperature', 'float8'], ['conductivity', 'float8'], ['total_dissolved_solids', 'float8'],
            ['salinity', 'float8'], ['specific_gravity', 'float8'], ['dissolved_oxygen', 'float8'], ['o2_saturation', 'float8'],
            ['run_id', 'int'], ['origin', 'text']];
        const rows = [...track].map(([s, r]) => ({ ...r, dive_id: did, recorded_at: momentOf(s), utm_zone: d.utmZone, easting: r.x, northing: r.y,
            easting_raw: r.x_raw, northing_raw: r.y_raw, run_id: runRow.id }));
        for (let i = 0; i < rows.length; i += 5000) {
            const part = rows.slice(i, i + 5000);
            await sequelize.query(`INSERT INTO position_samples (${cols.map(([c]) => c).join(', ')})
                                   SELECT * FROM unnest(${cols.map(([, ty], k) => `$${k + 1}::${ty}[]`).join(', ')})`,
            { bind: cols.map(([c]) => part.map((r) => r[c] ?? null)), transaction: t });
        }
        await run(`UPDATE positional_runs SET status = 'succeeded', finished_at = NOW() WHERE id = :id`, { id: runRow.id }, t);
        return { runId: runRow.id, seconds: rows.length, filled: rows.filter((r) => r.origin === 'filled').length, cleaned: rows.filter((r) => r.origin === 'cleaned').length };
    });
}

/** The dive's QA/QC findings, from its current positions. */
async function qa(did) {
    const [d] = await q(`SELECT d.id, d.start_utc AS start, s.vehicle_id AS "vehicleId" FROM dives d LEFT JOIN positional_setups s ON s.project_id = d.project_id WHERE d.id = :did`, { did });
    if (!d) throw new StepError('There is no such dive.', 404);
    const samples = await q(`SELECT recorded_at, easting AS x, northing AS y, depth_m, forward_range_m FROM position_samples WHERE dive_id = :did ORDER BY recorded_at`, { did });
    if (!samples.length) return { findings: [], message: 'This dive has no positions yet.' };
    const [version] = d.vehicleId ? await q(`SELECT width_midscreen, width_bottomscreen FROM vehicle_versions WHERE vehicle_id = :v AND (effective_from IS NULL OR effective_from <= :day)
                                              ORDER BY effective_from DESC NULLS LAST LIMIT 1`, { v: d.vehicleId, day: d.start || samples[0].recorded_at }) : [];
    if (!version) throw new StepError('The project has no ROV with screen-width constants for this dive\'s date. Set the project up first.');
    const constants = version;
    const rows = samples.map((s) => ({ second: secondOf(s.recorded_at), x: s.x, y: s.y, depth_m: s.depth_m, forward_range_m: s.forward_range_m }));
    const lines = (await q(`SELECT label, start_utc, end_utc FROM transects WHERE dive_id = :did AND kind = 'survey' AND start_utc IS NOT NULL ORDER BY start_utc`, { did }))
        .map((l) => ({ label: l.label, start: secondOf(l.start_utc), end: secondOf(l.end_utc) }));
    return { findings: checkDive({ rows, derived: derive(rows, constants), lines, version: constants }) };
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
    qaProject,
    StepError, overview, vehicles, saveSetup, importTable, saveRow, deleteRow, guessKind, addFile, sample, defaultLayout,
    saveLayout, layouts, readFiles, addCorrection, withdrawCorrection, processDive, qa,
};
