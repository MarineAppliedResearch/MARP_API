/**
 * What `GET /gpu/runs` and its three levels answer: inference grouped into runs, one survey
 * by one model, opening onto dives, lines and pieces (#268).
 *
 * Isaac: *"Queuing up a job and having 2,360 things to look at is ridiculously too much."*
 * The grouping is MARP's, so this is where it is proved: the survey read from the session's
 * own rows, the counts by state, dives and lines counted by how their own pieces stand, the
 * live order, and each level of the drill-down.
 *
 * **Seeded here, in a project of its own**, because the development database holds
 * thousands of real jobs and CI holds none; a run is keyed by its project, so nothing real
 * can join one of these. **No seeded job can be leased** while the GPU pool is live: every
 * queued piece has spent its attempts and sits at the bottom of the queue, as in
 * `gpu-batch-list`.
 *
 * @fileoverview Route tests for the run list and its drill-down.
 * @author Isaac Travers
 * @module tests/gpu-run-list
 */

const { QueryTypes } = require('sequelize');

const db = require('../model');

/** Unique per run, in the project's name and every seeded job's. @type {string} */
const marker = `runlist-${Date.now()}`;

/** Two model ids no registry row holds; the spec carries their names. */
const MODEL_A = 987654;
const MODEL_B = 987655;

/** What this file created, removed in afterAll. */
const createdJobIds = [];
const createdSessionIds = [];
let project = null;
let worker = null;

/** Seeded rows by name. @type {Object} */
const seeded = {};

function query(sql, replacements = {}) {
    return db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

/** A session of this file's project, on one dive and line. */
async function session(dive, line) {
    const [row] = await query(
        `INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
         VALUES (:projectId, :dive, :line, :line, 'Invert', NOW(), NOW())
         RETURNING session_id`,
        { projectId: project.project_id, dive, line }
    );
    createdSessionIds.push(row.session_id);
    return row.session_id;
}

/**
 * Insert one inference piece, or a job of another kind, exactly as an assertion needs it.
 *
 * @returns {Promise<number>} The job's id.
 */
async function job({ kind = 'inference', sessionId = null, model = MODEL_A, state, start = 0, createdAgo, finishedAgo = null }) {
    const queued = state === 'queued';
    const spec = kind === 'inference'
        ? {
            engine: 'marp_tracking',
            model: { ml_model_id: model, name: `${marker}-model-${model}` },
            session: { session_id: sessionId },
            video: { url: `http://jest.invalid/${marker}.mp4`, source_name: `${marker}.mp4` },
            range: { start_frame: start, end_frame: start + 1000 },
        }
        : { engine: 'ultralytics_train' };

    const [row] = await query(
        `INSERT INTO gpu_jobs (kind, spec, state, priority, attempts_made, max_attempts,
                               name, created_at, updated_at, finished_at)
         VALUES (:kind, CAST(:spec AS jsonb), :state, :priority, :attempts, 1, :name,
                 NOW() - (:createdAgo * INTERVAL '1 minute'), NOW(),
                 CASE WHEN :finishedAgo::int IS NULL THEN NULL
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END)
         RETURNING id`,
        {
            kind,
            spec: JSON.stringify(spec),
            state,
            // Never leasable: attempts spent, and last in the queue besides.
            priority: queued ? -1000000 : 0,
            attempts: queued ? 1 : 0,
            name: `${marker} ${kind}`,
            createdAgo,
            finishedAgo,
        }
    );

    createdJobIds.push(row.id);
    return row.id;
}

/** An attempt on a job, with progress and what it covered. */
async function attempt(jobId, { state, leasedAgo, done = null, through = null, finishedAgo = null }) {
    await query(
        `INSERT INTO gpu_job_attempts
                (job_id, worker_id, slot_index, lease_epoch, state, leased_at, lease_expires_at,
                 last_heartbeat_at, progress_done, progress_total, progress_unit,
                 completed_through_frame, finished_at)
         VALUES (:jobId, :workerId, 0, 1, :state, NOW() - (:leasedAgo * INTERVAL '1 minute'),
                 NOW() + INTERVAL '1 hour',
                 CASE WHEN :finishedAgo::int IS NULL THEN NOW()
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END,
                 :done, 1000, 'frames', :through,
                 CASE WHEN :finishedAgo::int IS NULL THEN NULL
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END)`,
        { jobId, workerId: worker.id, state, leasedAgo, done, through, finishedAgo }
    );
}

const runA = () => `${project.project_id}:${MODEL_A}`;
const runB = () => `${project.project_id}:${MODEL_B}`;

/** Ask the run list, narrowed to this file's jobs. */
function list(params = {}) {
    return global.api.get('/api/v2/gpu/runs').query({ search: marker, ...params });
}

beforeAll(async () => {
    [project] = await query(
        `INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id, name`,
        { name: `${marker} survey` }
    );
    [worker] = await query(
        `INSERT INTO gpu_workers (local_id, name, state, slot_count, enrolled_at)
         VALUES (:localId, :name, 'online', 1, NOW())
         RETURNING id, name`,
        { localId: `${marker}-local`, name: `${marker}-worker` }
    );

    const line10 = await session('2', '10');
    const line20 = await session('2', '20');
    const dive10 = await session('10', '5');
    const dive4b = await session('4B', '1');

    /* Run A, running. Dive 2: line 10 finished, line 20 halfway through its first piece.
       Dive 10: one piece succeeded and one failed -- issues. Dive 4B: waiting. */
    const done1 = await job({ sessionId: line10, state: 'succeeded', start: 0, createdAgo: 120, finishedAgo: 70 });
    const done2 = await job({ sessionId: line10, state: 'succeeded', start: 1000, createdAgo: 120, finishedAgo: 65 });
    seeded.running = await job({ sessionId: line20, state: 'leased', start: 0, createdAgo: 120 });
    seeded.waiting = await job({ sessionId: line20, state: 'queued', start: 1000, createdAgo: 120 });
    const issueOk = await job({ sessionId: dive10, state: 'succeeded', start: 0, createdAgo: 120, finishedAgo: 60 });
    const issueBad = await job({ sessionId: dive10, state: 'failed', start: 1000, createdAgo: 120, finishedAgo: 61 });
    await job({ sessionId: dive4b, state: 'queued', start: 0, createdAgo: 120 });
    await job({ sessionId: dive4b, state: 'queued', start: 1000, createdAgo: 120 });

    await attempt(done1, { state: 'succeeded', leasedAgo: 100, done: 1000, through: 1000, finishedAgo: 70 });
    await attempt(done2, { state: 'succeeded', leasedAgo: 90, done: 1000, through: 2000, finishedAgo: 65 });
    await attempt(seeded.running, { state: 'running', leasedAgo: 30, done: 500 });
    await attempt(issueOk, { state: 'succeeded', leasedAgo: 80, done: 1000, through: 1000, finishedAgo: 60 });
    await attempt(issueBad, { state: 'failed', leasedAgo: 80, done: 100, finishedAgo: 61 });

    // Run B, finished: one line, both pieces done, twenty minutes ago.
    for (const start of [0, 1000]) {
        const id = await job({ sessionId: line10, model: MODEL_B, state: 'succeeded', start, createdAgo: 50, finishedAgo: 20 });
        await attempt(id, { state: 'succeeded', leasedAgo: 40, done: 1000, through: start + 1000, finishedAgo: 20 });
    }

    // A training job is a row of its own, cancelled five minutes ago.
    seeded.training = await job({ kind: 'training', state: 'cancelled', createdAgo: 10, finishedAgo: 5 });
});

afterAll(async () => {
    if (createdJobIds.length) {
        await db.sequelize.query(
            `DELETE FROM gpu_job_events
              WHERE attempt_id IN (SELECT id FROM gpu_job_attempts WHERE job_id IN (:ids))`,
            { replacements: { ids: createdJobIds } }
        );
        await db.sequelize.query('DELETE FROM gpu_job_attempts WHERE job_id IN (:ids)', { replacements: { ids: createdJobIds } });
        await db.sequelize.query('DELETE FROM gpu_jobs WHERE id IN (:ids)', { replacements: { ids: createdJobIds } });
    }
    if (createdSessionIds.length) {
        await db.sequelize.query('DELETE FROM sessions WHERE session_id IN (:ids)', { replacements: { ids: createdSessionIds } });
    }
    if (project) {
        await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', { replacements: { id: project.project_id } });
    }
    if (worker) {
        await db.sequelize.query('DELETE FROM gpu_workers WHERE id = :id', { replacements: { id: worker.id } });
    }
});

describe('one row per survey by model', () => {
    test('a run is a survey and a model; a training job is a row of its own', async () => {
        const response = await list();

        expect(response.status).toBe(200);
        expect(response.body.total).toBe(3);
        expect(response.body.runs.map((one) => one.key).sort())
            .toEqual([runA(), runB(), `job-${seeded.training}`].sort());

        const training = response.body.runs.find((one) => one.key === `job-${seeded.training}`);
        expect(training.is_run).toBe(false);
        expect(training.kind).toBe('training');
        expect(training.job.id).toBe(seeded.training);
    });

    test('the survey comes from the session, the model from the spec', async () => {
        const a = (await list()).body.runs.find((one) => one.key === runA());

        expect(a.is_run).toBe(true);
        expect(a.survey).toBe(project.name);
        expect(a.project_id).toBe(project.project_id);
        expect(a.ml_model_id).toBe(MODEL_A);
        expect(a.model).toBe(`${marker}-model-${MODEL_A}`);
    });

    test('a run counts its pieces by state and its frames', async () => {
        const a = (await list()).body.runs.find((one) => one.key === runA());

        expect(a.state).toBe('running');
        expect(a.pieces).toBe(8);
        expect(a.states).toEqual({ queued: 3, leased: 1, succeeded: 3, failed: 1, cancelled: 0, interrupted: 0, expired: 0 });
        expect(a.frames_total).toBe(8000);
        // Three pieces whole and the running one as far as its heartbeat.
        expect(a.frames_done).toBe(3500);
        // The running piece's other half and the three waiting.
        expect(a.frames_left).toBe(3500);
        expect(a.running_on).toEqual([worker.name]);
        expect(a.finished_at).toBeNull();
    });

    test('a run\'s pace is its finished pieces\' own running time, not its age', async () => {
        const a = (await list()).body.runs.find((one) => one.key === runA());

        /* The three that succeeded ran 30, 25 and 20 minutes from lease to finish, 1,000
           frames each. The failed piece and the two hours since the run was queued are not
           in it -- the run's age is what made a fast run read hundreds of hours. */
        expect(a.pace).toEqual({ frames: 3000, seconds: 75 * 60, pieces: 3 });
    });

    test('places count what waits and runs in dives and lines, each once', async () => {
        const { places } = (await list()).body;

        /* Over every run, so this file's rows are only part of it while real work is queued:
           at least its two waiting lines (dive 2 line 20, dive 4B line 1) on two dives, in
           three pieces, and its one running line. */
        for (const state of ['waiting', 'running']) {
            expect(Object.keys(places[state]).sort()).toEqual(['dives', 'lines', 'pieces', 'surveys']);
        }
        expect(places.waiting.dives).toBeGreaterThanOrEqual(2);
        expect(places.waiting.lines).toBeGreaterThanOrEqual(2);
        expect(places.waiting.pieces).toBeGreaterThanOrEqual(3);
        expect(places.running.lines).toBeGreaterThanOrEqual(1);
        // A line is counted once however many pieces are on it.
        expect(places.waiting.lines).toBeLessThanOrEqual(places.waiting.pieces);
    });

    test('places count finished, failed and cancelled lines over the range asked for', async () => {
        /* Isaac, 2026-12-27: "dives, lines, and then sections should be the unit everywhere."
           Over 90 minutes this file's finished lines are dive 2 line 10 (four pieces, two
           models) and dive 10 line 5 (one piece), and dive 10 line 5 also failed one. Dive 2
           line 20 succeeded nothing. Over every run again, so these are lower bounds. */
        const after = new Date(Date.now() - 90 * 60000).toISOString();
        const response = await list({ places_after: after });
        expect(response.status).toBe(200);
        const { places } = response.body;

        expect(Object.keys(places.finished).sort()).toEqual(['dives', 'frames', 'lines', 'pieces', 'surveys']);
        for (const state of ['attention', 'cancelled']) {
            expect(Object.keys(places[state]).sort()).toEqual(['dives', 'lines', 'pieces', 'surveys']);
        }
        expect(places.since).toBe(after);
        expect(places.finished.lines).toBeGreaterThanOrEqual(2);
        expect(places.finished.dives).toBeGreaterThanOrEqual(2);
        expect(places.finished.pieces).toBeGreaterThanOrEqual(5);
        expect(places.finished.frames).toBeGreaterThanOrEqual(5000);
        expect(places.attention.lines).toBeGreaterThanOrEqual(1);
        expect(places.attention.pieces).toBeGreaterThanOrEqual(1);
    });

    test('a malformed places_after is a 400', async () => {
        expect((await list({ places_after: 'yesterday-ish' })).status).toBe(400);
    });

    test('a dive with nothing finished has no pace to offer', async () => {
        const dives = (await global.api.get('/api/v2/gpu/runs/dives').query({ run: runA() })).body.dives;
        expect(dives.find((one) => one.dive === '4B').pace).toBeNull();
    });

    test('dives and lines are counted by how their own pieces stand', async () => {
        const a = (await list()).body.runs.find((one) => one.key === runA());

        // Dive 2 running, 4B waiting, 10 with a failure in it.
        expect(a.dives).toEqual({ total: 3, done: 0, running: 1, queued: 1, failed: 1, cancelled: 0 });
        // Line 10 done, 20 running, 5 with a failure, 1 waiting.
        expect(a.lines).toEqual({ total: 4, done: 1, running: 1, queued: 1, failed: 1, cancelled: 0 });

        const b = (await list()).body.runs.find((one) => one.key === runB());
        expect(b.state).toBe('done');
        expect(b.dives).toEqual({ total: 1, done: 1, running: 0, queued: 0, failed: 0, cancelled: 0 });
        expect(b.finished_at).not.toBeNull();
    });
});

describe('live first, and the finished counted apart', () => {
    test('running first, then the latest activity', async () => {
        const response = await list();

        // The training job finished five minutes ago, run B twenty.
        expect(response.body.runs.map((one) => one.key)).toEqual([runA(), `job-${seeded.training}`, runB()]);
        expect(response.body.active_total).toBe(1);
        expect(response.body.finished_total).toBe(2);
    });

    test('active=true and active=false split the list and keep both counts', async () => {
        const active = await list({ active: 'true' });
        expect(active.body.runs.map((one) => one.key)).toEqual([runA()]);
        expect(active.body.total).toBe(1);
        expect(active.body.finished_total).toBe(2);

        const finished = await list({ active: 'false', limit: 1, offset: 1 });
        expect(finished.body.runs.map((one) => one.key)).toEqual([runB()]);
        expect(finished.body.total).toBe(2);
        expect(finished.body.active_total).toBe(1);
    });

    test('kind narrows the list, and a filter still counts every piece of a run it chose', async () => {
        const inference = await list({ kind: 'inference,tracking' });
        expect(inference.body.total).toBe(2);

        const failed = await list({ state: 'failed' });
        expect(failed.body.runs.map((one) => one.key)).toEqual([runA()]);
        expect(failed.body.runs[0].pieces).toBe(8);
    });

    test('an unknown sort key or a malformed run is a 400', async () => {
        expect((await list({ sort: 'colour' })).status).toBe(400);
        expect((await list({ run: 'nonsense' })).status).toBe(400);
    });
});

describe('the drill-down', () => {
    test('a run opens onto its dives, in the order a person counts them', async () => {
        const response = await global.api.get('/api/v2/gpu/runs/dives').query({ run: runA() });

        expect(response.status).toBe(200);
        expect(response.body.run.key).toBe(runA());
        expect(response.body.dives.map((one) => one.dive)).toEqual(['2', '4B', '10']);
        expect(response.body.dives.map((one) => one.state)).toEqual(['running', 'queued', 'issues']);

        const two = response.body.dives[0];
        expect(two.pieces).toBe(4);
        expect(two.lines).toEqual({ total: 2, done: 1, running: 1, queued: 0, failed: 0, cancelled: 0 });
        expect(two.frames_done).toBe(2500);
    });

    test('a dive opens onto its lines, with the sessions in them', async () => {
        const response = await global.api.get('/api/v2/gpu/runs/lines').query({ run: runA(), dive: '2' });

        expect(response.status).toBe(200);
        expect(response.body.dive).toBe('2');
        expect(response.body.lines.map((one) => [one.line, one.state, one.pieces]))
            .toEqual([['10', 'done', 2], ['20', 'running', 2]]);
        expect(response.body.lines[1].session_ids).toHaveLength(1);
    });

    test('a line opens onto its pieces as jobs, in video order', async () => {
        const response = await global.api.get('/api/v2/gpu/runs/pieces').query({ run: runA(), dive: '2', line: '20' });

        expect(response.status).toBe(200);
        expect(response.body.jobs.map((one) => one.id)).toEqual([seeded.running, seeded.waiting]);
        expect(response.body.jobs[0]).toHaveProperty('progress_done', 500);
    });

    test('a missing dive is a 400 and a run with no pieces a 404', async () => {
        expect((await global.api.get('/api/v2/gpu/runs/lines').query({ run: runA() })).status).toBe(400);
        expect((await global.api.get('/api/v2/gpu/runs/dives').query({ run: `${project.project_id}:no-such-model` })).status).toBe(404);
    });
});
