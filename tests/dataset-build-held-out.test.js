/**
 * A build keeps held-out dive-lines in `test`, divides the rest by whole line, and says
 * so when there is no held-out line to score on.
 *
 * The planner's rules are tested in milliseconds in `tests/dataset-build-plan.test.js`;
 * this is the route, the estimate and the runner together, with the media server stubbed,
 * so the list in `held_out_dive_lines` is shown to reach a real build's membership and
 * notes. Every row it makes -- the project, sessions, observations, the held-out row,
 * the datasets and jobs -- it removes again.
 *
 * Refs MarineAppliedResearch/MARP_API#268 (R1, R2, R6).
 *
 * @fileoverview Integration tests for held-out dive-lines in a dataset build.
 * @author Isaac Travers
 * @module tests/dataset-build-held-out
 */

const fs = require('fs');
const path = require('path');

const db = require('../model');
const jellyfin = require('../repository/jellyfin.repository');
const extraction = require('../service/thumbnail-extraction.service');
const buildService = require('../service/dataset-build.service');

const fixture = require('./fixtures/dataset-build-fixture');

const { QueryTypes } = db.Sequelize;

/** Distinguishes this run's fixtures in a shared database. */
const runId = Date.now();

/** The dive number every line here shares, unique to this run: lines are named by it. */
const dive = `H${String(runId).slice(-6)}`;

/** The corpus, from the shared fixture. */
let seeded;

/** Session ids by name: the held-out line, the same numbers a year later, three others. */
const sessions = {};

/** A line holding the only species-C track, kept out of `sessions` so other tests never see it. */
let lineE;

/** Observation ids on the held-out line. */
const heldOutObservations = [];

/** What this file created beyond the fixture, removed in `afterAll`. */
const made = { datasetIds: [], jobIds: [], archives: [], heldOutId: null, workerCreated: false };

function q(sql, replacements = {}) {
    return db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
}

/**
 * A session on one dive-line of the fixture's project.
 *
 * @async
 * @param {string} line - `sessions.line`.
 * @returns {Promise<number>} The session id, recorded for the fixture's cleanup.
 */
async function lineSession(line) {
    const [session] = await q(
        `INSERT INTO sessions (project_id, user_id, dive, line, "lineId", type, "createdAt", "updatedAt")
         VALUES (:projectId, NULL, :dive, :line, :lineId, 'transect', NOW(), NOW())
         RETURNING session_id`,
        { projectId: seeded.projectId, dive, line, lineId: `JHO-${line}-${runId}` }
    );

    seeded.sessionIds.push(session.session_id);

    return session.session_id;
}

/**
 * One observation with a short track, in a video whose name carries its year.
 *
 * @async
 * @param {number} sessionId - Its session.
 * @param {string} video - Its video, named like CAMPA's.
 * @param {number} speciesId - Its species.
 * @param {number} first - Its first frame.
 * @returns {Promise<number>} The observation id.
 */
async function trackIn(sessionId, video, speciesId, first) {
    const id = await fixture.addObservation(seeded, { obsID: first, speciesId, video, sessionId });

    await fixture.addKeyframes(seeded, id, [first, first + 2]);

    return id;
}

/**
 * Queue a build through the route and put it at the head of the queue.
 *
 * @async
 * @param {Object} body - The request body.
 * @returns {Promise<Object>} `{dataset, job}`.
 */
async function queueBuild(body) {
    const response = await global.api.post('/api/v2/dataset/build').send(body);

    expect(response.status).toBe(201);

    made.datasetIds.push(response.body.dataset.id);
    made.jobIds.push(response.body.job.id);

    await db.sequelize.query('UPDATE gpu_jobs SET priority = 5000 WHERE id = :id', {
        replacements: { id: response.body.job.id },
    });

    return response.body;
}

/**
 * Queue a build and run it with the media server stubbed.
 *
 * @async
 * @param {Object} body - The request body.
 * @returns {Promise<Object>} `{datasetId, built}`.
 */
async function build(body) {
    const stub = fixture.stubExtraction({ jellyfin, extraction });

    try {
        const queued = await queueBuild(body);
        const built = await buildService.runOne();

        expect(built.reason).toBeUndefined();
        expect(built.jobId).toBe(queued.job.id);

        made.archives.push(path.join(buildService.ARCHIVE_DIRECTORY, `${built.archive.sha256}.tar`));

        return { datasetId: queued.dataset.id, built };
    } finally {
        stub.restore();
    }
}

/** Every session but the held-out line's. */
const others = () => [sessions.nextYear, sessions.b, sessions.c, sessions.d];

beforeAll(async () => {
    const [worker] = await q("SELECT id FROM gpu_workers WHERE local_id = 'marp-api-internal'");

    made.workerCreated = !worker;

    seeded = await fixture.seedCorpus(runId);

    const [speciesA, speciesB] = seeded.speciesIds;

    /* The held-out line, 2024, in two spellings of one video -- as dive 10 line 1220 is
       recorded in CAMPA -- so both have to be found by line rather than by video. */
    sessions.heldOut = await lineSession('350');
    heldOutObservations.push(await trackIn(sessions.heldOut, `jest-${runId}-20240801_185533 Fwd.mp4`, speciesA, 100));
    heldOutObservations.push(await trackIn(sessions.heldOut, `jest-${runId}-20240801_185533_Fwd`, speciesB, 900));

    /* The same dive and line numbers a year later: a different line, not held out. */
    sessions.nextYear = await lineSession('350');
    await trackIn(sessions.nextYear, `jest-${runId}-20250801_101010 Fwd.mp4`, speciesA, 100);

    // Three more 2024 lines to divide between train and eval.
    for (const [key, line] of [['b', '410'], ['c', '420'], ['d', '430']]) {
        sessions[key] = await lineSession(line);
        await trackIn(sessions[key], `jest-${runId}-20240802_1${line}00 Fwd.mp4`, speciesA, 100);
        await trackIn(sessions[key], `jest-${runId}-20240802_1${line}00 Fwd.mp4`, speciesB, 5000);
    }

    // Species C on one line only: it can have no validation tracks (A10).
    lineE = await lineSession('440');
    await trackIn(lineE, `jest-${runId}-20240803_144000 Fwd.mp4`, seeded.speciesIds[2], 100);

    const [row] = await q(
        `INSERT INTO held_out_dive_lines (project_id, year, dive, line, reason)
         VALUES (:projectId, 2024, :dive, '350', 'jest') RETURNING id`,
        { projectId: seeded.projectId, dive }
    );

    made.heldOutId = row.id;
}, 60000);

afterAll(async () => {
    if (made.datasetIds.length) {
        for (const table of ['dataset_observations', 'dataset_classes', 'dataset_splits', 'dataset_split_species']) {
            await db.sequelize.query(`DELETE FROM ${table} WHERE dataset_id IN (:ids)`, {
                replacements: { ids: made.datasetIds },
            });
        }
    }

    if (made.jobIds.length) {
        await db.sequelize.query('DELETE FROM gpu_job_attempts WHERE job_id IN (:ids)', { replacements: { ids: made.jobIds } });
        await db.sequelize.query('DELETE FROM gpu_jobs WHERE id IN (:ids)', { replacements: { ids: made.jobIds } });
    }

    fixture.removePictures(made.datasetIds);

    if (made.datasetIds.length) {
        await db.sequelize.query('DELETE FROM datasets WHERE id IN (:ids)', { replacements: { ids: made.datasetIds } });
    }

    if (made.heldOutId) {
        await db.sequelize.query('DELETE FROM held_out_dive_lines WHERE id = :id', { replacements: { id: made.heldOutId } });
    }

    if (made.workerCreated) {
        await db.sequelize.query("DELETE FROM gpu_workers WHERE local_id = 'marp-api-internal'");
    }

    for (const archive of made.archives) {
        if (fs.existsSync(archive)) fs.rmSync(archive, { force: true });
    }

    await fixture.removeCorpus(seeded);
});

describe('held-out dive-lines in a build (#268)', () => {

    test('R1: the estimate puts the held-out line in test, and names it', async () => {
        const answer = await global.api.post('/api/v2/dataset/build/estimate').send({
            filters: { session: Object.values(sessions) },
            splits: { train: 0.75, eval: 0.25 },
        });

        expect(answer.status).toBe(200);
        expect(answer.body.held_out).toEqual({
            observations: 2,
            lines: [{ project_id: seeded.projectId, year: 2024, dive, line: '350' }],
            message: null,
        });
        // Three frames a track, two tracks on the line.
        expect(answer.body.per_split.test).toBe(6);
        expect(answer.body.notes).toBeNull();
    });

    test('R1, R2: a build puts every held-out observation in test, and divides the rest by whole line', async () => {
        const { datasetId } = await build({
            name: `Jest Held Out ${runId}`,
            filters: { session: Object.values(sessions) },
            splits: { train: 0.75, eval: 0.25 },
        });

        const members = await q(
            `SELECT dob.observation_id, dob.inclusion_type AS split, o.session_id
               FROM dataset_observations dob JOIN observations o ON o.observation_id = dob.observation_id
              WHERE dob.dataset_id = :id`,
            { id: datasetId }
        );

        const test = members.filter((m) => m.split === 'test').map((m) => m.observation_id).sort();

        expect(test).toEqual([...heldOutObservations].sort());

        // Every session -- every line here -- sits in exactly one split.
        const splitsOf = new Map();

        for (const m of members) {
            if (!splitsOf.has(m.session_id)) splitsOf.set(m.session_id, new Set());
            splitsOf.get(m.session_id).add(m.split);
        }
        for (const set of splitsOf.values()) expect(set.size).toBe(1);

        // Held-out lines never reach train or eval.
        expect(splitsOf.get(sessions.heldOut)).toEqual(new Set(['test']));
        expect(splitsOf.get(sessions.nextYear).has('test')).toBe(false);
    }, 120000);

    test('R6: an estimate with no held-out line says so', async () => {
        const answer = await global.api.post('/api/v2/dataset/build/estimate').send({
            filters: { session: others() },
            splits: { train: 0.75, eval: 0.25 },
        });

        expect(answer.status).toBe(200);
        expect(answer.body.per_split.test).toBeUndefined();
        expect(answer.body.held_out.observations).toBe(0);
        expect(answer.body.held_out.message).toMatch(/no observation in this selection comes from a held-out dive-line/i);
        expect(answer.body.notes).toBe(answer.body.held_out.message);
    });

    test('R6: a build with no held-out line writes it into the dataset notes', async () => {
        const { datasetId } = await build({
            name: `Jest No Held Out ${runId}`,
            filters: { session: others() },
            splits: { train: 0.75, eval: 0.25 },
        });

        const response = await global.api.get(`/api/v2/dataset/${datasetId}`);

        expect(response.status).toBe(200);
        expect(response.body.notes).toMatch(/cannot be scored on unseen dives/);
    }, 120000);

    test('subsets: the held-out line goes to test whatever its subset said; other test requests go to validation', async () => {
        const answer = await global.api.post('/api/v2/dataset/build/estimate').send({
            subsets: [
                { filters: { session: [sessions.heldOut, sessions.b] }, split: 'train' },
                { filters: { session: [sessions.c] }, split: 'test' },
            ],
        });

        expect(answer.status).toBe(200);
        expect(answer.body.per_split).toEqual({ train: 6, test: 6, eval: 6 });
        expect(answer.body.notes).toMatch(/went to validation/);
    });

    test('A10: a species on one line is named as having no validation tracks', async () => {
        const answer = await global.api.post('/api/v2/dataset/build/estimate').send({
            filters: { session: [sessions.b, sessions.c, sessions.d, lineE] },
            splits: { train: 0.75, eval: 0.25 },
        });

        expect(answer.status).toBe(200);
        expect(answer.body.validation.missing).toEqual([
            { species_id: seeded.speciesIds[2], comname: seeded.names.C, reason: 'all on one line' },
        ]);
        expect(answer.body.notes).toContain(`No validation tracks: ${seeded.names.C}, all on one line.`);
        // Both species on several lines did get validation.
        expect(answer.body.per_split.eval).toBeGreaterThan(0);
    });
});
