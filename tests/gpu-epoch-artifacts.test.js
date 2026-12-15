/**
 * Every training epoch is recorded in MARP the moment it finishes (MARP_API#391).
 *
 * The worker hands each epoch's weights (`epoch_weights`) and its resume point (`resume`)
 * to MARP as it goes, and sends an `artifact` event once the bytes have landed. MARP
 * records the `artifacts` row then -- not at the end of the run, which a run that is
 * abandoned or crashes never reaches -- and rotates old ones out. Each epoch is also
 * scored on the held-out dive-lines, into the `test_` columns on `epochs`.
 *
 * Driven through the real routes: enrol, submit, lease, upload, events, result. The
 * recording happens inside the events transaction, so calling the repository directly
 * would prove only that it runs.
 *
 * Everything is seeded and removed by this file, as `tests/setup/corpus-guard.js` requires.
 *
 * @fileoverview Mid-run artifacts, rotation, the suggested epoch and registering an epoch.
 * @module tests/gpu-epoch-artifacts
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const db = require('../model');
const gpuService = require('../service/gpu.service');
const { ARTIFACT_DIRECTORY } = require('../config/gpu-orchestration');
const { storageRoot } = require('../service/model-artifact.service');
const { suggestedEpoch, epochFitness } = require('../db/epoch-metrics');

const runId = Date.now();
const made = { datasetId: null, parentId: null, workerId: null, jobId: null, attemptId: null, leaseEpoch: null };
const hashes = new Set();
let seq = 0;

const select = (sql, replacements = {}) =>
    db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT, logging: false });

/** Hand bytes over the way the worker does, and return their hash. */
async function stage(label) {
    const bytes = Buffer.from(`${label}-${runId}`);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    hashes.add(sha256);

    const uploaded = await global.api
        .post(`/api/v2/gpu/artifacts/upload/${sha256}?attempt_id=${made.attemptId}`)
        .set('Content-Type', 'application/octet-stream')
        .send(bytes);
    expect(uploaded.status).toBeLessThan(300);

    return sha256;
}

/** Post a batch of events on this file's attempt. */
const send = (events) => global.api
    .post(`/api/v2/gpu/attempts/${made.attemptId}/events`)
    .send({ worker_id: made.workerId, lease_epoch: made.leaseEpoch, events });

/** An `artifact` event, in the payload contract the worker is built to. */
const artifactEvent = (role, sha256, epoch) => ({
    seq: seq++, kind: 'artifact', at: new Date().toISOString(),
    payload: { role, sha256, size_bytes: 40, epoch },
});

/** A finished epoch's metric event, eval split plus the held-out `test/` keys. */
const epochEvent = (epoch, { map50 = 0.5, map5095 = 0.3, test = {} } = {}) => ({
    seq: seq++, kind: 'metric', at: new Date().toISOString(),
    payload: {
        step: epoch,
        phase: 'training',
        metrics: {
            'metrics/precision(B)': 0.7,
            'metrics/recall(B)': 0.6,
            'metrics/mAP50(B)': map50,
            'metrics/mAP50-95(B)': map5095,
            ...test,
        },
    },
});

/** The rows of one role this job holds, oldest first. */
const rowsOf = (role) => select(
    `SELECT id, hash, training_run_id, size_mb, path, metadata
       FROM artifacts WHERE job_id = :jobId AND artifact_type = :role ORDER BY id`,
    { jobId: made.jobId, role }
);

const runOf = async () => (await select('SELECT id FROM training_runs WHERE job_id = :jobId', { jobId: made.jobId }))[0];

const held = (sha256) => fs.existsSync(path.join(ARTIFACT_DIRECTORY, sha256));

const spec = () => ({
    engine: 'marp_training',
    model: { name: 'yolo11m.pt', sha256: 'b'.repeat(64), url: '/api/v2/model/1/artifact', ml_model_id: made.parentId },
    dataset: { dataset_id: made.datasetId },
    params: { epochs: 30 },
});

beforeAll(async () => {
    // A poll takes the head of the whole queue, so it must hold nothing but this job.
    const [queued] = await select("SELECT COUNT(*)::int AS n FROM gpu_jobs WHERE state = 'queued'");
    if (queued.n > 0) throw new Error(`${queued.n} GPU job(s) are already queued here; this suite polls the queue.`);

    const [dataset] = await db.sequelize.query(
        `INSERT INTO datasets (name, location, num_samples, num_classes, source, status,
                               archive_path, archive_sha256, archive_bytes, created_at, updated_at)
         VALUES (:name, 'test', 10, 1, 'test', 'ready', :p, :s, 1024, now(), now())
         RETURNING id`,
        { replacements: { name: `jest-epochart-dataset-${runId}`, p: `datasets/${'a'.repeat(64)}.tar`, s: 'a'.repeat(64) },
            type: db.Sequelize.QueryTypes.INSERT, logging: false }
    );
    made.datasetId = dataset[0].id;

    // Registration gives a model the dataset's species, by id.
    await db.sequelize.query(
        `INSERT INTO dataset_classes (dataset_id, species_id, class_index, created_at, updated_at)
         SELECT :id, id, 0, now(), now() FROM species WHERE comname = 'Lingcod' ORDER BY id LIMIT 1`,
        { replacements: { id: made.datasetId }, logging: false }
    );

    const [parent] = await db.sequelize.query(
        `INSERT INTO ml_models (name, model_type, architecture_version, status, created_at, updated_at)
         VALUES (:name, 'detection', 'yolo11m', 'active', now(), now()) RETURNING id`,
        { replacements: { name: `jest-epochart-parent-${runId}` }, type: db.Sequelize.QueryTypes.INSERT, logging: false }
    );
    made.parentId = parent[0].id;

    const enrolled = await global.api.post('/api/v2/gpu/workers/enrol').send({
        local_id: `jest-epochart-local-${runId}`, name: `jest-epochart-${runId}`, slot_count: 1,
        worker_version: '0.0.1-jest', capabilities: { gpus: [], engines: ['marp_training'] },
    });
    made.workerId = enrolled.body.worker_id;

    const submitted = await global.api.post('/api/v2/gpu/jobs').send({ kind: 'training', priority: 9200, spec: spec() });
    made.jobId = submitted.body.jobs[0].id;

    const leased = await global.api.post('/api/v2/gpu/poll')
        .send({ worker_id: made.workerId, slot_indexes: [0], wait_seconds: 0, capabilities: { gpus: [] } });
    expect(leased.body.job_id).toBe(made.jobId);
    made.attemptId = leased.body.attempt_id;
    made.leaseEpoch = leased.body.lease_epoch;
});

afterAll(async () => {
    const drop = (sql, replacements) => db.sequelize.query(sql, { replacements, logging: false });
    const run = made.jobId ? await runOf() : null;

    if (run) {
        const models = await select('SELECT id, storage_path FROM ml_models WHERE training_run_id = :id', { id: run.id });
        for (const model of models) {
            await drop('DELETE FROM model_species WHERE model_id = :id', { id: model.id });
            await drop('DELETE FROM ml_models WHERE id = :id', { id: model.id });
            // `models/<name>/weights/<name>.pt`: the model's own directory goes.
            if (model.storage_path) {
                fs.rmSync(path.dirname(path.dirname(path.resolve(storageRoot(), model.storage_path))), { recursive: true, force: true });
            }
        }
    }
    if (made.jobId) {
        await drop('DELETE FROM artifacts WHERE job_id = :id', { id: made.jobId });
        await drop('DELETE FROM epochs WHERE training_run_id IN (SELECT id FROM training_runs WHERE job_id = :id)', { id: made.jobId });
        await drop('DELETE FROM training_runs WHERE job_id = :id', { id: made.jobId });
        await drop('DELETE FROM gpu_job_events WHERE attempt_id IN (SELECT id FROM gpu_job_attempts WHERE job_id = :id)', { id: made.jobId });
        await drop('DELETE FROM gpu_job_attempts WHERE job_id = :id', { id: made.jobId });
        await drop('DELETE FROM gpu_jobs WHERE id = :id', { id: made.jobId });
    }
    for (const sha256 of hashes) {
        await drop('DELETE FROM gpu_artifacts_staging WHERE sha256 = :sha256', { sha256 });
        fs.rmSync(path.join(ARTIFACT_DIRECTORY, sha256), { force: true });
    }
    if (made.workerId) {
        await drop('DELETE FROM gpu_worker_samples WHERE worker_id = :id', { id: made.workerId });
        await drop('DELETE FROM gpu_workers WHERE id = :id', { id: made.workerId });
    }
    if (made.parentId) await drop('DELETE FROM ml_models WHERE id = :id', { id: made.parentId });
    if (made.datasetId) {
        await drop('DELETE FROM dataset_classes WHERE dataset_id = :id', { id: made.datasetId });
        await drop('DELETE FROM datasets WHERE id = :id', { id: made.datasetId });
    }
});

describe('the suggested epoch (#391)', () => {

    test('is the highest validation fitness, 0.1 x mAP50 + 0.9 x mAP50-95, on the eval split', () => {
        expect(epochFitness({ map50: 0.8, map5095: 0.4 })).toBeCloseTo(0.44, 10);

        // Epoch 3 has the best mAP50, epoch 2 the best mAP50-95, which the rule weights nine to one.
        expect(suggestedEpoch([
            { epoch_number: 1, map50: 0.5, map5095: 0.30 },
            { epoch_number: 2, map50: 0.6, map5095: 0.40 },
            { epoch_number: 3, map50: 0.9, map5095: 0.35 },
        ])).toBe(2);
    });

    test('never reads the held-out score, and the earlier epoch wins a tie', () => {
        expect(suggestedEpoch([
            { epoch_number: 4, map50: 0.5, map5095: 0.3, test_map50: 0.1, test_map5095: 0.1 },
            { epoch_number: 5, map50: 0.5, map5095: 0.3, test_map50: 0.99, test_map5095: 0.99 },
        ])).toBe(4);
    });

    test('is null when no epoch has both eval figures', () => {
        expect(suggestedEpoch([{ epoch_number: 1, map50: null, map5095: 0.3 }])).toBeNull();
        expect(suggestedEpoch([])).toBeNull();
    });
});

describe('an artifact event records the file mid-run (#391)', () => {

    test('records an epoch_weights row the moment its bytes are staged, tied to its run and epoch', async () => {
        const sha256 = await stage('epoch-1-weights');

        const response = await send([epochEvent(1), artifactEvent('epoch_weights', sha256, 1)]);
        expect(response.status).toBe(200);
        expect(response.body.accepted).toBe(2);

        const rows = await rowsOf('epoch_weights');
        expect(rows).toHaveLength(1);

        const [row] = rows;
        expect(row.hash).toBe(sha256);
        expect(row.path).toBe(`gpu-artifacts/${sha256}`);
        expect(row.training_run_id).toBe((await runOf()).id);
        expect(row.size_mb * 1024 * 1024).toBeCloseTo(Buffer.byteLength(`epoch-1-weights-${runId}`), 3);
        expect(row.metadata).toMatchObject({
            role: 'epoch_weights', sha256, epoch: 1,
            attempt_id: made.attemptId, worker_id: made.workerId, lease_epoch: made.leaseEpoch,
        });
    });

    test('keeps the event and records nothing when the bytes are not staged', async () => {
        const absent = crypto.createHash('sha256').update(`never-uploaded-${runId}`).digest('hex');
        const event = artifactEvent('epoch_weights', absent, 2);

        const response = await send([event]);
        expect(response.status).toBe(200);
        expect(response.body.accepted).toBe(1);

        const kept = await select('SELECT kind, payload FROM gpu_job_events WHERE attempt_id = :a AND seq = :s',
            { a: made.attemptId, s: event.seq });
        expect(kept).toHaveLength(1);
        expect(kept[0].kind).toBe('artifact');
        expect(kept[0].payload.sha256).toBe(absent);

        expect(await select('SELECT 1 FROM artifacts WHERE hash = :h', { h: absent })).toHaveLength(0);
    });

    test('records nothing when the staging row is there and the file is not', async () => {
        const sha256 = await stage('staged-then-lost');
        fs.rmSync(path.join(ARTIFACT_DIRECTORY, sha256), { force: true });

        expect((await send([artifactEvent('epoch_weights', sha256, 2)])).status).toBe(200);
        expect(await select('SELECT 1 FROM artifacts WHERE hash = :h', { h: sha256 })).toHaveLength(0);
    });

    test('is idempotent on job, role and hash', async () => {
        const [first] = await rowsOf('epoch_weights');

        // The same bytes named again under a new seq, and the same event replayed.
        const again = artifactEvent('epoch_weights', first.hash, 1);
        expect((await send([again])).body.accepted).toBe(1);
        expect((await send([again])).body.duplicates).toBe(1);

        expect(await rowsOf('epoch_weights')).toHaveLength(1);
    });

    test('refuses a malformed artifact event, writing nothing from the batch', async () => {
        const before = (await select('SELECT COUNT(*)::int AS n FROM gpu_job_events WHERE attempt_id = :a', { a: made.attemptId }))[0].n;

        const response = await send([epochEvent(2), { seq: seq++, kind: 'artifact', payload: { role: 'epoch_weights', epoch: 2 } }]);
        expect(response.status).toBe(400);

        const after = (await select('SELECT COUNT(*)::int AS n FROM gpu_job_events WHERE attempt_id = :a', { a: made.attemptId }))[0].n;
        expect(after).toBe(before);
    });
});

describe('the held-out score of every epoch (#391)', () => {

    test('fills the test_ columns from the metric event, beside the eval ones', async () => {
        const response = await send([epochEvent(2, {
            map50: 0.61, map5095: 0.6,
            test: { 'test/precision': 0.51, 'test/recall': 0.42, 'test/mAP50': 0.33, 'test/mAP50-95': 0.24 },
        })]);
        expect(response.status).toBe(200);

        const [epoch] = await select(
            'SELECT * FROM epochs WHERE training_run_id = :run AND epoch_number = 2', { run: (await runOf()).id }
        );
        expect(epoch.map50).toBeCloseTo(0.61, 10);
        expect(epoch.map5095).toBeCloseTo(0.6, 10);
        expect(epoch.test_precision).toBeCloseTo(0.51, 10);
        expect(epoch.test_recall).toBeCloseTo(0.42, 10);
        expect(epoch.test_map50).toBeCloseTo(0.33, 10);
        expect(epoch.test_map5095).toBeCloseTo(0.24, 10);

        // An epoch scored only on eval leaves them null, not zero.
        const [first] = await select('SELECT * FROM epochs WHERE training_run_id = :run AND epoch_number = 1', { run: (await runOf()).id });
        expect(first.test_map50).toBeNull();
    });
});

describe('a resume point recorded mid-run (#391)', () => {

    const resumes = [];

    test('is the checkpoint the next lease names, newest first', async () => {
        resumes.push(await stage('resume-1'));
        await send([artifactEvent('resume', resumes[0], 1)]);
        expect((await gpuService.resolveSpecForLease(spec(), made.workerId, made.jobId)).resume)
            .toEqual({ url: `/api/v2/gpu/jobs/${made.jobId}/checkpoint`, sha256: resumes[0] });

        resumes.push(await stage('resume-2'));
        await send([artifactEvent('resume', resumes[1], 2)]);
        expect((await gpuService.resolveSpecForLease(spec(), made.workerId, made.jobId)).resume.sha256).toBe(resumes[1]);
    });

    test('keeps the newest two, and leaves a file another row still names', async () => {
        // Another row names the first checkpoint's bytes, so they must outlive its resume row.
        await db.sequelize.query(
            `INSERT INTO artifacts (job_id, artifact_type, path, hash, metadata, created_at, updated_at)
             VALUES (:jobId, 'jest_shared', :p, :h, '{}', now(), now())`,
            { replacements: { jobId: made.jobId, p: `gpu-artifacts/${resumes[0]}`, h: resumes[0] }, logging: false }
        );

        resumes.push(await stage('resume-3'));
        await send([artifactEvent('resume', resumes[2], 3)]);

        expect((await rowsOf('resume')).map((row) => row.hash)).toEqual([resumes[1], resumes[2]]);
        expect(held(resumes[0])).toBe(true);
        expect(await select('SELECT 1 FROM gpu_artifacts_staging WHERE sha256 = :h', { h: resumes[0] })).toHaveLength(1);
    });

    test('deletes the file and its staging row once no row names it', async () => {
        resumes.push(await stage('resume-4'));
        await send([artifactEvent('resume', resumes[3], 4)]);

        expect((await rowsOf('resume')).map((row) => row.hash)).toEqual([resumes[2], resumes[3]]);
        expect(held(resumes[1])).toBe(false);
        expect(await select('SELECT 1 FROM gpu_artifacts_staging WHERE sha256 = :h', { h: resumes[1] })).toHaveLength(0);

        // And the lease still hands out the newest.
        expect((await gpuService.resolveSpecForLease(spec(), made.workerId, made.jobId)).resume.sha256).toBe(resumes[3]);
    });
});

describe('epoch weights rotate, keeping the suggested and the registered (#391)', () => {

    const weights = new Map();
    let registeredId;

    test('epoch 2 is recorded; epoch 3 is registered as a model through the run\'s registration', async () => {
        weights.set(1, (await rowsOf('epoch_weights'))[0].hash);

        // Epoch 2 already has the best eval fitness (0.61 / 0.6); epoch 3 is ordinary.
        weights.set(2, await stage('epoch-2-weights'));
        weights.set(3, await stage('epoch-3-weights'));
        await send([artifactEvent('epoch_weights', weights.get(2), 2), epochEvent(3), artifactEvent('epoch_weights', weights.get(3), 3)]);

        const run = await runOf();
        const registered = await global.api.post(`/api/v2/training_run/${run.id}/epochs/3/register`);
        expect(registered.status).toBe(200);
        expect(registered.body.existing).toBe(false);
        registeredId = registered.body.model.id;

        const [model] = await select('SELECT * FROM ml_models WHERE id = :id', { id: registeredId });
        expect(model.artifact_sha256).toBe(weights.get(3));
        expect(model.training_run_id).toBe(run.id);
        expect(model.parent_model_id).toBe(made.parentId);
        expect(model.preferred).toBe(false);
        expect(model.name).toMatch(/-epoch-3$/);
        expect(fs.existsSync(path.resolve(storageRoot(), model.storage_path))).toBe(true);

        const species = await select('SELECT species_id FROM model_species WHERE model_id = :id', { id: registeredId });
        const wanted = await select('SELECT species_id FROM dataset_classes WHERE dataset_id = :id', { id: made.datasetId });
        expect(species).toEqual(wanted);

        // The same epoch again is the same model.
        const again = await global.api.post(`/api/v2/training_run/${run.id}/epochs/3/register`);
        expect(again.body).toEqual({ model: { id: registeredId, name: model.name }, existing: true });
    });

    test('keeps the newest twenty, the suggested epoch and the registered one, never by the held-out score', async () => {
        for (let epoch = 4; epoch <= 23; epoch += 1) {
            weights.set(epoch, await stage(`epoch-${epoch}-weights`));
            // Epoch 5 has by far the best held-out score; it must not be what is kept for.
            const test = epoch === 5 ? { 'test/mAP50': 0.99, 'test/mAP50-95': 0.99 } : {};
            await send([epochEvent(epoch, { test }), artifactEvent('epoch_weights', weights.get(epoch), epoch)]);
        }

        const kept = (await rowsOf('epoch_weights')).map((row) => Number(row.metadata.epoch)).sort((a, b) => a - b);
        expect(kept).toEqual([2, 3, ...Array.from({ length: 20 }, (_, i) => i + 4)]);

        expect(held(weights.get(1))).toBe(false);
        expect(held(weights.get(2))).toBe(true);
        expect(held(weights.get(3))).toBe(true);
    });

    test('the dashboard read lists the held epochs, the suggestion and the registered model', async () => {
        const run = await runOf();
        const read = await global.api.get(`/api/v2/training_run/${run.id}/epochs/weights`);
        expect(read.status).toBe(200);
        expect(read.body.suggested_epoch).toBe(2);

        const numbers = read.body.epochs.map((one) => one.epoch_number);
        expect(numbers).toEqual([2, 3, ...Array.from({ length: 20 }, (_, i) => i + 4)]);

        const third = read.body.epochs.find((one) => one.epoch_number === 3);
        expect(third.model).toEqual({ id: registeredId, name: expect.stringMatching(/-epoch-3$/) });
        expect(third.sha256).toBe(weights.get(3));
        expect(read.body.epochs.find((one) => one.epoch_number === 4).model).toBeNull();
    });

    test('an epoch rotated out, or not an epoch, cannot be registered', async () => {
        const run = await runOf();
        expect((await global.api.post(`/api/v2/training_run/${run.id}/epochs/1/register`)).status).toBe(404);
        expect((await global.api.post(`/api/v2/training_run/${run.id}/epochs/x/register`)).status).toBe(400);
    });

    test('the run still registers its end-of-run weights when it finishes', async () => {
        const final = await stage('final-weights');

        const published = await global.api.post(`/api/v2/gpu/attempts/${made.attemptId}/result`).send({
            worker_id: made.workerId, lease_epoch: made.leaseEpoch, outcome: 'succeeded',
            artifacts: [{ sha256: final, role: 'weights' }],
        });
        expect(published.status).toBe(200);

        const models = await select('SELECT id, artifact_sha256 FROM ml_models WHERE training_run_id = :id ORDER BY id',
            { id: (await runOf()).id });
        expect(models.map((model) => model.artifact_sha256)).toEqual([weights.get(3), final]);
    });
});
