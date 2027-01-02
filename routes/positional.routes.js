/**
 * Positional processing routes: what the positional processing dashboard calls (#405).
 *
 * One route per thing a biologist does on the dashboard. Reading asks for `projects:read`;
 * changing anything asks for `projects:write`, which any biologist account has (A2: permissions by
 * project come from a separate issue). Where raw files are kept is shown on the admin dashboard.
 *
 * @fileoverview Positional processing routes and their OpenAPI documentation.
 * @module routes/positional.routes
 */

'use strict';

const multer = require('multer');
const service = require('../service/positional.service');
const diveLog = require('../service/dive-log.service');
const storage = require('../service/positional-storage.service');
const db = require('../model');
const { asyncHandler, ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { registerVersionedRoute } = require('./lib/register-versioned-route');

const TAGS = ['V1 · Positional processing'];
const MAX_FILE_BYTES = 500 * 1024 * 1024;
const KINDS = ['dives', 'lines', 'stops'];

const userOf = (req) => (req.principal && req.principal.type === 'user' ? req.principal.id : null);
const id = (v, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${name} must be a positive whole number.`);
    return n;
};
const kindOf = (v) => {
    if (!KINDS.includes(v)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'The table is dives, lines or stops.');
    return v;
};

/** A route handler whose plain-language refusals come back as 400 or 404 with their message. */
const step = (fn) => asyncHandler(async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (error) {
        if (error instanceof service.StepError || error instanceof diveLog.LogError) {
            throw new ApiError(error.status, error.status === 404 ? ERROR_CODES.RESOURCE_NOT_FOUND : ERROR_CODES.VALIDATION_ERROR, error.message);
        }
        if (error instanceof TypeError && /cruise/.test(error.message)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, error.message);
        throw error;
    }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 500 } }).array('files');
const ok = (description) => ({ 200: { description } });

module.exports = function registerPositionalRoutes(app) {
    const route = (method, permission, path, summary, description, handler, extra = {}) => registerVersionedRoute(app, {
        method, permission, path, summary, description, tags: TAGS, responses: ok(summary), ...extra, handler,
    });

    route('get', 'projects:read', '/api/positional/projects', 'Projects to process',
        'Every project, with whether it already has positions from an import (those are not processed again).',
        step(() => db.sequelize.query(
            `SELECT p.project_id AS id, p.name,
                    EXISTS (SELECT 1 FROM positional_setups s WHERE s.project_id = p.project_id) AS "setUp",
                    EXISTS (SELECT 1 FROM dives d JOIN position_samples ps ON ps.dive_id = d.id WHERE d.project_id = p.project_id AND ps.run_id IS NULL) AS imported
               FROM projects p ORDER BY p.name`, { type: db.Sequelize.QueryTypes.SELECT })));

    route('post', 'projects:write', '/api/positional/projects', 'Start a new cruise',
        'Creates a project by name, for a cruise that has not been processed yet.',
        step(async (req) => {
            const name = String(req.body?.name ?? '').trim();
            if (!name) throw new service.StepError('Give the cruise a name.');
            const [found] = await db.sequelize.query('SELECT project_id FROM projects WHERE lower(name) = lower(:name)', { replacements: { name }, type: db.Sequelize.QueryTypes.SELECT });
            if (found) throw new service.StepError(`A project called "${name}" already exists.`);
            const [row] = await db.sequelize.query(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id AS id`,
                { replacements: { name }, type: db.Sequelize.QueryTypes.SELECT });
            return row;
        }));

    const uploading = (req, res, next) => upload(req, res, (error) => {
        if (!error) return next();
        const message = error.code === 'LIMIT_FILE_SIZE' ? 'A file is larger than 500 MB.' : `The upload failed: ${error.message}`;
        return next(new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message));
    });

    route('post', 'projects:write', '/api/positional/bridge-projects', 'Start a cruise from a MARE Bridge project file',
        'Multipart field `files`, one project file. The cruise is made with the name in the file (`created`), or, when MARP already has that project, brought up to date. `projectId` says which cruise it is; `imported` says what was read.',
        [uploading, step(async (req) => {
            if (req.files?.length !== 1) throw new service.StepError('Choose one Bridge project file.');
            return service.startFromBridge({ name: req.files[0].originalname, buffer: req.files[0].buffer }, userOf(req));
        })]);

    route('get', 'projects:read', '/api/positional/vehicles', 'ROVs and their versions',
        "Each vehicle with its versions' screen-width constants and the date each took effect.", step(() => service.vehicles()));

    route('get', 'projects:read', '/api/positional/projects/:projectId', "A project's positional processing",
        'Its setup, dives, lines, stops, uploaded files, corrections and each dive\'s last run: everything the dashboard\'s steps show.',
        step((req) => service.overview(id(req.params.projectId, 'projectId'))));

    route('put', 'projects:write', '/api/positional/projects/:projectId/setup', 'Set a project up',
        'The ROV and the UTM zone its positions are recorded in.',
        step((req) => service.saveSetup(id(req.params.projectId, 'projectId'), { vehicleId: Number(req.body?.vehicleId), utmZone: Number(req.body?.utmZone) }, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/tables/:kind', 'Paste or upload a dive, line or stop table',
        'Rows as CSV, or pasted from a spreadsheet (tab-separated), in `text`. Column names are matched loosely. Nothing is saved when any row cannot be read; `problems` says which and why. A row ending before it starts on the same date is listed in `pastMidnight`; sending again with `pastMidnight: true` moves those ends to the next day and notes it on the row.',
        step((req) => service.importTable(id(req.params.projectId, 'projectId'), kindOf(req.params.kind), String(req.body?.text ?? ''), { pastMidnight: req.body?.pastMidnight === true })));

    route('post', 'projects:write', '/api/positional/projects/:projectId/rows/:kind', 'Add one dive, line or stop',
        'One row typed on the page: dive, line, type, startDate, startTime, endDate, endTime, notes.',
        step((req) => service.saveRow(id(req.params.projectId, 'projectId'), kindOf(req.params.kind), req.body ?? {})));

    route('put', 'projects:write', '/api/positional/projects/:projectId/rows/:kind/:rowId', 'Change one dive, line or stop',
        'Changed in place, so a dive keeps its positions.',
        step((req) => service.saveRow(id(req.params.projectId, 'projectId'), kindOf(req.params.kind), req.body ?? {}, id(req.params.rowId, 'rowId'))));

    route('delete', 'projects:write', '/api/positional/projects/:projectId/rows/:kind/:rowId', 'Delete one dive, line or stop',
        'A dive with positions, or a line with video sessions linked, is refused.',
        step((req) => service.deleteRow(id(req.params.projectId, 'projectId'), kindOf(req.params.kind), id(req.params.rowId, 'rowId'))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/files', 'Upload raw files',
        'Multipart field `files`, one or more. Each is kept on this server and copied to the backup location. A file MARP knows but no longer has is put back (`restored`). Its kind (OSD, SM, Hypack raw, CTD or a MARE Bridge project) comes from what is in it unless `kind` says otherwise; a file that is none of them is left out and said so (`skipped`). A Bridge project file is imported as it arrives: the ROV, dives, lines, off-transect stretches, crew log, video gaps and readings (`imported`, with `notes` in plain words). A later copy of the same project updates them.',
        [uploading, step(async (req) => {
            const projectId = id(req.params.projectId, 'projectId');
            const out = [];
            for (const f of req.files ?? []) {
                try { out.push({ name: f.originalname, ...(await service.addFile(projectId, { name: f.originalname, buffer: f.buffer, kind: req.body?.kind || null }, userOf(req))) }); }
                catch (error) { if (!(error instanceof service.StepError)) throw error; out.push({ name: f.originalname, skipped: true, message: error.message }); }
            }
            if (!out.length) throw new service.StepError('Choose at least one file.');
            return out;
        })]);

    route('get', 'projects:read', '/api/positional/files/:fileId/lines', 'Look through a raw file',
        '`from` (first line, default 1), `count` (up to 1000, default 200) and `find` (jump to the first line from `from` containing this text). Each line as it is in the file, its fields numbered, and what MARP read from it if the file has been read.',
        step((req) => service.fileLines(id(req.params.fileId, 'fileId'), { from: req.query.from, count: req.query.count, find: req.query.find })));

    route('get', 'projects:read', '/api/positional/files/:fileId/sample', "A file's first lines, fields numbered",
        'What the mapping screen shows: the first data lines and the first one split into numbered fields. For Hypack raw, its device list and a sample OSD sentence.',
        step((req) => service.sample(id(req.params.fileId, 'fileId'))));

    route('post', 'projects:read', '/api/positional/layouts/default', 'The starting column mapping',
        "From a 5.8 header config file's text in `headerText`, or 5.8's own when there is none. `kind` is osd, sm or hypack.",
        step((req) => service.defaultLayout(String(req.body?.kind ?? ''), req.body?.headerText || null)));

    route('get', 'projects:read', '/api/positional/vehicles/:vehicleId/layouts', "A ROV's saved column mappings",
        'Newest first, to reuse on the next cruise.', step((req) => service.layouts(id(req.params.vehicleId, 'vehicleId'))));

    route('post', 'projects:write', '/api/positional/layouts', 'Save a column mapping',
        'vehicleId, kind, name and fields. A mapping that cannot be used is not saved; `problems` says why.',
        step((req) => service.saveLayout({ vehicleId: Number(req.body?.vehicleId), kind: req.body?.kind, name: String(req.body?.name ?? 'Mapping'), fields: req.body?.fields }, userOf(req))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/zone-hints', 'The UTM zone the cruise\'s files state',
        "What each Hypack raw file's header says the projection is: its UTM zone and hemisphere. `zone` is set when they all agree.",
        step((req) => service.zoneHints(id(req.params.projectId, 'projectId'))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/shapes', "A cruise's files grouped by the shape of their lines",
        'One group per kind of file and number of fields on its lines, each read with its own mapping: its files, how many are read, and the mappings they were read with.',
        step((req) => service.shapesOf(id(req.params.projectId, 'projectId'))));

    route('post', 'projects:read', '/api/positional/projects/:projectId/files/preview', 'Read files with a mapping, storing nothing',
        "`fileIds`, `kind` (sm or osd) and `fields` (`{fieldCount, fields: {reading: field number}}`). Figures for each reading, the problems each kind of line has, whether time goes forward, and the first lines as MARP would read them.",
        step((req) => service.previewRead({ fileIds: req.body?.fileIds, kind: String(req.body?.kind ?? ''), fields: req.body?.fields || {} }, id(req.params.projectId, 'projectId'))));

    route('post', 'projects:write', '/api/positional/files/read', 'Read files with a column mapping',
        "Each file in `fileIds` is read with `layoutId`, replacing its earlier readings. Each file's result: how many readings were stored, and its problems in plain words.",
        step((req) => service.readFiles((req.body?.fileIds ?? []).map((v) => id(v, 'fileId')), id(req.body?.layoutId, 'layoutId'))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/corrections', 'Record a correction',
        'A clock shift for a file or a dive (fileId or diveId, timeOffsetSeconds) with the reason, recorded as a time_offset fix step. The readings stay as recorded; processing applies it.',
        step((req) => service.addCorrection(id(req.params.projectId, 'projectId'), {
            fileId: req.body?.fileId ? Number(req.body.fileId) : null, diveId: req.body?.diveId ? Number(req.body.diveId) : null,
            timeOffsetSeconds: Number(req.body?.timeOffsetSeconds), reason: req.body?.reason,
        }, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/corrections/:correctionId/withdraw', 'Withdraw a correction',
        'It stops applying from the next run; the record of it stays, with who withdrew it and why.',
        step((req) => service.withdrawCorrection(id(req.params.projectId, 'projectId'), id(req.params.correctionId, 'correctionId'), req.body?.reason, userOf(req))));

    // ---- fix steps (R8)
    route('get', 'projects:read', '/api/positional/projects/:projectId/fix-steps', "A cruise's fix steps",
        'In order. `all=true` adds every earlier version and withdrawn step, for the record.',
        step((req) => service.stepsOf(id(req.params.projectId, 'projectId'), { all: req.query.all === 'true' })));

    route('post', 'projects:write', '/api/positional/projects/:projectId/fix-steps', 'Add a fix step',
        'At the end of the cruise\'s list: `kind` (time_offset), `scope` ({} the whole cruise, {diveIds}, or {fileId}), `definition` (time_offset: {seconds}) and `reason`.',
        step((req) => service.addStep(id(req.params.projectId, 'projectId'), {
            kind: req.body?.kind, scope: req.body?.scope ?? {}, definition: req.body?.definition ?? {}, reason: req.body?.reason,
        }, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/fix-steps/:stepId/edit', 'Edit a fix step',
        'A new version takes its place, with the `reason` for the change; the old version is kept. Give `scope` and/or `definition`.',
        step((req) => service.editStep(id(req.params.projectId, 'projectId'), id(req.params.stepId, 'stepId'), {
            scope: req.body?.scope, definition: req.body?.definition, reason: req.body?.reason,
        }, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/fix-steps/:stepId/withdraw', 'Withdraw a fix step',
        'It stops applying from the next run; the record of it stays, with who withdrew it and why.',
        step((req) => service.withdrawStep(id(req.params.projectId, 'projectId'), id(req.params.stepId, 'stepId'), req.body?.reason, userOf(req))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/fix-steps/:stepId/changes', 'What a fix step changes on a dive',
        'Worked out again from the stored readings and the steps in force: each reading the step changed, the column, and the value before and after. Up to `limit` (500) are listed; `total` counts them all.',
        step((req) => service.stepChanges(id(req.params.diveId, 'diveId'), id(req.params.stepId, 'stepId'), { limit: Math.min(5000, Number(req.query.limit) || 500) })));

    route('post', 'projects:write', '/api/positional/dives/:diveId/process', 'Process a dive',
        "Runs 5.8's steps on the dive's readings with the fix steps and cleaning in force, replaces its positions, and records the run, with `warnings` naming any fix step that caught a different number of readings than last time. `source` is sm_osd, hypack or bridge; left out, it is bridge for a dive from a Bridge project file and sm_osd for any other. A dive with imported positions is refused.",
        step((req) => service.processDive(id(req.params.diveId, 'diveId'), { source: req.body?.source || null, reason: req.body?.reason || null }, userOf(req))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/progress', 'What a dive being processed is doing',
        "The step a dive's processing is on now (`step`, `at`), or null when it is not being processed.",
        step((req) => service.runProgress(id(req.params.diveId, 'diveId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/qa', "A dive's QA/QC findings",
        "The manual's checks on the dive's current positions, each a plain sentence.", step((req) => service.qa(id(req.params.diveId, 'diveId'))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/qa', "A whole cruise's QA/QC findings",
        "Every dive's checks at once, so problems can be found without opening each dive.",
        step((req) => service.qaProject(id(req.params.projectId, 'projectId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/cleaning', "A dive's track for cleaning",
        'One row per second (time, position, heading, depth, how it was made, distance from the second before, line), with the lines, stops and pulls, and the cleaning decisions -- each saying whether an earlier step changed since it was made.',
        step((req) => service.cleaningView(id(req.params.diveId, 'diveId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/seconds/:second', 'Everything about one second of a dive',
        "`second`: seconds since 2000-01-01 UTC. The processed row, its line and any stop, pull or off, any cleaning covering it, and the raw readings within two seconds of it that it was made from, each with its file and line number, as the fix steps left it, naming any column a fix changed.",
        step((req) => service.secondDetail(id(req.params.diveId, 'diveId'), req.params.second)));

    route('get', 'projects:read', '/api/positional/projects/:projectId/sensors', "What a cruise's sensors are",
        'Each sensor of a MARE Bridge cruise as it describes itself: what it measures, its unit, the range it can read and the range expected, how often it reports, and which of MARP\'s readings it is (`marp_reading`, null for one kept under its own name). `described` is false for one that came with no description.',
        step((req) => service.sensorsOfProject(id(req.params.projectId, 'projectId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/setup', 'How a dive was recorded',
        "From its MARE Bridge project file: the crew, the ROV's settings, the cameras, each video's start with how well it is known, and the full-rate logs with whether MARP has each (`kept`). Null for any other dive.",
        step((req) => service.diveSetup(id(req.params.diveId, 'diveId'))));

    // ---- the dive's log
    const LOG = '/api/positional/dives/:diveId/log';
    const entryIds = (req) => [id(req.params.diveId, 'diveId'), id(req.params.entryId, 'entryId')];
    route('get', 'projects:read', LOG, "A dive's log",
        'What the crew wrote and what Bridge recorded, in order, as it stands now. An entry changed in MARP carries the `original`, who changed it and when; `observations` are the ones linked to it.',
        step((req) => diveLog.logOfDive(id(req.params.diveId, 'diveId'))));
    route('post', 'projects:write', LOG, 'Write a note in the log',
        '`note`, `second` (seconds since 2000-01-01 UTC, inside the dive) and `kind`: crew_note (default) or highlight.',
        step((req) => diveLog.add(id(req.params.diveId, 'diveId'), { note: req.body?.note, kind: req.body?.kind || 'crew_note', second: Number(req.body?.second) }, userOf(req))));
    route('put', 'projects:write', `${LOG}/:entryId`, 'Correct a note',
        'Any of `note`, `kind` and `second`. What the crew first wrote is kept, and a later Bridge file does not undo the change.',
        step((req) => diveLog.edit(...entryIds(req), { note: req.body?.note, kind: req.body?.kind, second: req.body?.second === undefined ? undefined : Number(req.body.second) }, userOf(req))));
    route('delete', 'projects:write', `${LOG}/:entryId`, 'Take a note out of the log',
        'It is marked removed, with who did it, and can be put back.', step((req) => diveLog.mark(...entryIds(req), 'remove', userOf(req))));
    route('post', 'projects:write', `${LOG}/:entryId/restore`, 'Put a note back as it was first logged',
        'Undoes every change made to it in MARP. The changes stay in its history.', step((req) => diveLog.mark(...entryIds(req), 'restore', userOf(req))));
    route('get', 'projects:read', `${LOG}/:entryId/history`, 'Every change to a note', 'Oldest first, each with who and when.', step((req) => diveLog.history(...entryIds(req))));
    route('get', 'projects:read', `${LOG}/:entryId/observations`, 'Observations around a note',
        "The dive's observations within `within` seconds (30, up to 600) of the note, nearest first, each with `linked`.",
        step((req) => diveLog.nearby(...entryIds(req), Math.min(600, Number(req.query.within) || 30))));
    route('post', 'observations:write', `${LOG}/:entryId/observations/:observationId`, 'Link a note to an observation',
        'The observation has to be on the same dive. A note can be linked to several.', step((req) => diveLog.link(...entryIds(req), id(req.params.observationId, 'observationId'), userOf(req))));
    route('delete', 'observations:write', `${LOG}/:entryId/observations/:observationId`, 'Unlink a note from an observation',
        'Neither the note nor the observation is changed.', step((req) => diveLog.unlink(...entryIds(req), id(req.params.observationId, 'observationId'))));
    route('get', 'projects:read', '/api/positional/observations/:observationId/notes', "An observation's notes from the log",
        'The log entries linked to it.', step((req) => diveLog.notesOf(id(req.params.observationId, 'observationId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/ship', "The ship's track during a dive",
        "From the SM logs' ship GPS columns, where the column mapping names them, inside the dive's window and with the fix steps in force: each second's latitude, longitude, heading, satellites and GPS mode. Empty when the files were read without them.",
        step((req) => service.shipTrack(id(req.params.diveId, 'diveId'))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/cleaning', "A cruise's cleaning at a glance",
        'For each dive with cleaning in force, how many decisions need another look because an earlier step changed; and each dive marked cleaned, with who, when, its note and anything changed since (`cleaned`).',
        step((req) => service.cleaningOverview(id(req.params.projectId, 'projectId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/raw-fixes', "A dive's raw tracking fixes",
        "The positions as the tracking recorded them inside the dive's times, from the source its last run used: before jumps are removed or anything is smoothed.",
        step((req) => service.rawFixes(id(req.params.diveId, 'diveId'))));

    route('get', 'projects:read', '/api/positional/dives/:diveId/video', 'The video at one second of a dive',
        "`second`: seconds since 2000-01-01 UTC, as the track's rows give them. Returns every video recording at that moment -- found by its recorded start and its length in the video server, since nothing links a video to a dive directly -- with how far into it the second is, and the address the player reaches the video server through. `message` says why when there is none.",
        step((req) => service.videoAt(id(req.params.diveId, 'diveId'), req.query.second)));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaning/preview', 'Preview removing seconds',
        "`seconds`: the seconds picked on the map. Lines' first and last points are taken out of the pick. Optional `bends`: for a stretch, keyed by its first second, the points (`{lat, lon}`) its fill is bent through. Returns each stretch with the line that would replace it, its length and the furthest it moves the track. Nothing is stored.",
        step((req) => service.previewCleaning(id(req.params.diveId, 'diveId'), req.body?.seconds, req.body?.bends)));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaning', 'Clean seconds: remove them, or set the compass to the track',
        "`seconds`, an optional `reason`, and `kind`: `remove` (default; the seconds are removed as tracking errors and redrawn as a straight line) `compass_to_track` (their heading becomes the direction the track is moving), or `move_point` (one second, put at `to`: `{lat, lon}`). Records one decision covering every stretch, then processes the dive again with it.",
        step((req) => service.addCleaning(id(req.params.diveId, 'diveId'), { seconds: req.body?.seconds, reason: req.body?.reason, kind: req.body?.kind, bends: req.body?.bends, to: req.body?.to }, userOf(req))));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaning/:decisionId/withdraw', 'Undo a cleaning decision',
        'The decision is kept, with who undid it and why, and the dive is processed again without it.',
        step((req) => service.withdrawCleaning(id(req.params.diveId, 'diveId'), id(req.params.decisionId, 'decisionId'), req.body?.reason, userOf(req))));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaning/:decisionId/check', 'Mark a cleaning decision still right',
        'After an earlier step changed, somebody looked again and it stands. Clears the flag until the next change.',
        step((req) => service.checkCleaning(id(req.params.diveId, 'diveId'), id(req.params.decisionId, 'decisionId'), userOf(req))));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaned', 'Mark a dive cleaned',
        'Somebody has been through the dive and says its cleaning is finished. An optional `note`. The mark is kept against the run on screen, so a later change to an earlier step shows it as needing another look. Marking again replaces the mark in force; the old one stays in the record.',
        step((req) => service.markCleaned(id(req.params.diveId, 'diveId'), req.body?.note, userOf(req))));

    route('post', 'projects:write', '/api/positional/dives/:diveId/cleaned/withdraw', 'Take back a dive\'s cleaned mark',
        'An optional `reason`. The mark is kept, with who took it back and why.',
        step((req) => service.unmarkCleaned(id(req.params.diveId, 'diveId'), req.body?.reason, userOf(req))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/process', 'Every dive against every stage',
        "For each dive: the latest run's stages (what each did, its check, a short value), who looked at which stage and whether anything changed since, and whether the dive needs running again and why. With the stage list, the check limits and the processing settings in force.",
        step((req) => service.processView(id(req.params.projectId, 'projectId'))));

    route('post', 'projects:write', '/api/positional/dives/:diveId/stages/:stage/review', 'Say a stage is right',
        "An optional `note`. Recorded against the dive's current run; a later change to what went into the dive asks for another look.",
        step((req) => service.reviewStage(id(req.params.diveId, 'diveId'), String(req.params.stage), req.body?.note, userOf(req))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/settings', "A cruise's processing settings",
        'Settings changed for the cruise, a dive or a stretch: in force, or with `all=true` every one, withdrawn included.',
        step((req) => service.settingsOf(id(req.params.projectId, 'projectId'), { all: req.query.all === 'true' })));

    route('post', 'projects:write', '/api/positional/projects/:projectId/settings', 'Change a processing setting',
        '`key` (outlierLimitM or smoothWindow), `value`, `scope` ({} the cruise, {diveIds}, optionally with from/to for a stretch) and `reason`. The dives it touches need running again.',
        step((req) => service.addSetting(id(req.params.projectId, 'projectId'), req.body || {}, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/settings/:settingId/withdraw', 'Withdraw a processing setting',
        'An optional `reason`. The setting is kept, with who withdrew it and why.',
        step((req) => service.withdrawSetting(id(req.params.projectId, 'projectId'), id(req.params.settingId, 'settingId'), req.body?.reason, userOf(req))));

    route('get', 'projects:read', '/api/positional/projects/:projectId/queries', "A cruise's saved queries",
        'The tables a query can look in and their fields, the fix steps in order (every version), and the saved look-ups and checks (every version).',
        step((req) => service.queriesView(id(req.params.projectId, 'projectId'))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/queries/run', 'Run a query',
        "`scope` ({} the cruise, {diveIds}, {fileId}, optionally from/to) and `query` ({table, basis: fixed|stored, fields: [{column, show, sort, total, criteria, or}]}). Criteria as in Access: > 5, between 1 and 10, is null, plus unchanged for 10, jumps over 3, changes by more than 30. Changes nothing. Returns the columns, rows (up to 2000), how many in all, and where in each dive they fall.",
        step((req) => service.runQuery(id(req.params.projectId, 'projectId'), req.body || {})));

    route('post', 'projects:write', '/api/positional/projects/:projectId/queries/preview', 'What a fix would change',
        '`kind` (time_offset, mark_bad, formula, delete), `scope`, `query`, `action` ({seconds} | {fill, mark} | {column, formula}) and optionally `stepId` when editing. Nothing is stored. Each changed value, before and after, as the fixes before it leave the readings.',
        step((req) => service.previewFix(id(req.params.projectId, 'projectId'), req.body || {})));

    route('post', 'projects:write', '/api/positional/projects/:projectId/queries', 'Save a query or a fix',
        "`kind` lookup or check (a saved query), or a fix kind (a fix step at the end of the list); `name`, `scope`, `query`, `action`, `reason`. `replaces` ({type: 'query'|'fix', id}) saves a new version; the old one stays in the record.",
        step((req) => service.saveDesign(id(req.params.projectId, 'projectId'), req.body || {}, userOf(req))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/queries/:queryId/withdraw', 'Withdraw a saved look-up or check',
        'A `reason`. It is kept, with who withdrew it and why.',
        step((req) => service.withdrawQuery(id(req.params.projectId, 'projectId'), id(req.params.queryId, 'queryId'), req.body?.reason, userOf(req))));

    route('post', 'projects:read', '/api/positional/projects/:projectId/queries/formula-check', 'Check a formula as it is typed',
        '`table` (position or sensors), `column` and `formula`. What saving it would say is wrong, as `problem`, or null. Nothing is run or stored.',
        step((req) => service.formulaCheck(req.body || {})));

    route('post', 'projects:write', '/api/positional/projects/:projectId/fix-steps/:stepId/move', 'Move a fix step earlier or later',
        '`direction`: up (earlier) or down (later). Fixes run in this order on every processing.',
        step((req) => service.moveStep(id(req.params.projectId, 'projectId'), id(req.params.stepId, 'stepId'), req.body?.direction)));

    route('get', 'projects:read', '/api/positional/projects/:projectId/video', "Where reading the video stands, line by line",
        "Every line of every dive with its latest reading: not read, queued, reading, done, none (no forward video) or failed, with how many of its seconds are read. Processing a dive reads its unread lines in the background (R19).",
        step((req) => service.videoOf(id(req.params.projectId, 'projectId'))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/video/stop', "Stop reading a cruise's video",
        "Its waiting lines are taken off the queue, and its line being read is stopped and kept as stopped (`failed`, 'Stopped before it finished.'). Returns `removed` and `stopped` (the line, or null).",
        step((req) => service.stopVideoReads(id(req.params.projectId, 'projectId'))));

    route('post', 'projects:write', '/api/positional/projects/:projectId/video', 'Read the video for lines, dives or the whole cruise',
        "`lines` ([{diveId, label}]) or `diveIds`, or neither for every dive of the cruise; `again` reads lines already read. Queued and read one line at a time in the background, ahead of lines queued by processing. Returns `queued` (new), `moved` (already waiting, moved to the front) and `reading` (being read now).",
        step(async (req) => {
            const projectId = id(req.params.projectId, 'projectId');
            const again = req.body?.again === true;
            // Asked for by a person: these go ahead of what processing queued on its own.
            if (Array.isArray(req.body?.lines) && req.body.lines.length) return service.queueLines(req.body.lines.map((l) => ({ diveId: Number(l.diveId), label: String(l.label) })), { again, asked: true });
            const dives = Array.isArray(req.body?.diveIds) && req.body.diveIds.length ? req.body.diveIds.map(Number) : (await service.overview(projectId)).dives.map((d) => d.id);
            return service.queueDives(dives, { again, asked: true });
        }));

    // A dive's recordings, found on the video server by file name (never by a Jellyfin item id).
    route('get', 'projects:read', '/api/positional/dives/:diveId/recordings', "A dive's recordings",
        "Every recording MARP has a clock for inside the dive: its name, start, where the clock came from and who set it, and whether the video server has it. Each survey line with the share of it (0-1) a forward recording covers.",
        step((req) => service.recordingsOfDive(id(req.params.diveId, 'diveId'))));

    // projects:write, as processing: it does what processing does on every run, and never replaces a clock.
    route('post', 'projects:write', '/api/positional/dives/:diveId/recordings/find', "Find a dive's recordings on the video server",
        "Searches the video server by the day in recordings' names. Each camera recording (`YYYYMMDD_HHMMSS_Camera.ext`) the dive falls in, and MARP has no clock for, is added with its name's clock, set by you; lines an added forward recording covers are queued to be read again. Processing a dive does the same.",
        step((req) => service.findRecordings(id(req.params.diveId, 'diveId'), userOf(req))));

    route('get', 'projects:read', '/api/positional/recordings/search', 'Search the video server for a recording',
        '`q`: at least three letters of the file name. Each match with its length, the start its name suggests, and the clock MARP has for it, if any.',
        step((req) => service.searchRecordings(req.query?.q)));

    // observations:write, as the video clock route: a typed start replaces a clock and re-times every observation in the video.
    route('post', 'observations:write', '/api/positional/dives/:diveId/recordings', 'Add a recording to a dive by hand',
        "`videoSource`: the file name, as the search gave it. `start` (UTC): when it started, for a name with no time, or to correct a clock; without it, the name's time is used and a clock MARP already has is kept. Refused when the start puts it outside the dive. Lines it covers are queued to be read again.",
        step((req) => service.addRecording(id(req.params.diveId, 'diveId'), { videoSource: req.body?.videoSource, start: req.body?.start }, userOf(req))));

    route('get', 'admin', '/api/admin/positional-storage', 'Where raw positional files are kept',
        'Where they are on this server, and where the backup goes. MARP never removes a raw file.', step(async () => storage.locations()));
};
