/**
 * A running attempt's live reports (#393): POST /api/v2/gpu/attempts/:id/live.
 *
 * A worker sends each observation the moment it finds it, and the results file again at the
 * end of the piece. What this pins:
 *
 * - a report's rows are written as observations at once, each keyed on its attempt and track,
 *   and the attempt's live_through_frame moves with them;
 * - a resent report writes nothing, and the end-of-piece ingest adds only what is missing;
 * - a report for an attempt that is not live is answered abandon and writes nothing;
 * - live_through_frame only moves forward, with or without rows;
 * - rows the ingest would refuse are answered 200 and not written, so they are not resent;
 * - an attempt that fails keeps what it wrote, and its job resumes after it -- or is done,
 *   when every frame's results already arrived.
 *
 * Seeds its own project, session, model, worker, jobs and attempts, and removes them.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { QueryTypes } = require('sequelize');

const db = require('../model');
const ingestService = require('../service/observation-ingest.service');

const runId = Date.now();
const query = (sql, replacements = {}) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

/** Real result rows from a worker, as its results file holds them; each given a track id here. */
const RESULT = fs.readFileSync(path.join(__dirname, 'fixtures', 'gpu-observations-job-1256.jsonl'), 'utf8')
    .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
    .map((row, index) => ({ ...row, track_id: index + 1 }));

const made = { jobIds: [], workerId: null, projectId: null, sessionId: null, modelId: null };

async function species(comname) {
    const [row] = await query("SELECT id FROM species WHERE comname = :comname AND species_list = 'Inverts'", { comname });
    if (!row) throw new Error(`species has no "${comname}" on the Inverts list; this is not the database the suite expects.`);
    return row.id;
}

/** A job leased to this file's worker, with a running attempt at lease epoch 1. */
async function running(rangeEnd = 18300) {
    const spec = {
        engine: 'marp_tracking',
        model: { name: `jest-live-model-${runId}`, sha256: 'b'.repeat(64), ml_model_id: made.modelId },
        video: { url: `http://jest.invalid/media/jest-live-${runId}.mp4`, source_name: 'jest-live.mp4' },
        range: { start_frame: 18000, end_frame: rangeEnd },
        session: { session_id: made.sessionId },
        reduction: { name: 'v3_dirpad', version: 1 },
    };
    const [job] = await query(`INSERT INTO gpu_jobs (kind, spec, state, attempts_made, max_attempts, name)
                               VALUES ('inference', CAST(:spec AS jsonb), 'leased', 1, 3, :name) RETURNING *`,
    { spec: JSON.stringify(spec), name: `jest-live-${runId}` });
    made.jobIds.push(job.id);
    const [attempt] = await query(`INSERT INTO gpu_job_attempts (job_id, worker_id, slot_index, lease_epoch, state, leased_at, lease_expires_at)
                                   VALUES (:jobId, :workerId, 0, 1, 'running', NOW(), NOW() + interval '5 minutes') RETURNING id`,
    { jobId: job.id, workerId: made.workerId });
    return { job, attemptId: attempt.id };
}

const report = (attemptId, body) => global.api.post(`/api/v2/gpu/attempts/${attemptId}/live`)
    .send({ worker_id: made.workerId, lease_epoch: 1, ...body });
const written = (attemptId) => query(
    'SELECT gpu_row_key AS key, (SELECT COUNT(*)::int FROM keyframes k WHERE k.observation_id = o.observation_id) AS keyframes '
    + 'FROM observations o WHERE gpu_attempt_id = :attemptId ORDER BY gpu_row_key', { attemptId });
const liveThrough = async (attemptId) => (await query('SELECT live_through_frame AS f FROM gpu_job_attempts WHERE id = :attemptId', { attemptId }))[0].f;

beforeAll(async () => {
    const ids = [await species('California sea cucumber'), await species('White-plumed anemone'), await species('Red sea urchin')];
    const [project] = await query(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`,
        { name: `jest-live-project-${runId}` });
    made.projectId = project.project_id;
    const [session] = await query(`INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
                                   VALUES (:p, 'Dive 8', '1000', 'Dive 8_1000', 'Invert', NOW(), NOW()) RETURNING session_id`, { p: made.projectId });
    made.sessionId = session.session_id;
    const [model] = await query(`INSERT INTO ml_models (name, model_type, status, created_at, updated_at)
                                 VALUES (:name, 'YOLOv8', 'trained', NOW(), NOW()) RETURNING id`, { name: `jest-live-model-${runId}` });
    made.modelId = model.id;
    for (const id of ids) {
        await query('INSERT INTO model_species (model_id, species_id, created_at, updated_at) VALUES (:m, :s, NOW(), NOW())', { m: made.modelId, s: id });
    }
    const enrolled = await global.api.post('/api/v2/gpu/workers/enrol')
        .send({ local_id: `jest-live-local-${runId}`, name: `jest-live-${runId}`, slot_count: 1, worker_version: '0.0.1-jest' });
    made.workerId = enrolled.body.worker_id;
});

afterAll(async () => {
    const drop = (sql, replacements) => db.sequelize.query(sql, { replacements, logging: false });
    await drop('DELETE FROM keyframes WHERE observation_id IN (SELECT observation_id FROM observations WHERE session_id = :s)', { s: made.sessionId });
    await drop('DELETE FROM observation_thumbnails WHERE observation_id IN (SELECT observation_id FROM observations WHERE session_id = :s)', { s: made.sessionId });
    await drop('DELETE FROM observations WHERE session_id = :s', { s: made.sessionId });
    if (made.jobIds.length) {
        await drop('DELETE FROM gpu_job_events WHERE attempt_id IN (SELECT id FROM gpu_job_attempts WHERE job_id IN (:ids))', { ids: made.jobIds });
        await drop('DELETE FROM gpu_jobs WHERE id IN (:ids)', { ids: made.jobIds });
    }
    await drop('DELETE FROM gpu_worker_samples WHERE worker_id = :id', { id: made.workerId });
    await drop('DELETE FROM gpu_workers WHERE id = :id', { id: made.workerId });
    await drop('DELETE FROM sessions WHERE session_id = :s', { s: made.sessionId });
    await drop('DELETE FROM model_species WHERE model_id = :m', { m: made.modelId });
    await drop('DELETE FROM ml_models WHERE id = :m', { m: made.modelId });
    await drop('DELETE FROM projects WHERE project_id = :p', { p: made.projectId });
});

describe('a live report', () => {
    let job, attemptId;
    beforeAll(async () => ({ job, attemptId } = await running()));

    test('writes its rows as observations at once, keyed on the attempt and track', async () => {
        const res = await report(attemptId, { through_frame: 18100, frame: 18100, rows: RESULT.slice(0, 2), tracks: [{ track_id: 9, comname: 'Red sea urchin', first_frame: 18090 }] });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ action: 'continue', written: 2, already_held: 0 });
        expect((await written(attemptId)).map((r) => r.key)).toEqual(['track:1', 'track:2']);
        expect((await written(attemptId)).every((r) => r.keyframes > 0)).toBe(true);
        expect(await liveThrough(attemptId)).toBe(18100);
    });

    test('resent, writes nothing', async () => {
        const res = await report(attemptId, { through_frame: 18100, rows: RESULT.slice(0, 2) });
        expect(res.body).toMatchObject({ written: 0, already_held: 2 });
        expect(await written(attemptId)).toHaveLength(2);
    });

    test('with no rows still moves live_through_frame, and never back', async () => {
        expect((await report(attemptId, { through_frame: 18200 })).body.action).toBe('continue');
        expect(await liveThrough(attemptId)).toBe(18200);
        await report(attemptId, { through_frame: 18150 });
        expect(await liveThrough(attemptId)).toBe(18200);
    });

    test('from an older lease is answered abandon and writes nothing', async () => {
        const res = await global.api.post(`/api/v2/gpu/attempts/${attemptId}/live`)
            .send({ worker_id: made.workerId, lease_epoch: 2, through_frame: 18250, rows: RESULT.slice(2, 3) });
        expect(res.body.action).toBe('abandon');
        expect(await written(attemptId)).toHaveLength(2);
        expect(await liveThrough(attemptId)).toBe(18200);
    });

    test('with rows the ingest refuses is answered 200 and writes nothing, so they are not resent', async () => {
        const res = await report(attemptId, { through_frame: 18200, rows: [{ ...RESULT[2], track_id: 77, comname: `nothing-${runId}` }] });
        expect(res.status).toBe(200);
        expect(res.body.written).toBe(0);
        expect(res.body.not_written).toBeTruthy();
        expect(await written(attemptId)).toHaveLength(2);
    });

    test('the whole results file, written again for the attempt, adds only what is missing', async () => {
        const result = await ingestService.ingestLive({ ...job, attempt_id: attemptId }, RESULT, {},
            { workerId: made.workerId, leaseEpoch: 1, throughFrame: 18300 });
        expect(result.already_held).toBe(2);
        expect(result.observation_ids).toHaveLength(RESULT.length - 2);
        expect((await written(attemptId)).map((r) => r.key)).toHaveLength(RESULT.length);
    });

    test('a malformed report is refused', async () => {
        expect((await report(attemptId, { through_frame: 'x' })).status).toBe(400);
        expect((await report(attemptId, { through_frame: 1, rows: 'nope' })).status).toBe(400);
    });
});

describe('an attempt that fails after writing live', () => {
    const fail = (attemptId) => global.api.post(`/api/v2/gpu/attempts/${attemptId}/result`)
        .send({ worker_id: made.workerId, lease_epoch: 1, outcome: 'failed', failure_reason: 'jest: CUDA out of memory' });

    test('keeps what it wrote, and its job resumes after it', async () => {
        const { job, attemptId } = await running();
        await report(attemptId, { through_frame: 18120, rows: RESULT.slice(0, 1) });
        expect((await fail(attemptId)).status).toBe(200);
        const [after] = await query('SELECT state, resume_from_frame FROM gpu_jobs WHERE id = :id', { id: job.id });
        expect(after).toMatchObject({ state: 'queued', resume_from_frame: 18120 });
        expect(await written(attemptId)).toHaveLength(1);
    });

    test('is done when every frame had already arrived live', async () => {
        const { job, attemptId } = await running(18300);
        await report(attemptId, { through_frame: 18300, rows: RESULT.slice(0, 1) });
        await fail(attemptId);
        const [after] = await query('SELECT state FROM gpu_jobs WHERE id = :id', { id: job.id });
        expect(after.state).toBe('succeeded');
    });
});

describe('a live row carrying the tile its worker cut (#443)', () => {
    const sharp = require('sharp');
    const tile = async (size, framenum) => ({
        jpeg_base64: (await sharp({ create: { width: size, height: size, channels: 3, background: '#236' } }).jpeg().toBuffer()).toString('base64'),
        framenum,
        source_width: 1920,
        source_height: 1080,
    });
    const pictures = (attemptId) => query(
        'SELECT o.gpu_row_key AS key, t.status, t.framenum, t.filename, t.source_width FROM observations o '
        + 'JOIN observation_thumbnails t ON t.observation_id = o.observation_id WHERE o.gpu_attempt_id = :attemptId ORDER BY o.gpu_row_key',
        { attemptId });

    test("is kept as the picture, ready, at the tile's own frame; a bad tile is left for MARP to cut", async () => {
        const { attemptId } = await running();
        const rows = [
            { ...RESULT[0], thumbnail: await tile(320, 18042) },
            { ...RESULT[1], thumbnail: await tile(200, 18043) },
        ];
        const res = await report(attemptId, { through_frame: 18100, rows });
        expect(res.body.written).toBe(2);

        const [good, bad] = await pictures(attemptId);
        expect(good).toMatchObject({ key: 'track:1', status: 'ready', framenum: 18042, source_width: 1920 });
        expect(good.filename).toBeTruthy();
        // Still queued, so MARP's own picture maker cuts it as before.
        expect(bad.key).toBe('track:2');
        expect(bad.status).not.toBe('ready');
    });

    test('resent, leaves the picture it already has', async () => {
        const { attemptId } = await running();
        await report(attemptId, { through_frame: 18100, rows: [{ ...RESULT[0], thumbnail: await tile(320, 18042) }] });
        const [before] = await pictures(attemptId);
        await report(attemptId, { through_frame: 18100, rows: [{ ...RESULT[0], thumbnail: await tile(320, 18050) }] });
        const [after] = await pictures(attemptId);
        expect(after).toMatchObject({ status: 'ready', framenum: 18042, filename: before.filename });
    });
});
