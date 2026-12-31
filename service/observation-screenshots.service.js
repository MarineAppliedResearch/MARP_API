/**
 * Screenshots of the video with 60 second substrate records (#418, biologists' walkthrough
 * 2026-12-30).
 *
 * The video window takes the picture on screen -- the video alone, at its own size, none of the
 * player around it -- the moment a 60 second record is made, and sends it here. It is kept in
 * MARP's stored files (the file server, where there is one) and named in
 * `observation_screenshots`, one per record. Nothing is queued for the picture worker: the
 * picture is already the one wanted.
 *
 * @fileoverview Save, send and list the screenshots of 60 second records.
 * @module service/observation-screenshots
 */

'use strict';

const sharp = require('sharp');
const { QueryTypes } = require('sequelize');
const db = require('../model');
const storedFiles = require('./stored-files');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');

const KIND = 'screenshots';
const MAX_BYTES = 25 * 1024 * 1024;

const invalid = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);
const notFound = (message) => new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, message);

/**
 * Keep a record's screenshot, replacing one it had.
 *
 * @param {number} observationId
 * @param {Buffer} bytes - A JPEG.
 * @param {Object} [about] - `{ videoPositionS, userId }`.
 * @returns {Promise<Object>} The row kept.
 */
async function save(observationId, bytes, { videoPositionS = null, userId = null } = {}) {
    if (!Number.isInteger(observationId) || observationId < 1) throw invalid('The observation id must be a whole number.');
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw invalid('Send the screenshot as a JPEG, as the request body.');
    if (bytes.length > MAX_BYTES) throw invalid(`A screenshot can be at most ${MAX_BYTES / (1024 * 1024)} MB.`);
    let meta;
    try { meta = await sharp(bytes).metadata(); } catch { meta = null; }
    if (!meta || meta.format !== 'jpeg' || !meta.width || !meta.height) throw invalid('The screenshot is not a JPEG picture.');
    const [observation] = await db.sequelize.query('SELECT observation_id FROM observations WHERE observation_id = :id', { replacements: { id: observationId }, type: QueryTypes.SELECT });
    if (!observation) throw notFound(`There is no observation ${observationId}.`);
    const [before] = await db.sequelize.query('SELECT file_name FROM observation_screenshots WHERE observation_id = :id', { replacements: { id: observationId }, type: QueryTypes.SELECT });
    // A new name each time, so a browser never shows the one it replaced.
    const name = `${observationId}-${Date.now()}.jpg`;
    await storedFiles.put(KIND, name, bytes, 'image/jpeg');
    const position = Number.isFinite(Number(videoPositionS)) && videoPositionS !== null ? Number(videoPositionS) : null;
    const [row] = await db.sequelize.query(
        `INSERT INTO observation_screenshots (observation_id, file_name, width, height, byte_size, video_position_s, user_id)
         VALUES (:id, :name, :width, :height, :size, :position, :user)
         ON CONFLICT (observation_id) DO UPDATE SET file_name = EXCLUDED.file_name, width = EXCLUDED.width, height = EXCLUDED.height,
             byte_size = EXCLUDED.byte_size, video_position_s = EXCLUDED.video_position_s, user_id = EXCLUDED.user_id, created_at = NOW()
         RETURNING id, observation_id, width, height, byte_size, video_position_s, created_at`,
        { replacements: { id: observationId, name, width: meta.width, height: meta.height, size: bytes.length, position, user: Number.isInteger(userId) ? userId : null }, type: QueryTypes.SELECT }
    );
    if (before && before.file_name !== name) await storedFiles.remove(KIND, before.file_name).catch(() => {});
    return row;
}

/**
 * Send a record's screenshot.
 *
 * @returns {Promise<void>}
 * @throws {ApiError} 404 when the record has none, or its file is gone.
 */
async function send(req, res, observationId) {
    const [row] = await db.sequelize.query('SELECT file_name FROM observation_screenshots WHERE observation_id = :id', { replacements: { id: observationId }, type: QueryTypes.SELECT });
    if (!row) throw notFound(`Observation ${observationId} has no screenshot.`);
    // A stored screenshot never changes: a new one has a new name, and so a new ETag.
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.set('ETag', `"${row.file_name}"`);
    if (req.headers['if-none-match'] === `"${row.file_name}"`) { res.status(304).end(); return; }
    res.type('image/jpeg');
    if (!await storedFiles.send(req, res, KIND, row.file_name)) throw notFound(`The screenshot of observation ${observationId} is missing from storage.`);
}

/**
 * The screenshots of a project, dive, line or session, newest record last.
 *
 * @param {Object} filters - Any of `{ projectId, dive, line, sessionId }`.
 * @returns {Promise<Array<Object>>}
 */
async function list({ projectId = null, dive = null, line = null, sessionId = null } = {}) {
    const where = [];
    const replacements = {};
    if (projectId != null) { where.push('se.project_id = :projectId'); replacements.projectId = Number(projectId); }
    if (dive != null && String(dive).trim()) { where.push('TRIM(se.dive::text) = :dive'); replacements.dive = String(dive).trim(); }
    if (line != null && String(line).trim()) { where.push('TRIM(se.line::text) = :line'); replacements.line = String(line).trim(); }
    if (sessionId != null) { where.push('se.session_id = :sessionId'); replacements.sessionId = Number(sessionId); }
    if (!where.length) throw invalid('Name a project, dive, line or session.');
    for (const [k, v] of Object.entries(replacements)) if (typeof v === 'number' && !Number.isInteger(v)) throw invalid(`${k} must be a whole number.`);
    return db.sequelize.query(
        `SELECT s.observation_id, o."obsID" AS obs_id, o.comname, o.tc, o.observed_at, s.width, s.height, s.byte_size, s.video_position_s,
                s.created_at, se.session_id, se.type AS session_type, se.project_id, p.name AS project, TRIM(se.dive::text) AS dive, TRIM(se.line::text) AS line
           FROM observation_screenshots s
           JOIN observations o ON o.observation_id = s.observation_id
           JOIN sessions se ON se.session_id = o.session_id
           LEFT JOIN projects p ON p.project_id = se.project_id
          WHERE ${where.join(' AND ')}
          ORDER BY se.project_id, se.dive, se.line, o.observed_at NULLS LAST, o."obsID"`,
        { replacements, type: QueryTypes.SELECT }
    );
}

module.exports = { save, send, list, KIND };
