/**
 * What `GET /gpu/batches` answers: one row per batch, with how far it has got (#268).
 *
 * Isaac asked for the pieces of a run to be one row that says how far along it is, rather
 * than thousands of rows nobody can go through. The grouping is MARP's, so this is where
 * it is proved: the counts by state, the frames, the order, and that a filter chooses
 * batches while the counts still cover every piece.
 *
 * **Seeded here and narrowed by a marker unique to the run**, because the development
 * database holds thousands of real jobs and CI holds none. **No seeded job can be leased:**
 * the GPU pool is live while this runs, so every queued piece has spent its attempts
 * (`attempts_made = max_attempts`), which the claim query refuses, and sits at the bottom of
 * the queue as well.
 *
 * @fileoverview Route tests for the batch list.
 * @author Isaac Travers
 * @module tests/gpu-batch-list
 */

const { randomUUID } = require('crypto');
const { QueryTypes } = require('sequelize');

const db = require('../model');

/** Unique per run, and in every seeded job's name. @type {string} */
const marker = `batchlist-${Date.now()}`;

/** Job ids created here, removed in afterAll. @type {Array<number>} */
const createdJobIds = [];

/** The seeded batches and job, by letter. @type {Object} */
const seeded = {};

/** The worker the seeded attempts name. @type {?Object} */
let worker = null;

function query(sql, replacements = {}) {
    return db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

/**
 * Insert one job directly, so its state and times are exactly what an assertion needs.
 *
 * @param {Object} options
 * @returns {Promise<number>} The job's id.
 */
async function job({ batchId = null, state, name, start, end, createdAgo, finishedAgo = null }) {
    const queued = state === 'queued';
    const [row] = await query(
        `INSERT INTO gpu_jobs (batch_id, kind, spec, state, priority, attempts_made, max_attempts,
                               name, created_at, updated_at, finished_at)
         VALUES (:batchId, 'inference', CAST(:spec AS jsonb), :state, :priority, :attempts, 1, :name,
                 NOW() - (:createdAgo * INTERVAL '1 minute'), NOW(),
                 CASE WHEN :finishedAgo::int IS NULL THEN NULL
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END)
         RETURNING id`,
        {
            batchId,
            spec: JSON.stringify({
                engine: 'ultralytics',
                model: { name: `${marker}-model` },
                video: { url: `http://jest.invalid/${marker}.mp4`, source_name: `${marker}.mp4` },
                range: { start_frame: start, end_frame: end },
            }),
            state,
            // Never leasable: attempts spent, and last in the queue besides.
            priority: queued ? -1000000 : 0,
            attempts: queued ? 1 : 0,
            name,
            createdAgo,
            finishedAgo,
        }
    );

    createdJobIds.push(row.id);
    return row.id;
}

/** An attempt on a job, in a state, with progress and what it covered. */
async function attempt(jobId, { state, leasedAgo, done = null, total = null, through = null, finishedAgo = null }) {
    await query(
        `INSERT INTO gpu_job_attempts
                (job_id, worker_id, slot_index, lease_epoch, state, leased_at, lease_expires_at,
                 last_heartbeat_at, progress_done, progress_total, progress_unit,
                 completed_through_frame, finished_at)
         VALUES (:jobId, :workerId, 0, 1, :state, NOW() - (:leasedAgo * INTERVAL '1 minute'),
                 NOW() + INTERVAL '1 hour',
                 /* A finished attempt last reported when it finished. */
                 CASE WHEN :finishedAgo::int IS NULL THEN NOW()
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END,
                 :done, :total, 'frames', :through,
                 CASE WHEN :finishedAgo::int IS NULL THEN NULL
                      ELSE NOW() - (:finishedAgo::int * INTERVAL '1 minute') END)`,
        { jobId, workerId: worker.id, state, leasedAgo, done, total, through, finishedAgo }
    );
}

/** Ask the batch list, narrowed to this run's jobs. */
function list(params = {}) {
    return global.api.get('/api/v2/gpu/batches').query({ search: marker, ...params });
}

beforeAll(async () => {
    [worker] = await query(
        `INSERT INTO gpu_workers (local_id, name, state, slot_count, enrolled_at)
         VALUES (:localId, :name, 'online', 1, NOW())
         RETURNING id, name`,
        { localId: `${marker}-local`, name: `${marker}-worker` }
    );

    /* A, running and the oldest: one piece done, one halfway, two waiting. The last piece
       is short, as a split's last piece is. */
    seeded.A = randomUUID();
    const a = [
        await job({ batchId: seeded.A, state: 'succeeded', name: `${marker} A`, start: 0, end: 1000, createdAgo: 120, finishedAgo: 60 }),
        await job({ batchId: seeded.A, state: 'leased', name: `${marker} A`, start: 1000, end: 2000, createdAgo: 120 }),
        await job({ batchId: seeded.A, state: 'queued', name: `${marker} A`, start: 2000, end: 3000, createdAgo: 120 }),
        await job({ batchId: seeded.A, state: 'queued', name: `${marker} A`, start: 3000, end: 3500, createdAgo: 120 }),
    ];
    seeded.firstOfA = a[0];
    await attempt(a[0], { state: 'succeeded', leasedAgo: 90, done: 1000, total: 1000, through: 1000, finishedAgo: 60 });
    await attempt(a[1], { state: 'running', leasedAgo: 50, done: 500, total: 1000 });

    // B, waiting: three pieces, none started.
    seeded.B = randomUUID();
    for (const start of [0, 1000, 2000]) {
        await job({ batchId: seeded.B, state: 'queued', name: `${marker} B`, start, end: start + 1000, createdAgo: 60 });
    }

    /* C, finished with issues: one piece succeeded, short, because its video ran out at
       frame 600, and one failed. */
    seeded.C = randomUUID();
    const c = [
        await job({ batchId: seeded.C, state: 'succeeded', name: `${marker} C`, start: 0, end: 1000, createdAgo: 10, finishedAgo: 3 }),
        await job({ batchId: seeded.C, state: 'failed', name: `${marker} C`, start: 1000, end: 2000, createdAgo: 10, finishedAgo: 4 }),
    ];
    await attempt(c[0], { state: 'succeeded', leasedAgo: 8, done: 600, total: 1000, through: 600, finishedAgo: 3 });
    await attempt(c[1], { state: 'failed', leasedAgo: 8, done: 100, total: 1000, finishedAgo: 4 });

    // D, one job with no batch, cancelled a minute ago.
    seeded.D = await job({ state: 'cancelled', name: `${marker} D`, start: 0, end: 1000, createdAgo: 5, finishedAgo: 1 });
});

afterAll(async () => {
    /* Inside out, by what belongs to this file's jobs: events, attempts, jobs. */
    if (createdJobIds.length) {
        await db.sequelize.query(
            `DELETE FROM gpu_job_events
              WHERE attempt_id IN (SELECT id FROM gpu_job_attempts WHERE job_id IN (:ids))`,
            { replacements: { ids: createdJobIds } }
        );
        await db.sequelize.query('DELETE FROM gpu_job_attempts WHERE job_id IN (:ids)', { replacements: { ids: createdJobIds } });
        await db.sequelize.query('DELETE FROM gpu_jobs WHERE id IN (:ids)', { replacements: { ids: createdJobIds } });
    }

    if (worker) {
        await db.sequelize.query('DELETE FROM gpu_workers WHERE id = :id', { replacements: { id: worker.id } });
    }
});

describe('one row per batch', () => {
    test('a batch is one row and a job with no batch is a row of its own', async () => {
        const response = await list();

        expect(response.status).toBe(200);
        expect(response.body.total).toBe(4);
        expect(response.body.batches.map((one) => one.key).sort())
            .toEqual([seeded.A, seeded.B, seeded.C, `job-${seeded.D}`].sort());
        expect(response.body.batches.find((one) => one.key === `job-${seeded.D}`).batch_id).toBeNull();
    });

    test('a batch counts its pieces by state, its frames, and when it started', async () => {
        const response = await list();
        const a = response.body.batches.find((one) => one.key === seeded.A);

        expect(a.pieces).toBe(4);
        expect(a.states).toEqual({ queued: 2, leased: 1, succeeded: 1, failed: 0, cancelled: 0, interrupted: 0, expired: 0 });
        expect(a.frames_total).toBe(3500);
        // The finished piece whole, and the running one as far as its heartbeat.
        expect(a.frames_done).toBe(1500);
        // The running piece's other half, and both waiting pieces.
        expect(a.frames_left).toBe(2000);
        expect(Date.now() - Date.parse(a.started_at)).toBeGreaterThan(89 * 60000);
        expect(a.finished_at).toBeNull();
        expect(a.running_on).toEqual([worker.name]);

        // Its first piece, as the job list draws a job.
        expect(a.job.id).toBe(seeded.firstOfA);
        expect(a.job.name).toBe(`${marker} A`);
        expect(a.job).toHaveProperty('progress_done');
    });

    test('a piece that finished short counts what it covered', async () => {
        const response = await list();
        const c = response.body.batches.find((one) => one.key === seeded.C);

        expect(c.frames_total).toBe(1600);
        expect(c.frames_done).toBe(600);
        expect(c.frames_left).toBe(0);
        expect(c.finished_at).not.toBeNull();
    });

    test('a batch nothing has started has no start', async () => {
        const response = await list();
        const b = response.body.batches.find((one) => one.key === seeded.B);

        expect(b.started_at).toBeNull();
        expect(b.frames_done).toBe(0);
        expect(b.frames_left).toBe(3000);
    });
});

describe('order and paging', () => {
    test('running first, then queued, then the latest activity', async () => {
        const response = await list();

        expect(response.body.batches.map((one) => one.key))
            .toEqual([seeded.A, seeded.B, `job-${seeded.D}`, seeded.C]);
    });

    test('a page is a page of batches, and the total is every batch', async () => {
        const second = await list({ limit: 1, offset: 1 });
        expect(second.body.batches.map((one) => one.key)).toEqual([seeded.B]);
        expect(second.body.total).toBe(4);

        const past = await list({ limit: 2, offset: 10 });
        expect(past.body.batches).toEqual([]);
        expect(past.body.total).toBe(4);
    });

    test('sorted by when it was submitted, oldest first', async () => {
        const response = await list({ sort: 'created_at', direction: 'asc' });

        expect(response.body.batches.map((one) => one.key))
            .toEqual([seeded.A, seeded.B, seeded.C, `job-${seeded.D}`]);
    });

    test('an unknown sort key is a 400', async () => {
        const response = await list({ sort: 'colour' });

        expect(response.status).toBe(400);
        expect(response.body.error.message).toMatch(/sort must be one of/);
    });
});

describe('filters choose batches, counts cover every piece', () => {
    test('state=failed lists the batch with a failure, and still counts its success', async () => {
        const response = await list({ state: 'failed' });

        expect(response.body.batches.map((one) => one.key)).toEqual([seeded.C]);
        expect(response.body.batches[0].states.succeeded).toBe(1);
        expect(response.body.batches[0].pieces).toBe(2);
    });

    test('state=queued lists every batch with a piece waiting, whole', async () => {
        const response = await list({ state: 'queued' });

        expect(response.body.batches.map((one) => one.key)).toEqual([seeded.A, seeded.B]);
        expect(response.body.batches[0].pieces).toBe(4);
    });

    test('issues=true is some pieces succeeded and others failed', async () => {
        const response = await list({ issues: 'true' });

        expect(response.body.batches.map((one) => one.key)).toEqual([seeded.C]);
    });

    test('kind takes several kinds, and refuses one it does not know', async () => {
        expect((await list({ kind: 'inference,tracking' })).body.total).toBe(4);
        expect((await list({ kind: 'training' })).body.total).toBe(0);
        expect((await list({ kind: 'inference,nonsense' })).status).toBe(400);
    });
});
