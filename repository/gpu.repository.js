/**
 * Repository module for GPU orchestration database operations.
 *
 * Owns all five orchestration tables together -- `gpu_workers`, `gpu_jobs`,
 * `gpu_job_attempts`, `gpu_job_events` and `gpu_artifacts_staging` -- the same
 * one-domain-owns-its-related-tables shape as `repository/v2_tokens.repository.js`
 * owning applications and their tokens. They are one domain because the
 * interesting operations touch three of them at once inside a single
 * transaction, and a transaction cannot be split across two repositories.
 *
 * **Three rules are the whole design, and they live here.**
 *
 * 1. *Claiming happens inside the poll transaction.* There is no separate claim
 *    call. {@link GpuRepository#selectClaimableJobRow} takes a row lock with
 *    `FOR UPDATE SKIP LOCKED`, so a second poller arriving at the same instant
 *    does not wait for the first and does not see the row it holds -- it either
 *    takes a different job or is told there is no work. Two pollers cannot lease
 *    one job.
 * 2. *The coordinator's row is the truth; a worker's report is evidence.* Every
 *    state-changing call carries `(attempt_id, worker_id, lease_epoch)`, and a
 *    mismatch is answered `abandon` with nothing written. That is what stops a
 *    worker which was presumed dead, and whose job was reassigned, from coming
 *    back and overwriting it.
 * 3. *Expiry is judged on the coordinator's clock only.* Nothing here reads a
 *    timestamp a worker sent to decide whether a lease is still valid.
 *
 * The state machine sits in this file rather than in the service layer, against
 * the usual division, because each decision has to be made against locked rows
 * and applied in the same transaction that read them. Moving the decision one
 * layer up would mean reading the rows, deciding, and writing in three separate
 * steps -- which is exactly the race the locking exists to remove. The service
 * validates requests and shapes responses; the atomic decisions are here.
 *
 * @fileoverview GPU orchestration persistence: workers, jobs, leases, events and staged artifacts.
 * @author Isaac Travers
 * @module repository/gpu
 */

'use strict';

const { QueryTypes } = require('sequelize');
const { epochMetrics, readPhase, suggestedEpoch } = require('../db/epoch-metrics');
// The end-of-run parser reads each epoch's per-species blocks too: the worker sends the same shape.
const { finalMetrics } = require('../db/final-metrics');
const { systemReading } = require('../db/worker-telemetry');

/**
 * Shared database registry containing the configured Sequelize connection,
 * initialized models, and model associations.
 *
 * @constant
 * @type {Object}
 */
const db = require('../model');

/**
 * Application logger used to record repository errors.
 *
 * @constant
 * @type {Object}
 */
const { registerTrainedModel } = require('./trained-model.repository');

const logger = require('../logger/api.logger');

const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');

const {
    LEASE_SECONDS,
    WORKER_OFFLINE_SECONDS,
    ARTIFACT_PATH_PREFIX,
    ROTATED_ARTIFACT_KEEP,
    LIVE_ATTEMPT_STATES,
    TERMINAL_JOB_STATES,
    RESULT_OUTCOMES,
    SAMPLE_RETENTION_DAYS,
    LEASABLE_JOB_KINDS,
    OPERATOR_WORKER_STATES,
    RETRY_ATTEMPTS,
} = require('../config/gpu-orchestration');

/**
 * The live attempt states as a SQL list, built once. Used by the several raw
 * queries that need "is this attempt still running".
 *
 * @constant
 * @type {string}
 */
const LIVE_ATTEMPT_STATES_SQL = LIVE_ATTEMPT_STATES.map((state) => `'${state}'`).join(', ');

/**
 * The terminal job states as a SQL list.
 *
 * @constant
 * @type {string}
 */
const TERMINAL_JOB_STATES_SQL = TERMINAL_JOB_STATES.map((state) => `'${state}'`).join(', ');

/** The kinds a worker may lease, for the claim query's WHERE. */
const LEASABLE_JOB_KINDS_SQL = LEASABLE_JOB_KINDS.map((kind) => `'${kind}'`).join(', ');

/**
 * Keeps `gpu_jobs.finished_at` in step with a state this statement is setting
 * from a bound `:jobState`.
 *
 * Every statement that moves a job's state carries this, because `finished_at`
 * is only trustworthy if it is impossible to set a state without it -- and a
 * requeue has to *clear* it as surely as a success sets it, or a job that
 * expired and went back in the queue would go on claiming it finished an hour
 * ago. `tests/gpu-finished-at.test.js` reads this file and fails if a statement
 * that sets a job's state forgets.
 *
 * @constant
 * @type {string}
 */
const FINISHED_AT_SQL = `finished_at = CASE WHEN :jobState IN (${TERMINAL_JOB_STATES_SQL}) THEN NOW() ELSE NULL END`;

/**
 * What the job list may be sorted by, and the expression for each.
 *
 * A whitelist because a column name cannot be a bound parameter -- it is
 * interpolated into the statement, so the set of things that can land there is
 * fixed here rather than taken from the caller.
 *
 * Only columns of `gpu_jobs`. Progress and worker live on the joined attempt and
 * sorting by them is a different and more expensive query; they can be added
 * once something has measured that the join is affordable at the scale #104
 * assumes.
 *
 * @constant
 * @type {Object<string, string>}
 */
const JOB_SORT_COLUMNS = {
    name: 'j.name',
    kind: 'j.kind',
    state: 'j.state',
    priority: 'j.priority',
    created_at: 'j.created_at',
    finished_at: 'j.finished_at',
};

/**
 * What the batch list may be sorted by, and the expression for each, over the grouped
 * row `g` and its first piece `f` (#268).
 *
 * `live` is running batches, then queued, then the rest by latest activity -- the
 * order the screens open in. Ascending is that order; descending reverses it.
 *
 * @constant
 * @type {Object<string, string>}
 */
const BATCH_SORT_COLUMNS = {
    live: `CASE WHEN g.leased > 0 THEN 0 WHEN g.queued > 0 THEN 1 ELSE 2 END ASC_OR_DESC,
           g.last_activity_at DESC_OR_ASC`,
    created_at: 'g.created_at',
    last_activity: 'g.last_activity_at',
    name: 'f.name',
    kind: 'f.kind',
    model: "f.spec->'model'->>'name'",
    // Frames where the pieces have a range; pieces where they do not (training).
    progress: `coalesce(g.frames_done::float8 / nullif(g.frames_total, 0),
                        g.succeeded::float8 / g.pieces)`,
    scope: "coalesce(s.dive, f.spec->'session'->>'dive'), coalesce(s.line, f.spec->'session'->>'line')",
    worker: 'g.worker_name',
};

/**
 * Every kind a run list covers when it is not narrowed (#268).
 *
 * @constant
 * @type {string[]}
 */
const JOB_KINDS_LISTED = require('../config/gpu-orchestration').JOB_KINDS;

/**
 * What the run list may be sorted by, over the listed row `l` (#268). The same keys as
 * the batch list, so the Jobs headers sort either the same way.
 *
 * @constant
 * @type {Object<string, string>}
 */
const RUN_SORT_COLUMNS = {
    live: `CASE WHEN l.leased > 0 THEN 0 WHEN l.queued > 0 THEN 1 ELSE 2 END ASC_OR_DESC,
           l.last_activity_at DESC_OR_ASC`,
    created_at: 'l.created_at',
    last_activity: 'l.last_activity_at',
    name: 'coalesce(l.survey, l.model_name)',
    kind: 'l.kind',
    model: 'l.model_name',
    progress: `coalesce(l.frames_done::float8 / nullif(l.frames_total, 0),
                        l.succeeded::float8 / l.pieces)`,
    scope: 'l.survey',
    worker: 'l.worker_name',
};

/**
 * A run's pieces, scoped by `sessions` and the model the spec names (#268). A key is
 * `<project_id or 0>:<ml_model_id, or the model's name where a spec carries no id>`.
 *
 * @constant
 * @type {string}
 */
const RUN_SCOPE = `j.kind IN ('inference', 'tracking')
                   AND coalesce(s.project_id, 0) = :projectId
                   AND coalesce(j.spec->'model'->>'ml_model_id', j.spec->'model'->>'name', '') = :modelKey`;

/**
 * How long a finished piece's successful attempt actually ran, in seconds, over the latest
 * attempt `a` (#268). Time waiting in the queue is not in it.
 *
 * @constant
 * @type {string}
 */
const RUN_SECONDS_SQL = `CASE WHEN j.state = 'succeeded' AND a.attempt_finished_at > a.attempt_leased_at
                              THEN extract(epoch FROM a.attempt_finished_at - a.attempt_leased_at)::float8 END`;

/**
 * **The pace a group's pieces actually run at**, for its time left (#268): frames and seconds
 * of the pieces finished in the last six hours, or of every finished piece when none
 * finished that recently. A run's age is not used -- days spent queued behind another
 * model made a run that runs at full speed read as hundreds of hours from done.
 *
 * @constant
 * @type {string}
 */
const PACE_AGGREGATES = `CASE WHEN count(run_seconds) FILTER (WHERE finished_at > NOW() - interval '6 hours') > 0
            THEN sum(extent) FILTER (WHERE run_seconds IS NOT NULL AND finished_at > NOW() - interval '6 hours')
            ELSE sum(extent) FILTER (WHERE run_seconds IS NOT NULL) END::float8 AS pace_frames,
       CASE WHEN count(run_seconds) FILTER (WHERE finished_at > NOW() - interval '6 hours') > 0
            THEN sum(run_seconds) FILTER (WHERE finished_at > NOW() - interval '6 hours')
            ELSE sum(run_seconds) END::float8 AS pace_seconds,
       CASE WHEN count(run_seconds) FILTER (WHERE finished_at > NOW() - interval '6 hours') > 0
            THEN count(run_seconds) FILTER (WHERE finished_at > NOW() - interval '6 hours')
            ELSE count(run_seconds) END::int AS pace_pieces`;

/**
 * The `piece` CTE every run read starts from: one row per job, with the session it names,
 * its run key, its frames and how far its latest attempt has got -- the batch list's
 * arithmetic, so a piece counts the same way in either.
 *
 * @param {string} scope - Which jobs, over `j` and the session `s`.
 * @param {string} hit - Whether a job matches the list's filters.
 * @returns {string} `piece AS (...)`.
 */
function runPieceSql(scope, hit) {
    return `piece AS (
        SELECT j.id, j.kind, j.state, j.created_at, j.finished_at,
               s.session_id, s.project_id, s.dive, s.line,
               CASE WHEN j.kind IN ('inference', 'tracking')
                    THEN coalesce(s.project_id, 0)::text || ':'
                         || coalesce(j.spec->'model'->>'ml_model_id', j.spec->'model'->>'name', '')
                    ELSE 'job-' || j.id END AS key,
               (${hit}) AS hit,
               a.last_heartbeat_at, fl.first_leased_at, w.name AS worker_name,
               CASE WHEN a.progress_unit = 'frames' THEN a.progress_done END AS frames_seen,
               r.frames, r.start_frame,
               ${RUN_SECONDS_SQL} AS run_seconds,
               /* Finished short -- the video ran out -- covers what it covered. */
               CASE WHEN j.state = 'succeeded' AND a.completed_through_frame IS NOT NULL
                    THEN least(r.frames, greatest(0, a.completed_through_frame - r.start_frame))
                    ELSE r.frames END AS extent
          FROM gpu_jobs j
          LEFT JOIN sessions s
                 ON s.session_id = CASE WHEN j.spec->'session'->>'session_id' ~ '^[0-9]+$'
                                        THEN (j.spec->'session'->>'session_id')::int END
          LEFT JOIN LATERAL (
               SELECT CASE WHEN j.spec->'range'->>'end_frame' ~ '^[0-9]+$'
                            AND j.spec->'range'->>'start_frame' ~ '^[0-9]+$'
                           THEN (j.spec->'range'->>'end_frame')::bigint
                                - (j.spec->'range'->>'start_frame')::bigint END AS frames,
                      CASE WHEN j.spec->'range'->>'start_frame' ~ '^[0-9]+$'
                           THEN (j.spec->'range'->>'start_frame')::bigint END AS start_frame
          ) r ON TRUE
          LEFT JOIN LATERAL (
               SELECT progress_done, progress_unit, last_heartbeat_at, worker_id, completed_through_frame,
                      leased_at AS attempt_leased_at, finished_at AS attempt_finished_at
                 FROM gpu_job_attempts
                WHERE job_id = j.id
                ORDER BY id DESC
                LIMIT 1
          ) a ON TRUE
          LEFT JOIN LATERAL (
               SELECT min(leased_at) AS first_leased_at FROM gpu_job_attempts WHERE job_id = j.id
          ) fl ON TRUE
          LEFT JOIN gpu_workers w ON w.id = a.worker_id
         WHERE ${scope}
    )`;
}

/**
 * How a group of pieces stands, in the dashboard's state words (#268): running while any
 * runs, queued while any waits, then *issues* where some succeeded and some failed, then
 * failed, done, and cancelled when every piece was stopped.
 *
 * @constant
 * @type {string}
 */
const PART_STATE = `CASE WHEN bool_or(state = 'leased') THEN 'running'
                         WHEN bool_or(state = 'queued') THEN 'queued'
                         WHEN bool_or(state = 'succeeded') AND bool_or(state IN ('failed', 'expired')) THEN 'issues'
                         WHEN bool_or(state IN ('failed', 'expired')) THEN 'failed'
                         WHEN bool_or(state = 'succeeded') THEN 'done'
                         ELSE 'cancelled' END`;

/**
 * Dives or lines counted by {@link PART_STATE}. *Failed* is failed and issues together:
 * both are a dive somebody has to look at.
 *
 * @constant
 * @type {string}
 */
const PART_COUNTS = `count(*)::int AS total,
                     count(*) FILTER (WHERE state = 'done')::int AS done,
                     count(*) FILTER (WHERE state = 'running')::int AS running,
                     count(*) FILTER (WHERE state = 'queued')::int AS queued,
                     count(*) FILTER (WHERE state IN ('failed', 'issues'))::int AS failed,
                     count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled`;

/**
 * What a group of pieces adds up to, as the batch list counts a batch (#268).
 *
 * @constant
 * @type {string}
 */
const PIECE_AGGREGATES = `count(*)::int AS pieces,
       count(*) FILTER (WHERE state = 'queued')::int AS queued,
       count(*) FILTER (WHERE state = 'leased')::int AS leased,
       count(*) FILTER (WHERE state = 'succeeded')::int AS succeeded,
       count(*) FILTER (WHERE state = 'failed')::int AS failed,
       count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled,
       count(*) FILTER (WHERE state = 'interrupted')::int AS interrupted,
       count(*) FILTER (WHERE state = 'expired')::int AS expired,
       ${PART_STATE} AS state,
       sum(extent)::float8 AS frames_total,
       CASE WHEN count(frames) > 0 THEN sum(CASE
            WHEN state = 'succeeded' THEN extent
            WHEN state = 'leased' THEN least(coalesce(frames_seen, 0), frames)
            ELSE 0 END)::float8 END AS frames_done,
       CASE WHEN count(frames) > 0 THEN sum(CASE
            WHEN state = 'queued' THEN frames
            WHEN state = 'leased' THEN greatest(0, frames - coalesce(frames_seen, 0))
            ELSE 0 END)::float8 END AS frames_left,
       min(created_at) AS created_at,
       min(first_leased_at) AS started_at,
       ${PACE_AGGREGATES},
       CASE WHEN count(*) FILTER (WHERE state IN ('queued', 'leased')) = 0
            THEN max(finished_at) END AS finished_at,
       greatest(max(created_at), max(finished_at), max(last_heartbeat_at)) AS last_activity_at,
       coalesce(array_agg(DISTINCT worker_name ORDER BY worker_name)
                FILTER (WHERE state = 'leased' AND worker_name IS NOT NULL), '{}') AS running_on,
       min(worker_name) AS worker_name`;

/**
 * Dive and line labels in the order a person counts them: by their leading number, then
 * as text, so `4`, `4B`, `10`, `EXP_9`.
 *
 * @param {string} column - The label.
 * @returns {string} An ORDER BY list.
 */
function naturalOrder(column) {
    return `substring(${column} from '^[0-9]+')::numeric NULLS LAST, ${column} NULLS LAST`;
}

/**
 * A group of pieces as the run reads answer it: the batch list's fields, with its state.
 *
 * @param {Object} row - A row carrying {@link PIECE_AGGREGATES}.
 * @returns {Object}
 */
function partRow(row) {
    return {
        state: row.state,
        pieces: row.pieces,
        states: {
            queued: row.queued, leased: row.leased, succeeded: row.succeeded, failed: row.failed,
            cancelled: row.cancelled, interrupted: row.interrupted, expired: row.expired,
        },
        frames_total: row.frames_done === null ? null : row.frames_total,
        frames_done: row.frames_done,
        frames_left: row.frames_left,
        created_at: row.created_at,
        started_at: row.started_at,
        finished_at: row.finished_at,
        last_activity_at: row.last_activity_at,
        running_on: row.running_on,
        pace: paceOf(row),
    };
}

/**
 * The pace a group's finished pieces ran at, as the reads answer it, or null with none.
 *
 * @param {Object} row - A row carrying {@link PACE_AGGREGATES}.
 * @returns {?{frames: ?number, seconds: number, pieces: number}}
 */
function paceOf(row) {
    return row.pace_pieces > 0 && row.pace_seconds > 0
        ? { frames: row.pace_frames, seconds: row.pace_seconds, pieces: row.pace_pieces }
        : null;
}

/**
 * The WHERE a job list is narrowed by, shared by the job list and the batch list so a
 * filter means the same thing on both.
 *
 * @param {Object} filters - As {@link GpuRepository#listJobs} takes them, plus `kinds`
 *   (any of several) and `ids` (exactly these jobs).
 * @returns {{where: string, replacements: Object}}
 */
function jobFilterSql(filters) {
    const conditions = [];
    const replacements = {};

    if (filters.state) {
        conditions.push('j.state = :state');
        replacements.state = filters.state;
    }

    if (filters.kind) {
        conditions.push('j.kind = :kind');
        replacements.kind = filters.kind;
    }

    if (filters.kinds && filters.kinds.length) {
        conditions.push('j.kind IN (:kinds)');
        replacements.kinds = filters.kinds;
    }

    if (filters.ids) {
        // An empty list matches nothing, rather than `IN ()`, which is a syntax error.
        conditions.push(filters.ids.length ? 'j.id IN (:ids)' : 'FALSE');
        replacements.ids = filters.ids;
    }

    if (filters.batchId) {
        conditions.push('j.batch_id = :batchId');
        replacements.batchId = filters.batchId;
    }

    // Half-open on purpose: `before` excludes its own instant, so two
    // adjacent windows cannot both claim the same job.
    if (filters.createdAfter) {
        conditions.push('j.created_at >= :createdAfter');
        replacements.createdAfter = filters.createdAfter;
    }

    if (filters.createdBefore) {
        conditions.push('j.created_at < :createdBefore');
        replacements.createdBefore = filters.createdBefore;
    }

    if (filters.finishedAfter) {
        conditions.push('j.finished_at >= :finishedAfter');
        replacements.finishedAfter = filters.finishedAfter;
    }

    if (filters.finishedBefore) {
        conditions.push('j.finished_at < :finishedBefore');
        replacements.finishedBefore = filters.finishedBefore;
    }

    // The three things visible on the row. A search that matches
    // something invisible looks broken to whoever typed it.
    if (filters.search) {
        conditions.push(`(j.name ILIKE :search
                          OR j.spec->'video'->>'source_name' ILIKE :search
                          OR j.batch_id::text ILIKE :search)`);
        replacements.search = `%${filters.search}%`;
    }

    return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', replacements };
}

/**
 * Outcomes that leave observations worth taking into the record.
 *
 * A stop is in here with a success, because the frames a volunteer got through
 * before pressing stop are the same frames they would have got through without
 * it. A failure and a cancel are not: one produced nothing trustworthy, the
 * other was called off.
 *
 * @constant
 * @type {Array<string>}
 */
const INGESTABLE_OUTCOMES = ['succeeded', 'yielded'];

/**
 * Which value column on `gpu_attempt_settings` each catalogue type is stored in.
 * Interpolated into SQL, so it is a constant here and never input.
 *
 * @constant
 * @type {Object<string, string>}
 */
const SETTING_VALUE_COLUMN = {
    real: 'value_real',
    int: 'value_int',
    bool: 'value_bool',
    text: 'value_text',
};

/**
 * How much of a job's attempt budget is actually spent, as SQL.
 *
 * `attempts_made` counts every lease ever granted, because it doubles as the
 * lease epoch and must never stand still. A deliberate stop is not a failed
 * attempt, so it is subtracted here -- otherwise the jobs handed between the
 * most volunteers would be the first to become unclaimable, which is backwards
 * for a pool.
 *
 * @constant
 * @type {string}
 */
const ATTEMPTS_SPENT_SQL = '(attempts_made - yields_made)';

/**
 * The same sum in JavaScript, for the paths that decide from a row already read.
 *
 * `yields_made` is defaulted rather than nullable, but a row read before this
 * migration ran -- in a test fixture, say -- would carry undefined, and treating
 * that as NaN would make every comparison false and quietly expire jobs.
 *
 * @param {Object} job - A `gpu_jobs` row.
 * @returns {number} Attempts that count against `max_attempts`.
 */
function attemptsSpent(job) {
    return Number(job.attempts_made) - Number(job.yields_made || 0);
}

/**
 * Why a call carrying `(attempt_id, worker_id, lease_epoch)` should be refused,
 * or null when it should be honoured.
 *
 * The three refusals are one mechanism seen from three angles: the attempt has
 * already ended, another machine holds it, or this machine holds an older lease
 * on it. All three mean the caller's picture of the world is stale, and all three
 * are answered `abandon`.
 *
 * @param {Object|null} attempt - Attempt row, or null when there is no such attempt.
 * @param {number} workerId - Worker the caller claims to be.
 * @param {number} leaseEpoch - Lease epoch the caller claims to hold.
 * @returns {string|null} A short reason, or null when the lease is good.
 */
function leaseRefusalReason(attempt, workerId, leaseEpoch) {
    if (!attempt) {
        return 'no such attempt';
    }

    if (Number(attempt.worker_id) !== Number(workerId)) {
        return 'this attempt belongs to another worker';
    }

    if (Number(attempt.lease_epoch) !== Number(leaseEpoch)) {
        return `lease epoch ${leaseEpoch} is stale; this attempt is at epoch ${attempt.lease_epoch}`;
    }

    if (!LIVE_ATTEMPT_STATES.includes(attempt.state)) {
        return `this attempt already ended as ${attempt.state}`;
    }

    return null;
}

/**
 * Repository for GPU orchestration database operations.
 *
 * @class GpuRepository
 */
/**
 * What resuming a worker writes. The time is cut to milliseconds because the worker quotes it
 * back, and that is all a JavaScript date holds.
 */
const RESUMED = `state = CASE WHEN state = 'offline' THEN state ELSE 'online' END,
    resume_requested_at = CASE WHEN operator_action <> 'running' THEN date_trunc('milliseconds', NOW()) END`;

/**
 * What every check-in writes into `gpu_workers.up_since` (#277).
 *
 * Kept, unless the machine had gone silent for longer than `WORKER_OFFLINE_SECONDS` --
 * judged by the `last_seen_at` this same UPDATE is about to replace, which Postgres reads
 * as the old value -- or has no run on record. Then a new run starts now. By time rather
 * than by `state`, because the offline sweep only runs on a pool read.
 *
 * @constant
 * @type {string}
 */
const UP_SINCE_ON_CHECK_IN = `CASE
    WHEN up_since IS NULL OR last_seen_at IS NULL
      OR last_seen_at < NOW() - (${WORKER_OFFLINE_SECONDS} * interval '1 second')
    THEN NOW() ELSE up_since END`;

/** How many days of idle readings a worker's idle baseline is the median of (#214). */
const IDLE_POWER_DAYS = 7;

class GpuRepository {

    db = {};

    constructor() {
        this.db = db;
    }

    // -----------------------------------------------------------------
    // Workers
    // -----------------------------------------------------------------

    /**
     * Enrol a machine, or bring an already-enrolled one back with fresh
     * hardware.
     *
     * **Keyed on `local_id`, the durable id the machine generated for itself.**
     * So a worker that restarts is the same row rather than a second one --
     * otherwise a machine rebooted twice a day would fill the pool view with
     * ghosts, and a human could not tell which row was the live one.
     * `enrolled_at` therefore means "first seen", which is the more useful fact.
     *
     * It used to key on the name, which had it backwards: the name was `UNIQUE`
     * and the durable id had nowhere to be stored, so renaming a machine forked
     * its row at the next enrolment and left the old one holding the lease. Two
     * machines that happen to share a hostname now get a row each for the same
     * reason -- their ids differ.
     *
     * **A re-enrolment does not overwrite the name**, which is what makes a
     * rename stick. The worker sends the name it computes at startup on every
     * enrolment, so honouring it would silently undo an operator's rename at the
     * machine's next restart. Hardware, version and slot count *are* refreshed:
     * those are facts about the machine, and reading a stale one is how the pool
     * view came to say "no GPU" long after CUDA was working.
     *
     * @async
     * @param {Object} params
     * @param {string} params.localId - The machine's durable generated id.
     * @param {string} params.name - What the machine calls itself, used only when
     * this is the first enrolment.
     * @param {Object} [params.capabilities] - GPUs, VRAM, driver, disk, engines.
     * @param {number} [params.slotCount] - How many attempts it will run at once.
     * @param {string} [params.workerVersion] - Version of the worker software.
     * @returns {Promise<Object>} The worker row, plain.
     * @throws {Error} Re-throws any database failure.
     */
    async enrolWorker({ localId, name, capabilities, slotCount, workerVersion }) {
        try {
            const now = new Date();

            const [worker] = await this.db.gpu_workers.findOrCreate({
                where: { local_id: localId },
                defaults: {
                    local_id: localId,
                    name,
                    state: 'online',
                    enrolled_at: now,
                    last_seen_at: now,
                    // A new machine that did not say how many slots it has runs
                    // one thing at a time.
                    slot_count: slotCount === undefined ? 1 : slotCount,
                    worker_version: workerVersion || null,
                    capabilities: capabilities || null,
                },
            });

            // Re-enrolment. The state goes back to online because a machine that
            // is talking is by definition not offline -- **unless an operator set
            // it** (#319). Paused, draining and retired are decisions made on the
            // dashboard, and a worker restarting must not undo them; it used to,
            // when re-enrolling was the only way to unpark a machine. `name` is
            // deliberately absent: see above.
            await worker.update({
                state: OPERATOR_WORKER_STATES.includes(worker.state) ? worker.state : 'online',
                last_seen_at: now,
                slot_count: slotCount === undefined ? worker.slot_count : slotCount,
                worker_version: workerVersion === undefined ? worker.worker_version : workerVersion,
                capabilities: capabilities === undefined ? worker.capabilities : capabilities,
            });

            return worker.get({ plain: true });
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Change what a machine is called.
     *
     * The name is metadata, so this touches nothing else: not the identity the
     * machine enrols with, not its state, and not any lease it holds. An attempt
     * quotes `(attempt_id, worker_id, lease_epoch)` and none of those move, which
     * is why a job survives its machine being renamed mid-run.
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @param {string} name - The new name.
     * @returns {Promise<Object|null>} The updated row, or null when there is no such worker.
     * @throws {Error} Re-throws any database failure.
     */
    async renameWorker(workerId, name) {
        try {
            const worker = await this.db.gpu_workers.findByPk(workerId);

            if (!worker) {
                return null;
            }

            await worker.update({ name });

            return worker.get({ plain: true });
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Set the free disk a worker keeps for datasets, or put it back to the default (#320).
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @param {?number} bytes - The floor, or null for the default.
     * @returns {Promise<Object|null>} The worker row, or null when there is no such worker.
     */
    async setDatasetKeepFree(workerId, bytes) {
        const [rows] = await this.db.sequelize.query(
            `UPDATE gpu_workers SET dataset_keep_free_bytes = :bytes
              WHERE id = :workerId
          RETURNING id, dataset_keep_free_bytes::float8 AS dataset_keep_free_bytes`,
            { replacements: { workerId, bytes } }
        );

        return rows[0] || null;
    }

    /**
     * Ask a worker to clear its dataset cache on its next poll (#320).
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @returns {Promise<Object|null>} The worker row, or null when there is no such worker.
     */
    async requestDatasetCacheClear(workerId) {
        const [rows] = await this.db.sequelize.query(
            `UPDATE gpu_workers SET clear_dataset_cache_requested_at = NOW()
              WHERE id = :workerId
          RETURNING id, clear_dataset_cache_requested_at`,
            { replacements: { workerId } }
        );

        return rows[0] || null;
    }

    /**
     * What a worker has been asked to do outside any job, taken so it is asked once (#320).
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @returns {Promise<string[]>} Instruction words, empty when there are none.
     */
    async takeWorkerInstructions(workerId) {
        const [rows] = await this.db.sequelize.query(
            `UPDATE gpu_workers SET clear_dataset_cache_requested_at = NULL
              WHERE id = :workerId
                AND clear_dataset_cache_requested_at IS NOT NULL
          RETURNING id`,
            { replacements: { workerId } }
        );

        return rows.length ? ['clear-dataset-cache'] : [];
    }

    /**
     * The checkpoint a paused training job carries on from (#319).
     *
     * A worker handed back part way, or failing part way, uploads the run's latest epoch
     * as role `resume`, recorded like any other artifact of the job. The newest one wins:
     * a run paused twice carries on from the second pause, not the first.
     *
     * **Not once a resumed attempt has failed.** A checkpoint can be what broke the run,
     * and then every retry would load it and fail the same way, spending the whole
     * budget. So the newest checkpoint is skipped when an attempt from the one that
     * published it onward resumed from a checkpoint and failed: the next attempt starts
     * from the beginning, and a bad checkpoint costs one attempt, not all of them. Never
     * an older checkpoint instead -- the failed attempt came after it too.
     *
     * @async
     * @param {number} jobId - `gpu_jobs.id`.
     * @returns {Promise<?string>} Its sha256, or null when there is none to resume from.
     */
    async resumeCheckpointFor(jobId) {
        const [row] = await this.db.sequelize.query(
            `SELECT a.hash,
                    EXISTS (SELECT 1 FROM gpu_job_attempts t
                             WHERE t.job_id = a.job_id
                               AND t.state = 'failed'
                               AND t.resumed_from_sha256 IS NOT NULL
                               AND t.id >= COALESCE((a.metadata->>'attempt_id')::bigint, 0)) AS spoilt
               FROM artifacts a
              WHERE a.job_id = :jobId AND a.artifact_type = 'resume' AND a.hash IS NOT NULL
              ORDER BY a.id DESC LIMIT 1`,
            { replacements: { jobId }, type: QueryTypes.SELECT }
        );

        return row && !row.spoilt ? row.hash : null;
    }

    /**
     * Record the checkpoint an attempt was handed to resume from (#319).
     *
     * @async
     * @param {number} attemptId - `gpu_job_attempts.id`.
     * @param {string} sha256 - The checkpoint.
     * @returns {Promise<void>}
     */
    async recordAttemptResumedFrom(attemptId, sha256) {
        await this.db.sequelize.query(
            'UPDATE gpu_job_attempts SET resumed_from_sha256 = :sha256 WHERE id = :attemptId',
            { replacements: { attemptId, sha256 } }
        );
    }

    /**
     * What a leased job's worker is told about its model (#321).
     *
     * @async
     * @param {number} modelId - `ml_models.id`.
     * @returns {Promise<?{model_type: string, architecture_version: ?string}>} Or null.
     */
    async modelForLease(modelId) {
        const [model] = await this.db.sequelize.query(
            'SELECT model_type, architecture_version, decision_rules FROM ml_models WHERE id = :modelId',
            { replacements: { modelId }, type: QueryTypes.SELECT }
        );

        return model || null;
    }

    /**
     * What a leased training job needs to know about room on this machine (#320).
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @param {?number} datasetId - `datasets.id` the job names.
     * @returns {Promise<{keepFree: ?number, sizeBytes: ?number}>} Either may be null.
     */
    async datasetRoomForLease(workerId, datasetId) {
        const [worker] = await this.db.sequelize.query(
            'SELECT dataset_keep_free_bytes::float8 AS keep FROM gpu_workers WHERE id = :workerId',
            { replacements: { workerId }, type: QueryTypes.SELECT }
        );
        const [dataset] = datasetId ? await this.db.sequelize.query(
            'SELECT archive_bytes::float8 AS bytes FROM datasets WHERE id = :datasetId',
            { replacements: { datasetId }, type: QueryTypes.SELECT }
        ) : [];

        return {
            keepFree: worker && worker.keep !== null ? Number(worker.keep) : null,
            sizeBytes: dataset && dataset.bytes !== null ? Number(dataset.bytes) : null,
        };
    }

    /**
     * Set a worker's state from the dashboard (#319).
     *
     * **`online` also undoes a Stop, Pause or Finish chosen at the computer itself.** MARP cannot
     * call a worker, so that is kept as a request its next check-in is given. Anything else
     * withdraws one still waiting. An `offline` worker stays so: being silent is not a choice.
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @param {string} state - One of `WORKER_STATES`.
     * @returns {Promise<Object|null>} `{id, state}`, or null when there is no such worker.
     */
    async setWorkerState(workerId, state) {
        const [rows] = await this.db.sequelize.query(
            state === 'online'
                ? `UPDATE gpu_workers SET ${RESUMED} WHERE id = :workerId RETURNING id, state`
                : `UPDATE gpu_workers SET state = :state, resume_requested_at = NULL
                    WHERE id = :workerId RETURNING id, state`,
            { replacements: { workerId, state } }
        );

        return rows[0] || null;
    }

    /**
     * Resume every worker that is paused, draining or stopped at its own computer. Not a retired
     * one, which was taken out of the pool on purpose.
     *
     * @async
     * @returns {Promise<Array<{id: number, name: string}>>} Those it resumed.
     */
    async resumeAllWorkers() {
        const [rows] = await this.db.sequelize.query(
            `UPDATE gpu_workers SET ${RESUMED}
              WHERE state IN ('paused', 'draining') OR (state <> 'retired' AND operator_action <> 'running')
              RETURNING id, name`
        );

        return rows;
    }

    /**
     * Put failed and expired jobs back in the queue with a fresh attempt budget (#319).
     *
     * **Fresh, not one more** (Isaac, 2026-11-03): the budget is what is spent so far plus
     * `RETRY_ATTEMPTS`, so a retried job gets the same tries and automatic retries a new one
     * does. Its resume point is kept, so a piece that got part way carries on from there.
     * Anything not failed or expired -- finished, cancelled on purpose, still running -- is
     * reported as skipped rather than touched.
     *
     * @async
     * @param {Object} which - `{ids}` or `{batchId}`.
     * @returns {Promise<{retried: number[], skipped: Array<{id, reason}>}>}
     */
    async retryJobs({ ids = null, batchId = null }) {
        const where = ids ? 'id IN (:ids)' : 'batch_id = :batchId';
        const transaction = await this.db.sequelize.transaction();

        try {
            const found = await this.db.sequelize.query(
                `SELECT id, state FROM gpu_jobs WHERE ${where} ORDER BY id FOR UPDATE`,
                { replacements: { ids, batchId }, type: QueryTypes.SELECT, transaction }
            );

            const failed = found.filter((row) => row.state === 'failed' || row.state === 'expired').map((row) => Number(row.id));
            const retried = failed.length
                ? await this.db.sequelize.query(
                    `UPDATE gpu_jobs
                        SET state = 'queued',
                            max_attempts = ${ATTEMPTS_SPENT_SQL} + :fresh,
                            finished_at = NULL,
                            updated_at = NOW()
                      WHERE id IN (:failed)
                      RETURNING id`,
                    { replacements: { failed, fresh: RETRY_ATTEMPTS }, type: QueryTypes.SELECT, transaction }
                )
                : [];

            await transaction.commit();

            const skipped = found
                .filter((row) => !failed.includes(Number(row.id)))
                .map((row) => ({ id: Number(row.id), reason: `${row.state}, not failed` }));
            const seen = new Set(found.map((row) => Number(row.id)));
            for (const id of ids || []) {
                if (!seen.has(Number(id))) skipped.push({ id: Number(id), reason: 'no such job' });
            }

            return { retried: retried.map((row) => Number(row.id)), skipped };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Move a queued job, with the rest of its run, sooner or later in the queue (#319).
     *
     * **A run moves as one block.** A run is cut into pieces that queue together, and
     * moving one of eighty-two pieces a place says nothing anybody means. So the job's
     * queued run-mates move with it; a job with no run moves alone.
     *
     * **The queue is renumbered**, as the dataset build queue is: every queued job gets a
     * priority from N down to 1 in its new order. Swapping with a neighbour does nothing
     * when both are 0, and max + 1 climbs for ever. A job submitted afterwards is 0, so it
     * joins the back. Moving past either end is not an error: nothing changes.
     *
     * @async
     * @param {number} jobId - A queued job.
     * @param {string} direction - `up`, `down` or `front`.
     * @returns {Promise<?{moved: boolean, position: number, of: number}>} Null when the job is
     *   not queued; `position` counts runs from 1 at the front.
     */
    async moveJob(jobId, direction) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const queued = await this.db.sequelize.query(
                `SELECT id, batch_id FROM gpu_jobs
                  WHERE state = 'queued'
                  ORDER BY priority DESC, created_at ASC, id ASC
                  FOR UPDATE`,
                { type: QueryTypes.SELECT, transaction }
            );

            const target = queued.find((row) => Number(row.id) === Number(jobId));
            if (!target) {
                await transaction.rollback();
                return null;
            }

            // Runs in queue order, each the jobs it has queued.
            const units = [];
            const byBatch = new Map();
            for (const row of queued) {
                const key = row.batch_id ? `b:${row.batch_id}` : `j:${row.id}`;
                if (!byBatch.has(key)) {
                    byBatch.set(key, []);
                    units.push(byBatch.get(key));
                }
                byBatch.get(key).push(row);
            }

            const from = units.findIndex((unit) => unit.includes(target));
            const to = direction === 'front' ? 0
                : direction === 'up' ? Math.max(0, from - 1)
                    : Math.min(units.length - 1, from + 1);

            if (to !== from) {
                const [unit] = units.splice(from, 1);
                units.splice(to, 0, unit);

                const ordered = units.flat();
                await this.db.sequelize.query(
                    `UPDATE gpu_jobs AS j
                        SET priority = v.priority, updated_at = NOW()
                       FROM (SELECT unnest(ARRAY[:ids]::bigint[]) AS id,
                                    unnest(ARRAY[:priorities]::int[]) AS priority) AS v
                      WHERE j.id = v.id`,
                    {
                        replacements: {
                            ids: ordered.map((row) => Number(row.id)),
                            priorities: ordered.map((row, index) => ordered.length - index),
                        },
                        transaction,
                    }
                );
            }

            await transaction.commit();
            return { moved: to !== from, position: to + 1, of: units.length };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Fetch one worker by id.
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @returns {Promise<Object|null>} The worker row, or null when there is no such worker.
     * @throws {Error} Re-throws any database failure.
     */
    /**
     * The packaged archive recorded for a dataset, or null.
     *
     * Only the columns a fetch needs. A dataset nobody has packaged has no
     * `archive_path`, which is the honest way to ask whether it can be trained
     * on remotely at all.
     *
     * @async
     * @param {number|string} datasetId - `datasets.id`.
     * @returns {Promise<Object|null>} `{id, name, archive_path, archive_sha256, archive_bytes}` or null.
     */
    async getDatasetArchiveById(datasetId) {
        try {
            const dataset = await this.db.datasets.findByPk(datasetId, {
                attributes: ['id', 'name', 'task', 'archive_path', 'archive_sha256', 'archive_bytes'],
            });

            return dataset ? dataset.get({ plain: true }) : null;
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    async getWorkerById(workerId) {
        try {
            const worker = await this.db.gpu_workers.findByPk(workerId);

            return worker ? worker.get({ plain: true }) : null;
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Record that a worker was heard from just now.
     *
     * `last_seen_at` is the only thing that distinguishes a machine that is idle
     * from one that has died, and until this existed it was written on enrolment,
     * on a heartbeat, and on a poll that actually took a job -- but not on a poll
     * that was answered "no work". So an idle machine, dialling out every few
     * seconds exactly as it should, went stale within a minute and looked
     * indistinguishable from one that had been switched off. Observed at fourteen
     * minutes stale on a process that was up and polling throughout.
     *
     * An offline worker is brought back to online by the same call, because a
     * machine that is asking for work is by definition not offline.
     *
     * @async
     * @param {number} workerId - Worker identifier.
     * @returns {Promise<void>}
     * @throws {Error} Re-throws any database failure.
     */
    async markWorkerSeen(workerId) {
        try {
            await this.db.sequelize.query(
                `UPDATE gpu_workers
                    SET up_since = ${UP_SINCE_ON_CHECK_IN},
                        last_seen_at = NOW(),
                        state = CASE WHEN state = 'offline' THEN 'online' ELSE state END
                  WHERE id = :workerId`,
                { replacements: { workerId } }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Mark every machine that has stopped talking `offline`.
     *
     * The mirror of `markWorkerSeen`, which brings an `offline` worker back the
     * moment it asks for work. Nothing was ever doing this half, so a worker
     * that was switched off stayed `online` for ever -- one read `online` more
     * than an hour after its process was killed, another with a `last_seen_at`
     * six days old (#202).
     *
     * **`online` only.** A `paused` machine that is then shut down is both, and
     * the pool should not forget that an operator parked it: `paused` is an
     * intention about the machine, `offline` is an observation of it, and the
     * intention outlives the observation. This is the same asymmetry
     * `markWorkerSeen` already keeps in the other direction.
     *
     * `COALESCE(last_seen_at, enrolled_at)` because a null must not make a row
     * immortal. A worker somehow never heard from is judged from when it
     * enrolled, which is the only other moment MARP knows it existed.
     *
     * Judged on the coordinator's clock, like every other timeout here. A
     * worker's own idea of the time never enters into it.
     *
     * **`SKIP LOCKED`, and it is load-bearing rather than a flourish.** A poll
     * takes `SELECT ... FROM gpu_workers WHERE id = :workerId FOR UPDATE` inside
     * the transaction that leases a job, and this sweep runs on every poll -- so
     * a plain `UPDATE` across the table would sit waiting on a row some other
     * machine's lease is holding, turning a sweep into a queue behind the
     * busiest thing in the system. Skipping costs nothing here: a row locked by
     * a live lease belongs to a machine that is demonstrably talking, so it is
     * not stale, and anything genuinely dead is still there on the next poll.
     * `expireStaleLeases` skips for the same reason.
     *
     * @async
     * @returns {Promise<Array<Object>>} One entry per machine marked offline:
     * `{id, name, last_seen_at}`.
     * @throws {Error} Re-throws any database failure.
     */
    /**
     * Each worker's idle GPU power: the median of its readings with no job, over a week (#214).
     *
     * Settled with Isaac on 2026-10-30: a rolling idle median rather than one reading at
     * enrolment, because a volunteer's machine idles higher while its desktop is in use
     * than at a login screen. A reading is the sum of the machine's cards, so a two-GPU
     * worker's idle is both cards idling. A reading with no power (no NVML) is left out.
     *
     * @async
     * @param {number} [days] - How far back.
     * @returns {Promise<Map<number, {idle_w: number, samples: number}>>} By worker id.
     */
    async workerIdlePower(days = IDLE_POWER_DAYS) {
        const rows = await this.db.sequelize.query(
            `WITH readings AS (
                 SELECT s.worker_id,
                        (SELECT sum((d->>'power_usage_watts')::float)
                           FROM jsonb_array_elements(s.devices) d
                          WHERE d->>'power_usage_watts' IS NOT NULL) AS watts
                   FROM gpu_worker_samples s
                  WHERE s.job_kind IS NULL
                    AND s.at > NOW() - (:days * interval '1 day')
             )
             SELECT worker_id,
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY watts)::float AS idle_w,
                    count(*)::int AS samples
               FROM readings
              WHERE watts IS NOT NULL
              GROUP BY worker_id`,
            { replacements: { days }, type: QueryTypes.SELECT }
        );

        return new Map(rows.map((row) => [Number(row.worker_id), { idle_w: row.idle_w, samples: row.samples }]));
    }

    /**
     * The pool's total GPU power over a window, bucketed (#214).
     *
     * Each machine's draw is the sum of its cards, averaged over its readings in the
     * bucket; the pool's is the sum of the machines'. A bucket where nothing reported has
     * no row, and the series it joins reads it as a gap.
     *
     * @async
     * @param {Object} window - `{since, until, bucket}`; `bucket` is whitelisted upstream.
     * @returns {Promise<Array<{at: Date, total_power_watts: number, machines: number}>>}
     */
    async poolPowerSeries({ since, until, bucket }) {
        return this.db.sequelize.query(
            `WITH readings AS (
                 SELECT date_trunc('${bucket}', s.at) AS at, s.worker_id,
                        (SELECT sum((d->>'power_usage_watts')::float)
                           FROM jsonb_array_elements(s.devices) d
                          WHERE d->>'power_usage_watts' IS NOT NULL) AS watts
                   FROM gpu_worker_samples s
                  WHERE s.at >= :since AND s.at < :until
             ), per_machine AS (
                 SELECT at, worker_id, avg(watts) AS watts
                   FROM readings
                  WHERE watts IS NOT NULL
                  GROUP BY at, worker_id
             )
             SELECT at, round(sum(watts)::numeric, 1)::float AS total_power_watts, count(*)::int AS machines
               FROM per_machine
              GROUP BY at
              ORDER BY at`,
            { replacements: { since, until }, type: QueryTypes.SELECT }
        );
    }

    /**
     * The pool's GPU readings over a window, bucketed.
     *
     * Averaged **across machines within a bucket**, which is the question the
     * Workers chart asks: "how hard was the pool working at four o'clock". A max
     * travels with it, because an average over a pool where one machine is
     * saturated and nine are idle hides the one fact worth seeing.
     *
     * Only machines that were working appear: a sample exists because a
     * heartbeat wrote it, and a heartbeat only happens during an attempt. So
     * this is utilization *of the machines doing work*, not of the pool's whole
     * capacity, and a screen should say so.
     *
     * @async
     * @param {Object} window
     * @param {Date} window.since - Start of the window.
     * @param {Date} window.until - End of the window.
     * @param {string} window.bucket - A PostgreSQL interval unit: minute, hour or day.
     * @returns {Promise<Array<Object>>} One row per bucket, oldest first.
     * @throws {Error} Re-throws any database failure.
     */
    async gpuUtilizationSeries({ since, until, bucket }) {
        try {
            /* `bucket` is interpolated because `date_trunc` takes a literal, so
               the service whitelists it. It never reaches here as caller text. */
            return await this.db.sequelize.query(
                `SELECT date_trunc('${bucket}', s.at) AS at,
                        count(DISTINCT s.worker_id)::int AS machines,
                        round(avg(d.util), 1)::float AS avg_utilization_percent,
                        max(d.util)::int AS max_utilization_percent,
                        round(avg(d.mem), 1)::float AS avg_memory_percent_used,
                        round(avg(d.watts), 1)::float AS avg_power_usage_watts,
                        /* The pool's compute, split by what it was spent on.
                           Averaged over the readings of that kind, so a bucket
                           where one machine trained and nine inferred reports
                           what each was doing rather than one blended number
                           that describes neither. */
                        round(avg(d.util) FILTER (WHERE s.job_kind IN ('inference', 'tracking')), 1)::float
                            AS avg_inference_utilization_percent,
                        round(avg(d.util) FILTER (WHERE s.job_kind = 'training'), 1)::float
                            AS avg_training_utilization_percent,
                        count(DISTINCT s.worker_id) FILTER (WHERE s.job_kind IN ('inference', 'tracking'))::int
                            AS inference_machines,
                        count(DISTINCT s.worker_id) FILTER (WHERE s.job_kind = 'training')::int
                            AS training_machines
                   FROM gpu_worker_samples s
                   CROSS JOIN LATERAL (
                        SELECT (device->>'gpu_utilization_percent')::numeric AS util,
                               (device->>'memory_percent_used')::numeric     AS mem,
                               (device->>'power_usage_watts')::numeric       AS watts
                          FROM jsonb_array_elements(s.devices) AS device
                   ) d
                  WHERE s.at >= :since AND s.at < :until
                  GROUP BY 1
                  ORDER BY 1 ASC`,
                { replacements: { since, until }, type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * How much work finished, and how much was waiting, over a window.
     *
     * Both from `gpu_jobs` and neither needing anything sampled: `finished` is a
     * count of jobs whose `finished_at` falls in the bucket, and `queued` is
     * reconstructed -- a job was waiting at time T if it was created before T
     * and had not finished by T. That is why #104's gap 24 had to add
     * `finished_at` before this was answerable at all.
     *
     * @async
     * @param {Object} window
     * @param {Date} window.since - Start of the window.
     * @param {Date} window.until - End of the window.
     * @param {string} window.bucket - A PostgreSQL interval unit: minute, hour or day.
     * @returns {Promise<Array<Object>>} One row per bucket, oldest first.
     * @throws {Error} Re-throws any database failure.
     */
    async jobThroughputSeries({ since, until, bucket, kind }) {
        try {
            return await this.db.sequelize.query(
                `WITH buckets AS (
                        SELECT generate_series(
                                   date_trunc('${bucket}', :since::timestamptz),
                                   date_trunc('${bucket}', :until::timestamptz),
                                   ('1 ${bucket}')::interval) AS at
                 )
                 SELECT b.at,
                        (SELECT count(*)::int FROM gpu_jobs j
                          WHERE j.created_at >= b.at
                            AND j.created_at < b.at + ('1 ${bucket}')::interval
                            ${kind ? 'AND j.kind = :kind' : ''}) AS created,
                        (SELECT count(*)::int FROM gpu_jobs j
                          WHERE j.finished_at >= b.at
                            AND j.finished_at < b.at + ('1 ${bucket}')::interval
                            ${kind ? 'AND j.kind = :kind' : ''}) AS finished,
                        (SELECT count(*)::int FROM gpu_jobs j
                          WHERE j.finished_at >= b.at
                            AND j.finished_at < b.at + ('1 ${bucket}')::interval
                            AND j.state = 'succeeded'
                            ${kind ? 'AND j.kind = :kind' : ''}) AS succeeded,
                        /* **Waiting means no worker had it** (#302). This counted every
                           job created and not yet finished, so a running job was counted
                           as queued -- the Training chart read one queued and none running
                           while job 21970 trained. A job between two attempts is waiting
                           again, which is what a retry is. */
                        (SELECT count(*)::int FROM gpu_jobs j
                          WHERE j.created_at <= b.at
                            AND (j.finished_at IS NULL OR j.finished_at > b.at)
                            AND NOT EXISTS (
                                SELECT 1 FROM gpu_job_attempts a
                                 WHERE a.job_id = j.id
                                   AND a.leased_at <= b.at
                                   AND (a.finished_at IS NULL OR a.finished_at > b.at))
                            ${kind ? 'AND j.kind = :kind' : ''}) AS waiting,
                        /* And running is the other half: an attempt in progress at the
                           bucket's start. Jobs, not machines -- training_machines on
                           the GPU series counts machines that were sampled. */
                        (SELECT count(DISTINCT j.id)::int FROM gpu_jobs j
                           JOIN gpu_job_attempts a ON a.job_id = j.id
                          WHERE a.leased_at <= b.at
                            AND (a.finished_at IS NULL OR a.finished_at > b.at)
                            ${kind ? 'AND j.kind = :kind' : ''}) AS running,
                        /* Median rather than mean: one job that sat in the queue
                           over a weekend drags an average into meaninglessness,
                           and the question is what a typical job took.

                           **Every one of these five narrows by kind.** The created count
                           and this one did not until 2026-10-21: asking for one kind gave
                           that kind's finished, succeeded and waiting beside *every*
                           kind's created and turnaround, so the Jobs, Training and
                           Dashboard charts all drew a created line counting work they
                           were not about. Found by the session building the Datasets
                           activity chart, by inserting one inference job and watching a
                           dataset_build question count it. */
                        (SELECT round(percentile_cont(0.5) WITHIN GROUP (
                                    ORDER BY EXTRACT(EPOCH FROM (j.finished_at - j.created_at))
                                ))::int
                           FROM gpu_jobs j
                          WHERE j.finished_at >= b.at
                            AND j.finished_at < b.at + ('1 ${bucket}')::interval
                            AND j.finished_at > j.created_at
                            ${kind ? 'AND j.kind = :kind' : ''}) AS median_turnaround_s
                   FROM buckets b
                  ORDER BY b.at ASC`,
                { replacements: { since, until, kind }, type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * How fast work went through, and how much was still waiting.
     *
     * **Throughput is a delta.** `gpu_attempt_progress` keeps a cumulative count per attempt
     * per minute, so the rate is the difference between consecutive readings of the same
     * attempt. Only *positive* differences count: an attempt that is retried reports from
     * zero again, and treating that as negative throughput would subtract real work that
     * really happened.
     *
     * **Queued is frames, not jobs.** The Inference screen asks what is waiting in units of
     * work rather than units of submission -- a thousand queued jobs of ten frames is not
     * the same backlog as ten of a hundred thousand. It is the total each unfinished job
     * expects, less whatever its latest attempt has already done.
     *
     * @async
     * @param {Object} window
     * @param {Date} window.since - Start of the window.
     * @param {Date} window.until - End of the window.
     * @param {string} window.bucket - minute, hour or day.
     * @param {string} [window.kind] - Narrow to one job kind.
     * @returns {Promise<Array<Object>>} One row per bucket, oldest first.
     * @throws {Error} Re-throws any database failure.
     */
    async throughputSeries({ since, until, bucket, kind }) {
        try {
            return await this.db.sequelize.query(
                `WITH stepped AS (
                        SELECT p.at,
                               p.attempt_id,
                               p.progress_unit,
                               p.progress_done
                                 - lag(p.progress_done) OVER (PARTITION BY p.attempt_id ORDER BY p.at)
                                 AS delta
                          FROM gpu_attempt_progress p
                         WHERE p.at >= :since AND p.at < :until
                           ${kind ? 'AND p.job_kind = :kind' : ''}
                 )
                 SELECT date_trunc('${bucket}', s.at) AS at,
                        /* Positive only: a retry restarts the count, and that is
                           not work being undone. */
                        COALESCE(sum(s.delta) FILTER (WHERE s.delta > 0), 0)::bigint AS units_done,
                        count(DISTINCT s.attempt_id)::int AS attempts,
                        max(s.progress_unit) AS unit
                   FROM stepped s
                  GROUP BY 1
                  ORDER BY 1 ASC`,
                { replacements: { since, until, kind }, type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * How much work is waiting right now, counted in units rather than in jobs.
     *
     * A single number rather than a series: nothing records what the backlog *was*, only
     * what it is. Drawing it over time would need the same treatment progress just got, and
     * is worth doing when somebody wants to see a backlog growing rather than its size.
     *
     * @async
     * @param {string} [kind] - Narrow to one job kind.
     * @returns {Promise<Object>} `{units, jobs}`.
     * @throws {Error} Re-throws any database failure.
     */
    async queuedUnits(kind) {
        try {
            const [row] = await this.db.sequelize.query(
                `SELECT COALESCE(sum(GREATEST(0,
                            COALESCE((j.spec->'range'->>'end_frame')::bigint, 0)
                          - COALESCE((j.spec->'range'->>'start_frame')::bigint, 0)
                          - COALESCE(a.progress_done, 0))), 0)::bigint AS units,
                        count(*)::int AS jobs
                   FROM gpu_jobs j
                   LEFT JOIN LATERAL (
                        SELECT progress_done FROM gpu_job_attempts
                         WHERE job_id = j.id ORDER BY id DESC LIMIT 1
                   ) a ON TRUE
                  WHERE j.finished_at IS NULL
                    ${kind ? 'AND j.kind = :kind' : ''}`,
                { replacements: { kind }, type: QueryTypes.SELECT }
            );

            return { units: Number(row.units), jobs: row.jobs };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * How the model registry grew.
     *
     * Cumulative registrations per bucket, counted straight out of `ml_models.created_at`
     * with nothing recorded specially -- the rows have carried their own history all along.
     *
     * **`in_use` replaces the `preferred` line the mockup asked for**, and that is a design
     * decision rather than a shortcut. `preferred` is a flag somebody flips occasionally; a
     * chart of when it was flipped answers a question nobody has. What is worth seeing
     * beside a growing registry is how much of it anyone actually runs -- this database has
     * fifteen registered models, eight of which were used on one day in September and one in
     * the week since. A registry filling up with models nothing runs is the thing that chart
     * should show, and it is derivable from the jobs with nothing recorded specially.
     *
     * **Cache coverage is still absent and still worth having.** It answers where a job can
     * start without downloading weights first, which is a scheduling question. Nothing
     * records which machine holds which model, so it needs the worker to report its cache.
     *
     * @async
     * @param {Object} window
     * @param {Date} window.since - Start of the window.
     * @param {Date} window.until - End of the window.
     * @param {string} window.bucket - minute, hour or day.
     * @returns {Promise<Array<Object>>} One row per bucket, oldest first.
     * @throws {Error} Re-throws any database failure.
     */
    async registrySeries({ since, until, bucket }) {
        try {
            return await this.db.sequelize.query(
                `WITH buckets AS (
                        SELECT generate_series(
                                   date_trunc('${bucket}', :since::timestamptz),
                                   date_trunc('${bucket}', :until::timestamptz),
                                   ('1 ${bucket}')::interval) AS at
                 )
                 SELECT b.at,
                        (SELECT count(*)::int FROM ml_models m
                          WHERE m.created_at < b.at + ('1 ${bucket}')::interval) AS registered,
                        (SELECT count(*)::int FROM ml_models m
                          WHERE m.created_at >= b.at
                            AND m.created_at < b.at + ('1 ${bucket}')::interval) AS added,
                        /* How many distinct models anything actually ran in this
                           bucket, named as the job spec named them. */
                        (SELECT count(DISTINCT j.spec->'model'->>'name')::int
                           FROM gpu_jobs j
                          WHERE j.created_at >= b.at
                            AND j.created_at < b.at + ('1 ${bucket}')::interval
                            AND j.spec->'model'->>'name' IS NOT NULL) AS in_use
                   FROM buckets b
                  ORDER BY b.at ASC`,
                { replacements: { since, until }, type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Keep the GPU reading a polling worker sent, whether or not it got work.
     *
     * **The readings were already arriving and being thrown away.** Every poll carries
     * `capabilities`, and until now MARP used them only when a lease was granted, as the
     * attempt's `capabilities_snapshot`. A poll that got nothing -- which is most polls,
     * most of the time -- discarded a perfectly good reading of an idle machine. So both
     * activity charts could only ever show the minutes a worker happened to be holding a
     * lease, and a pool sitting idle looked like a pool that was not there.
     *
     * Nothing new is plumbed from the worker for this: the same field, written down
     * instead of dropped.
     *
     * **One row per machine per minute, which the schema enforces rather than the
     * caller.** `date_trunc` plus the unique index on `(worker_id, at)` means a worker
     * polling every few seconds leaves one row, so the sample interval is a property of
     * the table and not a timer somebody has to remember. `dropExpiredWorkerSamples`
     * already bounds the other end at `SAMPLE_RETENTION_DAYS`, which is the longest
     * window the charts offer.
     *
     * **An idle sample never overwrites a working one.** A machine that heartbeats mid-job
     * and polls for its next one inside the same minute would otherwise have its reading
     * replaced by one that does not know what was running -- turning attributed training
     * compute into unattributed idle. The conflict clause only updates a row that has no
     * attempt against it, so the reading that knows what it was doing always wins.
     *
     * `job_kind` and `attempt_id` are null here on purpose: this is a machine that is not
     * working, and the charts filter on exactly that to tell training compute from
     * inference compute from neither.
     *
     * @async
     * @param {Object} sample
     * @param {number} sample.workerId - The worker that polled.
     * @param {Array<Object>} sample.devices - Its GPU readings, as the snapshot holds them.
     * @param {?Object} [sample.system] - Its CPU, memory and disk, where it sent them.
     * @returns {Promise<void>} Resolves when the reading is kept, or skipped.
     */
    /**
     * One machine's readings over a window, oldest first.
     *
     * **Every sample as it was taken, not an average.** The pool charts roll the whole
     * fleet up per bucket because that is a question about capacity; this is a question
     * about one computer, and smoothing it would hide the spike somebody opened the row
     * to look at.
     *
     * **Gaps stay gaps.** A minute with no row is a minute nobody measured — the machine
     * was off, or between builds — and the caller draws a break rather than joining
     * across it. Nothing is interpolated here and nothing should be.
     *
     * `system` is null on every sample taken before worker 0.1.10, which is most of
     * them, so a CPU series starts where its data starts rather than at the window's edge.
     *
     * @async
     * @param {Object} query
     * @param {number} query.workerId - The machine.
     * @param {string} query.since - ISO instant, inclusive.
     * @param {string} query.until - ISO instant, exclusive.
     * @returns {Promise<Array<Object>>} `{at, devices, system, job_kind}` per sample.
     */
    async listWorkerSamples({ workerId, since, until }) {
        try {
            return await this.db.sequelize.query(
                `SELECT at, devices, system, job_kind
                   FROM gpu_worker_samples
                  WHERE worker_id = :workerId
                    AND at >= :since
                    AND at < :until
                  ORDER BY at ASC`,
                { replacements: { workerId, since, until }, type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    async sampleIdleWorker({ workerId, devices, system = null }) {
        const gpus = Array.isArray(devices) ? devices : [];

        /* **A machine with no GPU is still a machine worth charting.** This used to
           refuse any sample without devices, so a CPU-only volunteer recorded nothing
           at all -- and the worker session has just fixed its side of the same thing.
           Either reading alone is enough to keep the row. */
        if (!gpus.length && !system) return;

        try {
            await this.db.sequelize.query(
                `INSERT INTO gpu_worker_samples (worker_id, attempt_id, at, devices, system, job_kind)
                 VALUES (:workerId, NULL, date_trunc('minute', NOW()), :devices, :system, NULL)
                 ON CONFLICT (worker_id, at)
                 DO UPDATE SET devices = EXCLUDED.devices,
                               system = COALESCE(EXCLUDED.system, gpu_worker_samples.system)
                 WHERE gpu_worker_samples.attempt_id IS NULL`,
                {
                    replacements: {
                        workerId,
                        devices: JSON.stringify(gpus),
                        /* `COALESCE` above rather than a plain overwrite: two polls can
                           land in one minute and the second may carry no system block,
                           and losing a reading to a later emptier one would be a gap
                           nobody caused. */
                        system: system ? JSON.stringify(system) : null,
                    },
                }
            );
        } catch (error) {
            /* **Never fails the poll.** A worker asking for work must not be turned away
               because bookkeeping failed; the chart missing a minute is the smaller loss
               by a long way. Logged so it is not silent. */
            logger.error('Error::' + error);
        }
    }

    /**
     * Throw away GPU readings older than the retention window.
     *
     * One row per machine per minute is cheap and unbounded, which is the shape
     * of problem nobody notices until a year has passed. `SAMPLE_RETENTION_DAYS`
     * is what the charts can look back over; past that the rows answer nothing
     * anybody asks.
     *
     * Swept from the pool read rather than from the heartbeat: a delete on every
     * heartbeat is a write per machine per ten seconds to achieve nothing most
     * of the time, and the range is an index scan that costs nothing when there
     * is nothing old.
     *
     * @async
     * @returns {Promise<void>}
     * @throws {Error} Re-throws any database failure.
     */
    async dropExpiredWorkerSamples() {
        try {
            await this.db.sequelize.query(
                `DELETE FROM gpu_worker_samples
                  WHERE at < NOW() - (:days * INTERVAL '1 day')`,
                { replacements: { days: SAMPLE_RETENTION_DAYS } }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    async markStaleWorkersOffline() {
        try {
            return await this.db.sequelize.query(
                `UPDATE gpu_workers
                    SET state = 'offline'
                  WHERE id IN (
                        SELECT id
                          FROM gpu_workers
                         WHERE state = 'online'
                           AND COALESCE(last_seen_at, enrolled_at)
                               < NOW() - (:offlineSeconds * INTERVAL '1 second')
                         ORDER BY id ASC
                           FOR UPDATE SKIP LOCKED)
              RETURNING id, name, last_seen_at`,
                {
                    replacements: { offlineSeconds: WORKER_OFFLINE_SECONDS },
                    type: QueryTypes.SELECT,
                }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Fetch the pool: every worker, with whatever it is running right now.
     *
     * One row per worker per live attempt, and one row for an idle worker with
     * the attempt columns null. Left as rows rather than grouped here, because
     * grouping is shaping and belongs in the service.
     *
     * @async
     * @returns {Promise<Array<Object>>} Worker rows joined to their live attempts.
     * @throws {Error} Re-throws any database failure.
     */
    async listWorkerPoolRows() {
        try {
            return await this.db.sequelize.query(
                `SELECT w.id,
                        w.name,
                        w.state,
                        w.slot_count,
                        w.worker_version,
                        w.platform,
                        w.update_state,
                        w.update_message,
                        w.operator_action,
                        w.resume_requested_at,
                        w.capabilities,
                        w.enrolled_at,
                        w.last_seen_at,
                        w.up_since,
                        w.dataset_keep_free_bytes::float8 AS dataset_keep_free_bytes,
                        w.clear_dataset_cache_requested_at,
                        a.id               AS attempt_id,
                        a.state            AS attempt_state,
                        a.slot_index       AS attempt_slot_index,
                        a.lease_epoch      AS attempt_lease_epoch,
                        a.lease_expires_at AS attempt_lease_expires_at,
                        a.last_heartbeat_at,
                        a.leased_at        AS attempt_leased_at,
                        a.capabilities_snapshot,
                        s.at               AS sample_at,
                        s.devices          AS sample_devices,
                        s.system           AS sample_system,
                        a.progress_done::float8 AS progress_done,
                        a.progress_total::float8 AS progress_total,
                        a.progress_unit,
                        a.progress_phase,
                        a.progress_elapsed_s,
                        j.id               AS job_id,
                        j.kind             AS job_kind,
                        j.state            AS job_state,
                        j.batch_id         AS job_batch_id,
                        j.name             AS job_name,
                        j.spec             AS job_spec
                   FROM gpu_workers w
                   LEFT JOIN gpu_job_attempts a
                          ON a.worker_id = w.id
                         AND a.state IN (${LIVE_ATTEMPT_STATES_SQL})
                   LEFT JOIN gpu_jobs j
                          ON j.id = a.job_id
                   /* The machine's most recent reading, which the heartbeat
                      writes while work is running. Preferred over the attempt's
                      capabilities_snapshot because that one is taken at the
                      poll, before the job starts, and reads near-idle. */
                   LEFT JOIN LATERAL (
                        SELECT at, devices, system
                          FROM gpu_worker_samples
                         WHERE worker_id = w.id
                         ORDER BY at DESC
                         LIMIT 1
                   ) s ON TRUE
                  ORDER BY w.name ASC, w.id ASC, a.slot_index ASC, a.id ASC`,
                { type: QueryTypes.SELECT }
            );
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    // Jobs
    // -----------------------------------------------------------------

    /**
     * Insert one or more jobs.
     *
     * All of them in one transaction, because the pieces of a split video are
     * only meaningful together: half a batch is worse than none, since a human
     * would have to work out which pieces are missing before resubmitting.
     *
     * @async
     * @param {Array<Object>} rows - Rows for `gpu_jobs`.
     * @returns {Promise<Array<Object>>} The created rows, plain.
     * @throws {Error} Re-throws after rolling back if any insert fails.
     */
    async createJobs(rows) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const created = await this.db.gpu_jobs.bulkCreate(rows, { transaction, returning: true });

            await transaction.commit();

            return created.map((job) => job.get({ plain: true }));
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * List jobs, newest first unless asked otherwise.
     *
     * Each job carries the progress of its **latest attempt**, whatever state that
     * attempt is in (#104, gap 23). A failed job showing how far its last try got
     * is useful; a failed job showing nothing is a second way of saying "failed".
     * The alternative was a detail call per visible row -- fifty-one requests to
     * draw one page -- and it was rejected for that reason.
     *
     * Nulls are left as nulls. A leased job that has not heartbeated yet has no
     * progress, which is not the same as no progress *made*, and the screens draw
     * a dash rather than an empty bar for exactly that distinction.
     *
     * **Which machine ran it comes back too**, by the same route: `worker_id` and
     * `worker_name` from the latest attempt, and `workers_used`, a count of the
     * distinct machines that have attempted the job. `DESIGN.md` gap 17 said this
     * was "not recorded anywhere", which was a reading of the *fixture* rather than
     * of the database -- the fixture's `workers.using` is present tense and reads 0
     * once a job is over. `gpu_job_attempts.worker_id` has always recorded it, and a
     * job retried on a second machine is exactly the case worth seeing.
     *
     * @async
     * @param {Object} [filters]
     * @param {string} [filters.state] - Only jobs in this state.
     * @param {string} [filters.kind] - Only jobs of this kind.
     * @param {string} [filters.batchId] - Only jobs in this batch.
     * @param {Date} [filters.createdAfter] - Queued at or after this instant.
     * @param {Date} [filters.createdBefore] - Queued before this instant.
     * @param {Date} [filters.finishedAfter] - Finished at or after this instant.
     * @param {Date} [filters.finishedBefore] - Finished before this instant.
     * @param {string} [filters.search] - Matched against name, the video's source name and batch id.
     * @param {string} [filters.sort] - A key of {@link JOB_SORT_COLUMNS}.
     * @param {string} [filters.direction] - `asc` or `desc`.
     * @param {number} [filters.limit] - Page size.
     * @param {number} [filters.offset] - Rows to skip.
     * @returns {Promise<{jobs: Array<Object>, total: number}>} The page, and how many matched in total.
     * @throws {Error} Re-throws any database failure.
     */
    async listJobs(filters = {}) {
        try {
            const { where, replacements } = jobFilterSql(filters);

            // Whitelisted, because this is interpolated rather than bound -- a
            // column name cannot be a parameter.
            const column = JOB_SORT_COLUMNS[filters.sort] || JOB_SORT_COLUMNS.created_at;
            const direction = filters.direction === 'asc' ? 'ASC' : 'DESC';

            // The id tie-breaker is not decoration. A batch's pieces are all
            // inserted in the same statement and share a `created_at` to the
            // microsecond, so without it two pages of the same list could show
            // the same piece twice and miss another. It matters more now: `name`
            // and `finished_at` are both nullable, and NULLs tie with each other.
            //
            // It follows the direction rather than being fixed at DESC, so that
            // ascending and descending are exact reverses of one another. Either
            // way is a stable total order and pages correctly; a fixed DESC is
            // simply surprising, because reversing the sort would then leave
            // tied rows in the order they were already in.
            const order = `ORDER BY ${column} ${direction} NULLS LAST, j.id ${direction}`;

            /* **The best mAP a training run reached, and only when the caller asked for
               training jobs.** The Training screen shows it; the Jobs screen does not,
               and 9,566 of 9,574 jobs on this database are inference.

               Measured rather than reasoned, over a page of 50:

                 unfiltered   1.4ms -> 23.4ms   (+22ms, paid by rows that cannot use it)
                 kind=training 0.6ms ->  0.8ms   (+0.2ms)

               So it is scoped to the filter rather than always on. A lateral cannot
               fire conditionally per row, but it can be left out of the statement
               entirely when nothing will read it.

               **Derived rather than stored, which is the opposite of the call made for
               dataset image counts and model checksums, and deliberately so.** Those
               are expensive and immutable -- counting an archive or hashing a file,
               for a value that cannot change. This is neither: it is an aggregate over
               tens of indexed rows, and epochs *do* change. Ten of them were rewritten
               this afternoon repairing a mis-mapped run, and a stored best would have
               gone stale at that moment with nothing to say so.

               **Absent on an unfiltered page, rather than null.** The two say different
               things and the difference is load-bearing here: null means this training
               job reached no epoch, absent means this response shape does not carry the
               field at all. Selecting NULL for it when unfiltered would collapse those
               into one value and quietly answer "no mAP" for every inference job. */
            const bestMap = filters.kind === 'training'
                ? `LEFT JOIN LATERAL (
                        SELECT max(e.map50) AS best_map50
                          FROM training_runs r
                          JOIN epochs e ON e.training_run_id = r.id
                         WHERE r.job_id = j.id
                   ) best ON TRUE`
                : '';

            const jobs = await this.db.sequelize.query(
                `SELECT j.*,
                        a.progress_done::float8 AS progress_done,
                        a.progress_total::float8 AS progress_total,
                        a.progress_unit,
                        a.progress_phase,
                        a.progress_elapsed_s,
                        /* **The Updated column is otherwise faithfully stale.** Nothing on
                           the heartbeat path touches the job row, so gpu_jobs.updated_at
                           stops moving the moment a job is created while its attempt keeps
                           reporting every minute.

                           Added to the read rather than making the write churn. An UPDATE
                           per running job per minute writes a new tuple at the end of the
                           heap, and that is exactly what reshuffled rows and closed expanded
                           panels on the Datasets screen -- see c49990fd. A stale cell is the
                           smaller problem, and this is the smaller fix. */
                        a.last_heartbeat_at,
                        a.worker_id,
                        ${filters.kind === 'training' ? 'best.best_map50,' : ''}
                        w.name AS worker_name,
                        (SELECT count(DISTINCT worker_id)::int
                           FROM gpu_job_attempts
                          WHERE job_id = j.id) AS workers_used
                   FROM gpu_jobs j
                   LEFT JOIN LATERAL (
                        SELECT progress_done::float8 AS progress_done, progress_total::float8 AS progress_total, progress_unit,
                               progress_phase, progress_elapsed_s, last_heartbeat_at,
                               worker_id
                          FROM gpu_job_attempts
                         WHERE job_id = j.id
                         ORDER BY id DESC
                         LIMIT 1
                   ) a ON TRUE
                   LEFT JOIN gpu_workers w ON w.id = a.worker_id
                   ${bestMap}
                   ${where}
                   ${order}
                  LIMIT :limit OFFSET :offset`,
                {
                    replacements: { ...replacements, limit: filters.limit, offset: filters.offset },
                    type: QueryTypes.SELECT,
                }
            );

            // Counted without the lateral join: it produces exactly one row per
            // job, so joining it here would cost the same work for the same answer.
            const [{ total }] = await this.db.sequelize.query(
                `SELECT count(*)::int AS total FROM gpu_jobs j ${where}`,
                { replacements, type: QueryTypes.SELECT }
            );

            return {
                jobs: jobs.map((job) => ({
                    ...job,
                    progress_elapsed_s: job.progress_elapsed_s === null
                        ? null
                        : Number(job.progress_elapsed_s),
                })),
                total,
            };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Jobs grouped into batches, a page at a time, with how far each has got (#268).
     *
     * A batch is the pieces of one split run, sharing a `batch_id`; a job without one is
     * a group of its own. **The filters choose groups, the counts cover every piece**: a
     * group is listed when any of its pieces matches, and its numbers are over all of
     * them, so asking for `state=failed` lists the runs with a failure in them and still
     * says how many pieces of each finished.
     *
     * Frames: a piece's extent is its range, or what it really covered when it finished
     * short; done is the whole extent for a succeeded piece and the latest heartbeat's
     * frames for a running one; left is what queued and running pieces still have to do.
     * Null when no piece has a range.
     *
     * @async
     * @param {Object} filters - The job list's filters (`kinds` for several kinds),
     *   plus `issues`, `sort` (a key of {@link BATCH_SORT_COLUMNS}), `direction`,
     *   `limit` and `offset`.
     * @returns {Promise<{batches: Array<Object>, total: number}>}
     * @throws {Error} Re-throws any database failure.
     */
    async listBatches(filters = {}) {
        try {
            const { where, replacements } = jobFilterSql(filters);

            /* `live` reads naturally ascending -- running first -- so its direction is the
               other way up from every other key's default. */
            const key = BATCH_SORT_COLUMNS[filters.sort] ? filters.sort : 'live';
            const asc = (filters.direction || (key === 'live' ? 'asc' : 'desc')) === 'asc';
            const order = key === 'live'
                ? BATCH_SORT_COLUMNS.live
                    .replace('ASC_OR_DESC', asc ? 'ASC' : 'DESC')
                    .replace('DESC_OR_ASC', asc ? 'DESC NULLS LAST' : 'ASC NULLS FIRST')
                : BATCH_SORT_COLUMNS[key].split(/,(?![^(]*\))/)
                    .map((part) => `${part.trim()} ${asc ? 'ASC' : 'DESC'} NULLS LAST`).join(', ');

            // Some succeeded and some failed or expired: the screens' *Issues*.
            const having = filters.issues ? 'WHERE g.succeeded > 0 AND g.failed + g.expired > 0' : '';

            const rows = await this.db.sequelize.query(
                `WITH hit AS (
                      SELECT j.id, j.batch_id FROM gpu_jobs j ${where}
                 ),
                 member AS (
                      /* Two halves so each can use its index: every piece of a batch that
                         had a hit, and each unbatched job that was one. */
                      SELECT j.* FROM gpu_jobs j
                       WHERE j.batch_id IN (SELECT batch_id FROM hit WHERE batch_id IS NOT NULL)
                      UNION ALL
                      SELECT j.* FROM gpu_jobs j
                       WHERE j.batch_id IS NULL AND j.id IN (SELECT id FROM hit WHERE batch_id IS NULL)
                 ),
                 piece AS (
                      SELECT m.id, m.batch_id, m.state, m.created_at, m.finished_at,
                             coalesce(m.batch_id::text, 'job-' || m.id) AS key,
                             a.last_heartbeat_at, a.first_leased_at, w.name AS worker_name,
                             CASE WHEN a.progress_unit = 'frames' THEN a.progress_done END AS frames_seen,
                             r.frames,
                             ${RUN_SECONDS_SQL.replace(/\bj\.state\b/g, 'm.state')} AS run_seconds,
                             /* Finished short -- the video ran out -- covers what it covered. */
                             CASE WHEN m.state = 'succeeded' AND a.completed_through_frame IS NOT NULL
                                  THEN least(r.frames, greatest(0, a.completed_through_frame - r.start_frame))
                                  ELSE r.frames END AS extent
                        FROM member m
                        LEFT JOIN LATERAL (
                             SELECT CASE WHEN m.spec->'range'->>'end_frame' ~ '^[0-9]+$'
                                          AND m.spec->'range'->>'start_frame' ~ '^[0-9]+$'
                                         THEN (m.spec->'range'->>'end_frame')::bigint
                                              - (m.spec->'range'->>'start_frame')::bigint END AS frames,
                                    CASE WHEN m.spec->'range'->>'start_frame' ~ '^[0-9]+$'
                                         THEN (m.spec->'range'->>'start_frame')::bigint END AS start_frame
                        ) r ON TRUE
                        LEFT JOIN LATERAL (
                             SELECT progress_done, progress_unit, last_heartbeat_at, worker_id,
                                    completed_through_frame,
                                    leased_at AS attempt_leased_at, finished_at AS attempt_finished_at,
                                    (SELECT min(leased_at) FROM gpu_job_attempts WHERE job_id = m.id) AS first_leased_at
                               FROM gpu_job_attempts
                              WHERE job_id = m.id
                              ORDER BY id DESC
                              LIMIT 1
                        ) a ON TRUE
                        LEFT JOIN gpu_workers w ON w.id = a.worker_id
                 ),
                 grouped AS (
                      SELECT key,
                             min(id) AS first_job_id,
                             count(*)::int AS pieces,
                             count(*) FILTER (WHERE state = 'queued')::int AS queued,
                             count(*) FILTER (WHERE state = 'leased')::int AS leased,
                             count(*) FILTER (WHERE state = 'succeeded')::int AS succeeded,
                             count(*) FILTER (WHERE state = 'failed')::int AS failed,
                             count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled,
                             count(*) FILTER (WHERE state = 'interrupted')::int AS interrupted,
                             count(*) FILTER (WHERE state = 'expired')::int AS expired,
                             sum(extent)::float8 AS frames_total,
                             CASE WHEN count(frames) > 0 THEN sum(CASE
                                  WHEN state = 'succeeded' THEN extent
                                  WHEN state = 'leased' THEN least(coalesce(frames_seen, 0), frames)
                                  ELSE 0 END)::float8 END AS frames_done,
                             CASE WHEN count(frames) > 0 THEN sum(CASE
                                  WHEN state = 'queued' THEN frames
                                  WHEN state = 'leased' THEN greatest(0, frames - coalesce(frames_seen, 0))
                                  ELSE 0 END)::float8 END AS frames_left,
                             min(created_at) AS created_at,
                             min(first_leased_at) AS started_at,
                             ${PACE_AGGREGATES},
                             CASE WHEN count(*) FILTER (WHERE state IN ('queued', 'leased')) = 0
                                  THEN max(finished_at) END AS finished_at,
                             greatest(max(created_at), max(finished_at), max(last_heartbeat_at)) AS last_activity_at,
                             coalesce(array_agg(DISTINCT worker_name ORDER BY worker_name)
                                      FILTER (WHERE state = 'leased' AND worker_name IS NOT NULL),
                                      '{}') AS running_on,
                             min(worker_name) AS worker_name
                        FROM piece
                       GROUP BY key
                 )
                 SELECT g.*, count(*) OVER ()::int AS total
                   FROM grouped g
                   JOIN gpu_jobs f ON f.id = g.first_job_id
                   LEFT JOIN sessions s
                          ON s.session_id = CASE WHEN f.spec->'session'->>'session_id' ~ '^[0-9]+$'
                                                 THEN (f.spec->'session'->>'session_id')::int END
                   ${having}
                  ORDER BY ${order}, g.key ${asc ? 'ASC' : 'DESC'}
                  LIMIT :limit OFFSET :offset`,
                {
                    replacements: { ...replacements, limit: filters.limit, offset: filters.offset },
                    type: QueryTypes.SELECT,
                }
            );

            /* A page past the end carries no row to read the window count from, so the
               total is asked again rather than reported as zero. */
            let total = rows.length ? rows[0].total : 0;
            if (!rows.length && filters.offset > 0) {
                ({ total } = await this.listBatches({ ...filters, limit: 1, offset: 0 }));
            }

            // The first piece as the job list draws it: name, spec, kind, progress, worker.
            const { jobs } = rows.length
                ? await this.listJobs({ ids: rows.map((row) => row.first_job_id), limit: rows.length, offset: 0 })
                : { jobs: [] };
            const byId = new Map(jobs.map((job) => [job.id, job]));

            return {
                batches: rows.map(({ total: _total, first_job_id: firstJobId, worker_name: _worker, ...row }) => ({
                    key: row.key,
                    batch_id: row.key.startsWith('job-') ? null : row.key,
                    pieces: row.pieces,
                    states: {
                        queued: row.queued, leased: row.leased, succeeded: row.succeeded, failed: row.failed,
                        cancelled: row.cancelled, interrupted: row.interrupted, expired: row.expired,
                    },
                    frames_total: row.frames_done === null ? null : row.frames_total,
                    frames_done: row.frames_done,
                    frames_left: row.frames_left,
                    created_at: row.created_at,
                    started_at: row.started_at,
                    finished_at: row.finished_at,
                    last_activity_at: row.last_activity_at,
                    running_on: row.running_on,
                    pace: paceOf(row),
                    job: byId.get(firstJobId) || null,
                })),
                total,
            };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * **How much inference is waiting and running, in dives and lines** (#268).
     *
     * Isaac: *"I'm just irritated that there is 2700 queued sections -- maybe if we showed
     * how many dives and lines are queued instead."* Pieces are how the work is cut, not how
     * a person counts it. A dive or line is counted once however many models and pieces
     * are on it, read from the session each piece names. *Waiting* is a place with a
     * piece queued, *running* one with a piece on a GPU; a line can be both.
     *
     * Isaac, 2026-12-27: *"dives, lines, and then sections should be the unit everywhere."*
     * So finished work is counted the same way. *Finished* is a line with a piece that
     * succeeded since `finishedAfter` and nothing left queued or running on it. *Attention*
     * is a line with a piece that failed since then, *cancelled* one with a piece cancelled since then.
     *
     * @async
     * @param {Date} [finishedAfter] - Start of the range finished and attention count over.
     * @returns {Promise<{waiting: Object, running: Object, finished: Object, attention: Object, cancelled: Object, since: string}>}
     *   Each `{surveys, dives, lines, pieces}`; `finished` adds `frames`.
     * @throws {Error} Re-throws any database failure.
     */
    async countRunPlaces(finishedAfter = new Date(Date.now() - 24 * 3600e3)) {
        try {
            const rows = await this.db.sequelize.query(
                `SELECT j.state,
                        count(DISTINCT s.project_id)::int AS surveys,
                        count(DISTINCT (s.project_id, s.dive))::int AS dives,
                        count(DISTINCT (s.project_id, s.dive, s.line))::int AS lines,
                        count(*)::int AS pieces
                   FROM gpu_jobs j
                   LEFT JOIN sessions s
                          ON s.session_id = CASE WHEN j.spec->'session'->>'session_id' ~ '^[0-9]+$'
                                                 THEN (j.spec->'session'->>'session_id')::int END
                  WHERE j.kind IN ('inference', 'tracking') AND j.state IN ('queued', 'leased')
                  GROUP BY j.state`,
                { type: QueryTypes.SELECT }
            );
            const of = (state) => {
                const row = rows.find((one) => one.state === state);
                return row
                    ? { surveys: row.surveys, dives: row.dives, lines: row.lines, pieces: row.pieces }
                    : { surveys: 0, dives: 0, lines: 0, pieces: 0 };
            };
            // A place is one line of one survey, whichever model or piece is on it.
            const [done] = await this.db.sequelize.query(
                `WITH p AS (
                    SELECT j.state, j.finished_at, s.project_id, s.dive, s.line,
                           CASE WHEN j.spec->'range'->>'end_frame' ~ '^[0-9]+$' AND j.spec->'range'->>'start_frame' ~ '^[0-9]+$'
                                THEN (j.spec->'range'->>'end_frame')::bigint - (j.spec->'range'->>'start_frame')::bigint END AS frames
                      FROM gpu_jobs j
                      JOIN sessions s
                        ON s.session_id = CASE WHEN j.spec->'session'->>'session_id' ~ '^[0-9]+$'
                                               THEN (j.spec->'session'->>'session_id')::int END
                     WHERE j.kind IN ('inference', 'tracking')),
                 busy AS (SELECT DISTINCT project_id, dive, line FROM p WHERE state IN ('queued', 'leased')),
                 fin AS (SELECT p.* FROM p
                          WHERE p.state = 'succeeded' AND p.finished_at >= :after
                            AND NOT EXISTS (SELECT 1 FROM busy b WHERE b.project_id = p.project_id
                                              AND b.dive IS NOT DISTINCT FROM p.dive AND b.line IS NOT DISTINCT FROM p.line)),
                 bad AS (SELECT * FROM p WHERE p.state IN ('failed', 'expired') AND p.finished_at >= :after),
                 gone AS (SELECT * FROM p WHERE p.state = 'cancelled' AND p.finished_at >= :after)
                SELECT (SELECT count(DISTINCT project_id) FROM fin)::int AS f_surveys,
                       (SELECT count(DISTINCT (project_id, dive)) FROM fin)::int AS f_dives,
                       (SELECT count(DISTINCT (project_id, dive, line)) FROM fin)::int AS f_lines,
                       (SELECT count(*) FROM fin)::int AS f_pieces,
                       (SELECT coalesce(sum(frames), 0) FROM fin)::bigint AS f_frames,
                       (SELECT count(DISTINCT project_id) FROM bad)::int AS a_surveys,
                       (SELECT count(DISTINCT (project_id, dive)) FROM bad)::int AS a_dives,
                       (SELECT count(DISTINCT (project_id, dive, line)) FROM bad)::int AS a_lines,
                       (SELECT count(*) FROM bad)::int AS a_pieces,
                       (SELECT count(DISTINCT project_id) FROM gone)::int AS c_surveys,
                       (SELECT count(DISTINCT (project_id, dive)) FROM gone)::int AS c_dives,
                       (SELECT count(DISTINCT (project_id, dive, line)) FROM gone)::int AS c_lines,
                       (SELECT count(*) FROM gone)::int AS c_pieces`,
                { type: QueryTypes.SELECT, replacements: { after: finishedAfter } }
            );
            return {
                waiting: of('queued'),
                running: of('leased'),
                finished: { surveys: done.f_surveys, dives: done.f_dives, lines: done.f_lines, pieces: done.f_pieces, frames: Number(done.f_frames) },
                attention: { surveys: done.a_surveys, dives: done.a_dives, lines: done.a_lines, pieces: done.a_pieces },
                cancelled: { surveys: done.c_surveys, dives: done.c_dives, lines: done.c_lines, pieces: done.c_pieces },
                since: finishedAfter.toISOString(),
            };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Inference grouped into runs -- one survey by one model -- a page at a time (#268).
     *
     * Isaac: *"Queuing up a job and having 2,360 things to look at is ridiculously too
     * much."* Every queue action splits into a batch per line and a piece per stretch of
     * video, so thousands of pieces are a handful of runs. A run is every inference piece
     * whose session belongs to one project, run by one model; **the survey comes from the
     * session's own row, never from parsing a job name.** Any other kind of job --
     * training, a dataset build, a diagnostic -- is a row of its own, keyed `job-<id>`,
     * as the batch list keys a job with no batch.
     *
     * **The filters choose runs, the counts cover every piece**, the batch list's rule: a
     * run is listed when any of its pieces matches.
     *
     * Dives and lines are counted by how their own pieces stand -- see {@link PART_STATE}
     * -- so *dives done* is dives every piece of which finished and at least one succeeded.
     *
     * @async
     * @param {Object} filters - The job list's filters (`kinds` for several kinds), plus
     *   `issues`, `active` (true: queued or running pieces left; false: none), `key` (one
     *   run), `sort`, `direction`, `limit` and `offset`.
     * @returns {Promise<{runs: Array<Object>, total: number, active_total: number, finished_total: number}>}
     * @throws {Error} Re-throws any database failure.
     */
    async listRuns(filters = {}) {
        try {
            const { kinds, ...rest } = filters;
            const scopeKinds = kinds && kinds.length ? kinds : JOB_KINDS_LISTED;
            const { where, replacements } = jobFilterSql({ ...rest, kinds: undefined });
            const hit = where ? where.replace(/^WHERE /, '') : 'TRUE';

            const key = RUN_SORT_COLUMNS[filters.sort] ? filters.sort : 'live';
            const asc = (filters.direction || (key === 'live' ? 'asc' : 'desc')) === 'asc';
            const order = key === 'live'
                ? RUN_SORT_COLUMNS.live
                    .replace('ASC_OR_DESC', asc ? 'ASC' : 'DESC')
                    .replace('DESC_OR_ASC', asc ? 'DESC NULLS LAST' : 'ASC NULLS FIRST')
                : RUN_SORT_COLUMNS[key].split(/,(?![^(]*\))/)
                    .map((part) => `${part.trim()} ${asc ? 'ASC' : 'DESC'} NULLS LAST`).join(', ');

            // Which runs are listed at all; the counts of active and finished are over these.
            const listedWhere = ['g.hit'];
            if (filters.issues) listedWhere.push('g.succeeded > 0 AND g.failed + g.expired > 0');
            if (filters.key) listedWhere.push('g.key = :key');
            const activeWhere = filters.active === true ? 'WHERE l.queued + l.leased > 0'
                : (filters.active === false ? 'WHERE l.queued + l.leased = 0' : '');

            const rows = await this.db.sequelize.query(
                `WITH ${runPieceSql('j.kind IN (:scopeKinds)', hit)},
                 dive_g AS (SELECT key, dive, ${PART_STATE} AS state FROM piece WHERE dive IS NOT NULL GROUP BY key, dive),
                 line_g AS (SELECT key, dive, line, ${PART_STATE} AS state FROM piece WHERE dive IS NOT NULL GROUP BY key, dive, line),
                 dive_c AS (SELECT key, ${PART_COUNTS} FROM dive_g GROUP BY key),
                 line_c AS (SELECT key, ${PART_COUNTS} FROM line_g GROUP BY key),
                 grouped AS (
                      SELECT key, min(id) AS first_job_id, bool_or(hit) AS hit, min(project_id) AS project_id,
                             ${PIECE_AGGREGATES}
                        FROM piece
                       GROUP BY key
                 ),
                 listed AS (
                      SELECT g.*, f.kind, p.name AS survey,
                             CASE WHEN f.spec->'model'->>'ml_model_id' ~ '^[0-9]+$'
                                  THEN (f.spec->'model'->>'ml_model_id')::int END AS ml_model_id,
                             coalesce(m.name, f.spec->'model'->>'name') AS model_name,
                             to_jsonb(dc) - 'key' AS dives, to_jsonb(lc) - 'key' AS lines,
                             count(*) FILTER (WHERE g.queued + g.leased > 0) OVER ()::int AS active_total,
                             count(*) FILTER (WHERE g.queued + g.leased = 0) OVER ()::int AS finished_total
                        FROM grouped g
                        JOIN gpu_jobs f ON f.id = g.first_job_id
                        LEFT JOIN projects p ON p.project_id = g.project_id
                        LEFT JOIN ml_models m
                               ON m.id = CASE WHEN f.spec->'model'->>'ml_model_id' ~ '^[0-9]+$'
                                              THEN (f.spec->'model'->>'ml_model_id')::int END
                        LEFT JOIN dive_c dc ON dc.key = g.key
                        LEFT JOIN line_c lc ON lc.key = g.key
                       WHERE ${listedWhere.join(' AND ')}
                 )
                 SELECT l.*, count(*) OVER ()::int AS total
                   FROM listed l
                   ${activeWhere}
                  ORDER BY ${order}, l.key ${asc ? 'ASC' : 'DESC'}
                  LIMIT :limit OFFSET :offset`,
                {
                    replacements: {
                        ...replacements, scopeKinds, key: filters.key,
                        limit: filters.limit || 50, offset: filters.offset || 0,
                    },
                    type: QueryTypes.SELECT,
                }
            );

            /* A page past the end carries no row to read the window counts from. */
            if (!rows.length && filters.offset > 0) {
                const { total, active_total: active, finished_total: finished } = await this.listRuns({ ...filters, limit: 1, offset: 0 });
                return { runs: [], total, active_total: active, finished_total: finished };
            }

            // A row that is one job draws as that job; a run draws its first piece for the session.
            const { jobs } = rows.length
                ? await this.listJobs({ ids: rows.map((row) => row.first_job_id), limit: rows.length, offset: 0 })
                : { jobs: [] };
            const byId = new Map(jobs.map((job) => [job.id, job]));
            const counts = (part) => (part ? {
                total: part.total, done: part.done, running: part.running, queued: part.queued,
                failed: part.failed, cancelled: part.cancelled,
            } : { total: 0, done: 0, running: 0, queued: 0, failed: 0, cancelled: 0 });

            return {
                runs: rows.map((row) => ({
                    key: row.key,
                    kind: row.kind,
                    is_run: !row.key.startsWith('job-'),
                    project_id: row.project_id,
                    survey: row.survey,
                    ml_model_id: row.ml_model_id,
                    model: row.model_name,
                    ...partRow(row),
                    dives: counts(row.dives),
                    lines: counts(row.lines),
                    job: byId.get(row.first_job_id) || null,
                })),
                total: rows.length ? rows[0].total : 0,
                active_total: rows.length ? rows[0].active_total : 0,
                finished_total: rows.length ? rows[0].finished_total : 0,
            };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * One run's dives, each counted as a run is, in dive order (#268).
     *
     * @async
     * @param {{projectId: number, modelKey: string}} run - From the run's key.
     * @returns {Promise<Array<Object>>} One row per dive, `lines` counted by line state.
     * @throws {Error} Re-throws any database failure.
     */
    async listRunDives(run) {
        try {
            const rows = await this.db.sequelize.query(
                `WITH ${runPieceSql(RUN_SCOPE, 'TRUE')},
                 line_g AS (SELECT dive, line, ${PART_STATE} AS state FROM piece GROUP BY dive, line),
                 line_c AS (SELECT dive, ${PART_COUNTS} FROM line_g GROUP BY dive),
                 dive_g AS (SELECT dive, ${PIECE_AGGREGATES} FROM piece GROUP BY dive)
                 SELECT d.*, to_jsonb(lc) - 'dive' AS lines
                   FROM dive_g d
                   LEFT JOIN line_c lc ON lc.dive IS NOT DISTINCT FROM d.dive
                  ORDER BY ${naturalOrder('d.dive')}`,
                { replacements: { projectId: run.projectId, modelKey: run.modelKey }, type: QueryTypes.SELECT }
            );

            return rows.map((row) => ({ dive: row.dive, ...partRow(row), lines: row.lines }));
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * One dive of one run, a row per line, in line order (#268).
     *
     * @async
     * @param {{projectId: number, modelKey: string}} run - From the run's key.
     * @param {?string} dive - The dive as `sessions.dive` spells it; null for pieces with none.
     * @returns {Promise<Array<Object>>} One row per line, with the sessions and batches in it.
     * @throws {Error} Re-throws any database failure.
     */
    async listRunLines(run, dive) {
        try {
            const rows = await this.db.sequelize.query(
                `WITH ${runPieceSql(`${RUN_SCOPE} AND s.dive IS NOT DISTINCT FROM :dive`, 'TRUE')}
                 SELECT line, ${PIECE_AGGREGATES},
                        array_agg(DISTINCT session_id ORDER BY session_id) FILTER (WHERE session_id IS NOT NULL) AS session_ids
                   FROM piece
                  GROUP BY line
                  ORDER BY ${naturalOrder('line')}`,
                { replacements: { projectId: run.projectId, modelKey: run.modelKey, dive }, type: QueryTypes.SELECT }
            );

            return rows.map((row) => ({ line: row.line, ...partRow(row), session_ids: row.session_ids || [] }));
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * The pieces of one line of one run, as the job list returns jobs, in video order (#268).
     *
     * @async
     * @param {{projectId: number, modelKey: string}} run - From the run's key.
     * @param {?string} dive - As {@link GpuRepository#listRunLines} takes it.
     * @param {?string} line - The line as `sessions.line` spells it.
     * @returns {Promise<Array<Object>>} Jobs.
     * @throws {Error} Re-throws any database failure.
     */
    async listRunPieces(run, dive, line) {
        try {
            const ids = await this.db.sequelize.query(
                `WITH ${runPieceSql(`${RUN_SCOPE} AND s.dive IS NOT DISTINCT FROM :dive AND s.line IS NOT DISTINCT FROM :line`, 'TRUE')}
                 SELECT id FROM piece ORDER BY start_frame NULLS LAST, id LIMIT 500`,
                { replacements: { projectId: run.projectId, modelKey: run.modelKey, dive, line }, type: QueryTypes.SELECT }
            );

            if (!ids.length) return [];

            const { jobs } = await this.listJobs({ ids: ids.map((row) => row.id), limit: ids.length, offset: 0 });
            const rank = new Map(ids.map((row, index) => [row.id, index]));
            return jobs.sort((a, b) => rank.get(a.id) - rank.get(b.id));
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * What a session is, in the terms a person would recognise it by.
     *
     * For the watch window: a worker putting inference on somebody's screen can
     * say which survey, dive and line it is working through, rather than an id.
     * Read at lease time rather than frozen onto the job, because a session can
     * be renamed or retyped after a job is queued.
     *
     * Takes either form of `spec.session`. Given `{session_id}` it reads the
     * row; given `{project_id, dive, line, type}` it answers from what it was
     * handed and looks up only the project's name, because that form names a
     * session that does not exist yet -- the ingest creates it afterwards.
     *
     * @async
     * @param {Object} session - `spec.session`, either form.
     * @returns {Promise<Object|null>} `{session_id, project, dive, line, type}`, or null.
     * @throws {Error} Re-throws any database failure.
     */
    async describeSession(session) {
        if (session.session_id) {
            const [row] = await this.db.sequelize.query(
                `SELECT s.session_id, s.dive, s.line, s.type, p.name AS project
                   FROM sessions s
                   LEFT JOIN projects p ON p.project_id = s.project_id
                  WHERE s.session_id = :sessionId`,
                { replacements: { sessionId: session.session_id }, type: QueryTypes.SELECT }
            );

            return row || null;
        }

        if (!session.project_id) {
            return null;
        }

        const [project] = await this.db.sequelize.query(
            'SELECT name FROM projects WHERE project_id = :projectId',
            { replacements: { projectId: session.project_id }, type: QueryTypes.SELECT }
        );

        return {
            session_id: null,
            project: project ? project.name : null,
            dive: session.dive === undefined ? null : session.dive,
            line: session.line === undefined ? null : session.line,
            type: session.type === undefined ? null : session.type,
        };
    }

    /**
     * Fetch one job with every attempt at it and every artifact it produced.
     *
     * @async
     * @param {number} jobId - Job identifier.
     * @returns {Promise<Object|null>} `{job, attempts, artifacts}`, or null when
     * there is no such job.
     * @throws {Error} Re-throws any database failure.
     */
    async getJobDetail(jobId) {
        try {
            const job = await this.db.gpu_jobs.findByPk(jobId);

            if (!job) {
                return null;
            }

            const attempts = await this.db.gpu_job_attempts.findAll({
                where: { job_id: jobId },
                include: [{ model: this.db.gpu_workers, as: 'worker', attributes: ['id', 'name', 'state'] }],
                order: [['lease_epoch', 'ASC'], ['id', 'ASC']],
            });

            const artifacts = await this.db.artifacts.findAll({
                where: { job_id: jobId },
                order: [['id', 'ASC']],
            });

            return {
                job: job.get({ plain: true }),
                attempts: attempts.map((attempt) => attempt.get({ plain: true })),
                artifacts: artifacts.map((artifact) => artifact.get({ plain: true })),
            };
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Fetch the existing orchestration fields needed for Jellyfin reporting.
     *
     * Playback state stays in Jellyfin. These rows reproduce a worker slot's
     * stable device identity and the attempt's last accepted frame position.
     *
     * @async
     * @param {number} attemptId - Attempt identifier.
     * @returns {Promise<Object|null>} Playback context, or null when absent.
     * @throws {Error} Re-throws any database failure.
     */
    /**
     * The job an attempt belongs to, or null.
     *
     * @async
     * @param {number} attemptId
     * @returns {Promise<Object|null>} The `gpu_jobs` row.
     */
    async getJobForAttempt(attemptId) {
        const [job] = await this.db.sequelize.query(
            'SELECT j.* FROM gpu_job_attempts a JOIN gpu_jobs j ON j.id = a.job_id WHERE a.id = :attemptId',
            { replacements: { attemptId }, type: QueryTypes.SELECT }
        );
        return job || null;
    }

    async getAttemptPlaybackContext(attemptId) {
        try {
            const [context] = await this.db.sequelize.query(
                `SELECT attempt.id AS attempt_id,
                        attempt.slot_index,
                        attempt.progress_done::float8 AS progress_done,
                        attempt.progress_total::float8 AS progress_total,
                        attempt.progress_unit,
                        job.spec,
                        worker.id AS worker_id,
                        worker.name AS worker_name,
                        worker.worker_version
                   FROM gpu_job_attempts attempt
                   JOIN gpu_jobs job ON job.id = attempt.job_id
                   JOIN gpu_workers worker ON worker.id = attempt.worker_id
                  WHERE attempt.id = :attemptId`,
                { replacements: { attemptId }, type: QueryTypes.SELECT }
            );

            return context || null;
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Cancel a job.
     *
     * The job row changes at once; a worker running it finds out at its next
     * heartbeat, which is the only channel MARP has for telling it anything. So
     * "cancelled" here means the coordinator has stopped wanting the work, not
     * that the machine has stopped doing it -- the attempt reaches its own
     * terminal state when it reports back.
     *
     * @async
     * @param {number} jobId - Job identifier.
     * @returns {Promise<Object|null>} `{job, changed}`, or null when there is no
     * such job. `changed` is false for a job that had already finished.
     * @throws {Error} Re-throws after rolling back if the update fails.
     */
    async cancelJob(jobId) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [job] = await this.db.sequelize.query(
                'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                { replacements: { jobId }, type: QueryTypes.SELECT, transaction }
            );

            if (!job) {
                await transaction.rollback();
                return null;
            }

            if (TERMINAL_JOB_STATES.includes(job.state)) {
                await transaction.commit();
                return { job, changed: false };
            }

            const [updated] = await this.db.sequelize.query(
                `UPDATE gpu_jobs
                    SET state = 'cancelled', updated_at = NOW(), finished_at = NOW()
                  WHERE id = :jobId
                  RETURNING *`,
                { replacements: { jobId }, type: QueryTypes.SELECT, transaction }
            );

            await transaction.commit();

            return { job: updated, changed: true };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    /**
     * Cancel several jobs at once: a selection by id, or every piece of one run.
     *
     * One transaction, so a run of 82 pieces is cancelled together or not at all,
     * rather than 82 separate requests any of which can fail halfway. The rows are
     * locked first, exactly as `cancelJob` locks its one, so a lease or a result
     * arriving meanwhile waits rather than racing the update.
     *
     * **A finished job is skipped, and says so.** Cancelling something already
     * succeeded does nothing, which is not an error -- but a reader who asked for
     * 82 and got 70 is owed the other 12 and why.
     *
     * @async
     * @param {Object} which - `{ids}` or `{batchId}`, exactly one.
     * @returns {Promise<{cancelled: number[], skipped: Array<{id: number, reason: string}>}>}
     * @throws {Error} Re-throws after rolling back if the update fails.
     */
    async cancelJobs({ ids = null, batchId = null }) {
        const where = ids ? 'id IN (:ids)' : 'batch_id = :batchId';
        const transaction = await this.db.sequelize.transaction();

        try {
            const found = await this.db.sequelize.query(
                `SELECT id, state FROM gpu_jobs WHERE ${where} ORDER BY id FOR UPDATE`,
                { replacements: { ids, batchId }, type: QueryTypes.SELECT, transaction }
            );

            const live = found
                .filter((row) => !TERMINAL_JOB_STATES.includes(row.state))
                .map((row) => Number(row.id));

            const cancelled = live.length
                ? await this.db.sequelize.query(
                    `UPDATE gpu_jobs
                        SET state = 'cancelled', updated_at = NOW(), finished_at = NOW()
                      WHERE id IN (:live)
                      RETURNING id`,
                    { replacements: { live }, type: QueryTypes.SELECT, transaction }
                )
                : [];

            await transaction.commit();

            const skipped = found
                .filter((row) => TERMINAL_JOB_STATES.includes(row.state))
                .map((row) => ({ id: Number(row.id), reason: `already ${row.state}` }));

            /* An id nobody can find is reported rather than dropped, the same as the
               bulk delete: a selection that quietly does less than it names is the
               thing this shape exists to avoid. */
            const seen = new Set(found.map((row) => Number(row.id)));
            for (const id of ids || []) {
                if (!seen.has(Number(id))) skipped.push({ id: Number(id), reason: 'no such job' });
            }

            return { cancelled: cancelled.map((row) => Number(row.id)), skipped };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    /**
     * What deleting every job in one state would actually take with it.
     *
     * **A confirmation has to carry real numbers or it carries none.** The counts
     * measured while this was written -- 1,189 failed jobs, 3,570 attempts, 12,088
     * events -- are the right shape for the sentence and the wrong thing to write into
     * one: they were true on 2026-10-22 and nothing on the page can tell when they stop
     * being true. So the page asks, at the moment the button is pressed, and the
     * sentence is built from the answer.
     *
     * Same query as the delete, minus the delete: the blocked set is excluded by the
     * same `NOT EXISTS`, so what this counts and what would go are the same rows by
     * construction rather than by two expressions agreeing.
     *
     * **The dataset builds come back named.** A failed `inference` job is a row; a
     * failed `dataset_build` is the record of a build somebody ran, and its dataset
     * outlives it. Deleting those is still right -- the dataset is a `datasets` row and
     * is not touched -- but it deserves its own clause rather than being folded into a
     * four-figure total nobody reads.
     *
     * @async
     * @param {string} state - The `gpu_jobs.state` to count. Validated by the caller.
     * @returns {Promise<Object>} Jobs, attempts, events, blocked, and the builds by name.
     * @throws {Error} Re-throws any database failure.
     */
    async previewDeleteJobsInState(state) {
        const [totals] = await this.db.sequelize.query(
            `WITH mine AS (
                 SELECT j.id,
                        EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = j.id) AS held
                   FROM gpu_jobs j
                  WHERE j.state = :state
             ),
             going AS (SELECT id FROM mine WHERE NOT held)
             SELECT (SELECT COUNT(*) FROM going)                     AS jobs,
                    (SELECT COUNT(*) FROM mine WHERE held)           AS blocked,
                    (SELECT COUNT(*) FROM gpu_job_attempts t
                      WHERE t.job_id IN (SELECT id FROM going))      AS attempts,
                    (SELECT COUNT(*) FROM gpu_job_events e
                       JOIN gpu_job_attempts t ON t.id = e.attempt_id
                      WHERE t.job_id IN (SELECT id FROM going))      AS events,
                    (SELECT COUNT(*) FROM observations o
                      WHERE o.gpu_job_id IN (SELECT id FROM going))  AS observations`,
            { replacements: { state }, type: QueryTypes.SELECT }
        );

        /* Named rather than counted, because there are two of them and a name is what
           makes somebody recognise the build they ran this morning. */
        const builds = await this.db.sequelize.query(
            `SELECT j.id, j.spec->>'dataset_id' AS dataset_id
               FROM gpu_jobs j
              WHERE j.state = :state
                AND j.kind = 'dataset_build'
                AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = j.id)
              ORDER BY j.id`,
            { replacements: { state }, type: QueryTypes.SELECT }
        );

        return {
            jobs: Number(totals.jobs),
            attempts: Number(totals.attempts),
            events: Number(totals.events),
            blocked: Number(totals.blocked),
            observations: Number(totals.observations),
            builds: builds.map((row) => ({
                id: Number(row.id),
                dataset_id: row.dataset_id === null ? null : Number(row.dataset_id),
            })),
        };
    }

    /**
     * Delete every job in one state, and say which ones could not go.
     *
     * **The blocked rows are excluded by the query rather than attempted and caught.**
     * `artifacts.job_id` is `ON DELETE RESTRICT`, so a job an artifact points at cannot
     * be deleted at all; a bulk delete that tried them anyway would either abort the
     * whole statement or need per-row error handling, and both turn "19 of these are
     * held by artifacts" into an error path. Excluded here, the RESTRICT can never fire
     * and the caller gets a fact instead of a failure.
     *
     * **The artifacts themselves are never touched.** Deleting them to make a job
     * deletable would be destroying the output to tidy the record of the work.
     *
     * What goes with the job, by the foreign keys as they stand:
     *
     * - `gpu_job_attempts` CASCADE, and `gpu_job_events` CASCADE through them -- this
     *   is where `failure_reason` and the per-attempt log live, and it is much the
     *   larger half: 3,570 attempts carried 12,088 events when this was written;
     * - `observations.gpu_job_id` and `training_runs.job_id` are SET NULL, so a job
     *   that produced observations would leave them in place and unlinked. That is
     *   provenance quietly going missing, which is why the caller's allow-list of
     *   states is deliberately short.
     *
     * @async
     * @param {string} state - The `gpu_jobs.state` to clear. Validated by the caller.
     * @returns {Promise<{deleted: number[], blocked: number[]}>} Ids removed, and ids
     * an artifact still references.
     * @throws {Error} Re-throws any database failure.
     */
    async deleteJobsInState(state) {
        const blockedRows = await this.db.sequelize.query(
            `SELECT DISTINCT j.id
               FROM gpu_jobs j
               JOIN artifacts a ON a.job_id = j.id
              WHERE j.state = :state
              ORDER BY j.id`,
            { replacements: { state }, type: QueryTypes.SELECT }
        );

        const deletedRows = await this.db.sequelize.query(
            `DELETE FROM gpu_jobs j
              WHERE j.state = :state
                AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = j.id)
              RETURNING j.id`,
            { replacements: { state }, type: QueryTypes.SELECT }
        );

        return {
            deleted: deletedRows.map((row) => Number(row.id)),
            blocked: blockedRows.map((row) => Number(row.id)),
        };
    }

    /**
     * What deleting one job would cost, before anything is deleted.
     *
     * Two of the three numbers are the reason this exists. An artifact makes the job
     * undeletable outright -- `artifacts.job_id` is RESTRICT. Observations do **not**:
     * `observations.gpu_job_id` is `ON DELETE SET NULL`, so the delete succeeds and the
     * link from every observation back to the run that produced it is quietly removed.
     * On this corpus that is 114,866 rows across the succeeded jobs and nothing at all
     * on the other states, which is why a per-row delete needs to ask and a bulk delete
     * of failed jobs did not.
     *
     * @async
     * @param {number} jobId - The job.
     * @returns {Promise<?{id: number, state: string, observations: number, artifacts: number, attempts: number}>}
     * Null when there is no such job.
     * @throws {Error} Re-throws any database failure.
     */
    async jobDeletionImpact(jobId) {
        const [row] = await this.db.sequelize.query(
            `SELECT j.id, j.state,
                    (SELECT count(*)::int FROM observations o WHERE o.gpu_job_id = j.id) AS observations,
                    (SELECT count(*)::int FROM artifacts a WHERE a.job_id = j.id) AS artifacts,
                    (SELECT count(*)::int FROM gpu_job_attempts t WHERE t.job_id = j.id) AS attempts
               FROM gpu_jobs j
              WHERE j.id = :jobId`,
            { replacements: { jobId }, type: QueryTypes.SELECT }
        );

        return row || null;
    }

    /**
     * Delete the jobs in a selection that are safe to delete, and say why the rest were
     * not.
     *
     * **There is deliberately no way to force this.** A job holding observations is
     * blocked here and can only be deleted one at a time, where the single-job route
     * puts its own count in front of the person pressing. An acknowledgement on a
     * selection would be one checkbox standing between somebody and 114,866 unlinked
     * observations, which is the guard diluted rather than applied.
     *
     * @async
     * @param {number[]} ids - The selection.
     * @returns {Promise<{deleted: number[], blocked: Array<{id: number, reason: string}>}>}
     * @throws {Error} Re-throws any database failure.
     */
    async deleteJobsByIds(ids) {
        const impact = await this.db.sequelize.query(
            `SELECT j.id,
                    (SELECT count(*)::int FROM observations o WHERE o.gpu_job_id = j.id) AS observations,
                    (SELECT count(*)::int FROM artifacts a WHERE a.job_id = j.id) AS artifacts
               FROM gpu_jobs j
              WHERE j.id IN (:ids)`,
            { replacements: { ids }, type: QueryTypes.SELECT }
        );

        const found = new Set(impact.map((row) => Number(row.id)));
        const blocked = [];
        const safe = [];

        for (const row of impact) {
            const id = Number(row.id);

            if (row.artifacts > 0) {
                blocked.push({ id, reason: `${row.artifacts} artifact(s) reference it` });
            } else if (row.observations > 0) {
                blocked.push({ id, reason: `produced ${row.observations} observations` });
            } else {
                safe.push(id);
            }
        }

        /* An id nobody can find is reported rather than silently dropped: a selection
           that quietly deletes fewer than it names is the thing this shape exists to
           avoid. */
        for (const id of ids) {
            if (!found.has(Number(id))) blocked.push({ id: Number(id), reason: 'no such job' });
        }

        const deleted = safe.length
            ? await this.db.sequelize.query(
                `DELETE FROM gpu_jobs j
                  WHERE j.id IN (:safe)
                    AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = j.id)
                  RETURNING j.id`,
                { replacements: { safe }, type: QueryTypes.SELECT }
            )
            : [];

        return { deleted: deleted.map((row) => Number(row.id)), blocked };
    }

    /**
     * Delete one job, unless an artifact still references it.
     *
     * The artifact check is in the statement as well as in the caller's decision, so
     * the RESTRICT cannot fire between the two -- the same reason the bulk delete
     * excludes rather than attempts.
     *
     * @async
     * @param {number} jobId - The job.
     * @returns {Promise<boolean>} True when the row went.
     * @throws {Error} Re-throws any database failure.
     */
    async deleteJobById(jobId) {
        const rows = await this.db.sequelize.query(
            `DELETE FROM gpu_jobs j
              WHERE j.id = :jobId
                AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id = j.id)
              RETURNING j.id`,
            { replacements: { jobId }, type: QueryTypes.SELECT }
        );

        return rows.length > 0;
    }

    // Leasing
    // -----------------------------------------------------------------

    /**
     * Take a row lock on the next claimable job, inside a caller's transaction.
     *
     * **This is the concurrency primitive of the whole design, and it is exposed
     * on its own so it can be tested with two overlapping transactions.** A test
     * that calls the whole claim twice in sequence proves nothing about
     * simultaneous pollers; a test that holds one transaction open while a second
     * one runs this can see the property directly.
     *
     * `FOR UPDATE SKIP LOCKED` is doing two things. `FOR UPDATE` means no other
     * transaction can change the row while this one decides what to do with it.
     * `SKIP LOCKED` means a second poller does not block behind the first and
     * does not see the row it holds -- it takes the next one, or none. Without
     * `SKIP LOCKED` two pollers would serialise and the second would still
     * (correctly) skip the row after re-evaluating the `WHERE`, but every poller
     * would wait behind every other, which for a long-poll is exactly wrong.
     *
     * Written as SQL rather than through Sequelize's `lock`/`skipLocked` options
     * because this one clause is the correctness argument, and it should be
     * readable as the clause it is.
     *
     * @async
     * @param {Object} transaction - Transaction to lock the row in.
     * @returns {Promise<Object|null>} The locked job row, or null when there is
     * nothing claimable.
     * @throws {Error} Re-throws any database failure.
     */
    async selectClaimableJobRow(transaction) {
        /* A kind the pool does not run is invisible to this query. `dataset_build` is
           the first: it is a `gpu_jobs` row for the queue, the attempts and the
           progress, and the API runs it rather than a worker. */
        const [job] = await this.db.sequelize.query(
            `SELECT *
               FROM gpu_jobs
              WHERE state = 'queued'
                AND kind IN (${LEASABLE_JOB_KINDS_SQL})
                AND ${ATTEMPTS_SPENT_SQL} < max_attempts
              ORDER BY priority DESC, created_at ASC, id ASC
              LIMIT 1
                FOR UPDATE SKIP LOCKED`,
            { type: QueryTypes.SELECT, transaction }
        );

        return job || null;
    }

    /**
     * Claim the next queued job for a worker, and open an attempt at it.
     *
     * One transaction: lock a queued job, mark it leased, and insert the attempt
     * that holds the lease. There is no separate claim call for a worker to
     * forget to make, and no window in which a job is "chosen" but not yet
     * leased.
     *
     * The new attempt's `lease_epoch` is the job's `attempts_made` after this
     * lease is counted, which makes the epoch the attempt's ordinal: the first
     * attempt is epoch 1, the second is epoch 2. A unique index on
     * `(job_id, lease_epoch)` means even a bug here cannot produce two live
     * attempts at one job.
     *
     * @async
     * @param {Object} params
     * @param {number} params.workerId - Worker taking the lease.
     * @param {number} [params.slotIndex] - Which of its slots will run this.
     * @param {Object} [params.capabilities] - What it says it has, snapshotted onto the attempt.
     * @returns {Promise<{lease: {job: Object, attempt: Object}|null, slotsFull: boolean}>}
     * The job and its new attempt, or a null lease. `slotsFull` distinguishes
     * "this machine is already as busy as it said it can be" from "there is no
     * work", so a poll does not sit waiting for work it could not take.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async claimNextJob({ workerId, slotIndex, capabilities }) {
        const transaction = await this.db.sequelize.transaction();

        try {
            // The worker's own row, locked. Two polls from the same machine
            // arriving at once would otherwise both see a free slot and both
            // take a job, overcommitting a machine past what it said it can run.
            // Locking per worker rather than globally, so this serialises one
            // machine's polls and not the pool's.
            const [worker] = await this.db.sequelize.query(
                'SELECT * FROM gpu_workers WHERE id = :workerId FOR UPDATE',
                { replacements: { workerId }, type: QueryTypes.SELECT, transaction }
            );

            if (!worker) {
                await transaction.commit();
                return { lease: null, slotsFull: false };
            }

            const [busy] = await this.db.sequelize.query(
                `SELECT COUNT(*)::int AS n
                   FROM gpu_job_attempts
                  WHERE worker_id = :workerId
                    AND state IN (${LIVE_ATTEMPT_STATES_SQL})`,
                { replacements: { workerId }, type: QueryTypes.SELECT, transaction }
            );

            if (busy.n >= Number(worker.slot_count)) {
                await transaction.commit();
                return { lease: null, slotsFull: true };
            }

            const job = await this.selectClaimableJobRow(transaction);

            if (!job) {
                await transaction.commit();
                return { lease: null, slotsFull: false };
            }

            const leaseEpoch = Number(job.attempts_made) + 1;

            const [updatedJob] = await this.db.sequelize.query(
                `UPDATE gpu_jobs
                    SET state = 'leased',
                        attempts_made = attempts_made + 1,
                        updated_at = NOW(),
                        finished_at = NULL
                  WHERE id = :jobId
                  RETURNING *`,
                { replacements: { jobId: job.id }, type: QueryTypes.SELECT, transaction }
            );

            const [attempt] = await this.db.sequelize.query(
                `INSERT INTO gpu_job_attempts
                        (job_id, worker_id, slot_index, lease_epoch, state,
                         leased_at, lease_expires_at, capabilities_snapshot)
                 VALUES (:jobId, :workerId, :slotIndex, :leaseEpoch, 'assigned',
                         NOW(), NOW() + (:leaseSeconds * INTERVAL '1 second'), :capabilities)
                 RETURNING *`,
                {
                    replacements: {
                        jobId: job.id,
                        workerId,
                        slotIndex: slotIndex === undefined ? 0 : slotIndex,
                        leaseEpoch,
                        leaseSeconds: LEASE_SECONDS,
                        capabilities: capabilities ? JSON.stringify(capabilities) : null,
                    },
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );

            // The worker is demonstrably alive: it just asked for work.
            await this.db.sequelize.query(
                `UPDATE gpu_workers
                    SET up_since = ${UP_SINCE_ON_CHECK_IN},
                        last_seen_at = NOW(),
                        state = CASE WHEN state = 'offline' THEN 'online' ELSE state END
                  WHERE id = :workerId`,
                { replacements: { workerId }, transaction }
            );

            await transaction.commit();

            return { lease: { job: updatedJob, attempt }, slotsFull: false };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Take back every lease that has run out, and put its job back in the queue.
     *
     * Judged entirely on the coordinator's clock: `lease_expires_at` was written
     * by the coordinator and is compared against `NOW()` in the database. A
     * worker's own idea of the time never enters into it, which is what makes
     * this reliable across machines on other networks with other clocks.
     *
     * `SKIP LOCKED` again, so two API processes sweeping at once share the work
     * instead of blocking each other.
     *
     * A job goes back to `queued` while it has attempts left, and to `expired`
     * when it does not. `expired` is deliberately not `failed`: nothing went
     * wrong with the work, MARP simply stopped hearing from every machine that
     * tried it.
     *
     * @async
     * @returns {Promise<Array<Object>>} One entry per lease taken back:
     * `{attempt_id, job_id, job_state}`.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async expireStaleLeases() {
        const transaction = await this.db.sequelize.transaction();

        try {
            const stale = await this.db.sequelize.query(
                `SELECT id, job_id, lease_expires_at
                   FROM gpu_job_attempts
                  WHERE state IN (${LIVE_ATTEMPT_STATES_SQL})
                    AND lease_expires_at < NOW()
                  ORDER BY id ASC
                    FOR UPDATE SKIP LOCKED`,
                { type: QueryTypes.SELECT, transaction }
            );

            const taken = [];

            for (const attempt of stale) {
                await this.db.sequelize.query(
                    `UPDATE gpu_job_attempts
                        SET state = 'abandoned',
                            /* **What actually happened, when MARP knows.** A worker can send
                               a heartbeat every five seconds and still lose its lease, if MARP
                               cannot save them -- job 21953 did, on an integer overflow -- and
                               "no heartbeat" then sends whoever reads it looking at the wrong
                               machine. A refused heartbeat leaves a note; the latest is the reason. */
                            failure_reason = COALESCE(
                                failure_reason,
                                (SELECT 'Lease expired: the worker kept sending heartbeats but MARP could not save them ('
                                        || (e.payload->>'error') || ').'
                                   FROM gpu_job_events e
                                  WHERE e.attempt_id = :attemptId AND e.kind = 'note'
                                    AND e.payload->>'note' = 'heartbeat refused'
                                  ORDER BY e.at DESC, e.seq ASC LIMIT 1),
                                'Lease expired: no heartbeat before lease_expires_at.'
                            ),
                            finished_at = NOW()
                      WHERE id = :attemptId`,
                    { replacements: { attemptId: attempt.id }, transaction }
                );

                await this.appendCoordinatorNote(
                    attempt.id,
                    { note: 'lease expired', lease_expires_at: attempt.lease_expires_at },
                    transaction
                );

                const [job] = await this.db.sequelize.query(
                    'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                    { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
                );

                // A job that finished some other way while this attempt was
                // dying keeps whatever it finished as. Only a job still believing
                // it is leased comes back.
                let jobState = job.state;

                if (job.state === 'leased') {
                    jobState = attemptsSpent(job) < Number(job.max_attempts) ? 'queued' : 'expired';

                    await this.db.sequelize.query(
                        `UPDATE gpu_jobs SET state = :jobState, updated_at = NOW(), ${FINISHED_AT_SQL} WHERE id = :jobId`,
                        { replacements: { jobState, jobId: job.id }, transaction }
                    );
                }

                taken.push({ attempt_id: attempt.id, job_id: job.id, job_state: jobState });
            }

            await transaction.commit();

            return taken;
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    // Attempts: heartbeat, events, result
    // -----------------------------------------------------------------

    /**
     * Record a heartbeat and answer with what the worker should do next.
     *
     * The only channel by which MARP tells a worker anything, which is why
     * cancel, pause and abandon are all delivered here as an `action` rather than
     * by a route MARP could call on a worker.
     *
     * Everything is decided against rows locked in this transaction, and every
     * deadline against the database's clock. A refused lease writes nothing at
     * all -- a resurrected worker must not be able to move the progress of a job
     * that was reassigned to somebody else.
     *
     * @async
     * @param {Object} params
     * @param {number} params.attemptId - Attempt the worker believes it holds.
     * @param {number} params.workerId - Worker it believes it is.
     * @param {number} params.leaseEpoch - Lease epoch it believes it holds.
     * @param {string} [params.state] - Where it says it is: preparing, running, uploading.
     * @param {Object} [params.progress] - Latest counters, phase and elapsed seconds.
     * @returns {Promise<Object>} `{action, reason, lease_expires_at, heartbeat_seconds, attempt}`.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async recordHeartbeat({ attemptId, workerId, leaseEpoch, state, progress, telemetry }) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [attempt] = await this.db.sequelize.query(
                'SELECT * FROM gpu_job_attempts WHERE id = :attemptId FOR UPDATE',
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            const refusal = leaseRefusalReason(attempt, workerId, leaseEpoch);

            if (refusal) {
                await transaction.commit();
                return { action: 'abandon', reason: refusal, lease_expires_at: null };
            }

            const [job] = await this.db.sequelize.query(
                'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
            );

            const [worker] = await this.db.sequelize.query(
                'SELECT * FROM gpu_workers WHERE id = :workerId',
                { replacements: { workerId }, type: QueryTypes.SELECT, transaction }
            );

            await this.db.sequelize.query(
                `UPDATE gpu_workers SET up_since = ${UP_SINCE_ON_CHECK_IN}, last_seen_at = NOW() WHERE id = :workerId`,
                { replacements: { workerId }, transaction }
            );

            // The GPU reading, when the worker sent one. **Upserted onto the
            // minute**, so a heartbeat every ten seconds leaves one row rather
            // than six: `date_trunc` plus the unique index on (worker_id, at)
            // makes the rate limit the schema's rather than a caller's to
            // remember, and the last reading in a minute is the one that stays.
            //
            // Written here rather than left to the poll's snapshot because the
            // poll happens before the machine starts work -- that is the whole
            // reason this table exists.
            const heartbeatGpus = telemetry && Array.isArray(telemetry.devices)
                ? telemetry.devices : [];
            /* Worker 0.1.10 sends `cpu`, `memory` and `disk` beside the devices, so a
               machine with no GPU is worth a row of its own -- its fix, and this is the
               matching half here. */
            const heartbeatSystem = systemReading(telemetry);

            if (heartbeatGpus.length || heartbeatSystem) {
                await this.db.sequelize.query(
                    `INSERT INTO gpu_worker_samples (worker_id, attempt_id, at, devices, system, job_kind)
                     VALUES (:workerId, :attemptId, date_trunc('minute', NOW()), :devices, :system, :jobKind)
                     ON CONFLICT (worker_id, at)
                     DO UPDATE SET devices = EXCLUDED.devices,
                                   system = COALESCE(EXCLUDED.system, gpu_worker_samples.system),
                                   attempt_id = EXCLUDED.attempt_id,
                                   job_kind = EXCLUDED.job_kind`,
                    {
                        replacements: {
                            workerId,
                            attemptId: attempt.id,
                            devices: JSON.stringify(heartbeatGpus),
                            system: heartbeatSystem ? JSON.stringify(heartbeatSystem) : null,
                            /* Written onto the sample rather than joined at read
                               time: the attempt is nulled when a job is cleared,
                               and a reading is a fact about the machine that
                               outlives it. What was running then is the thing
                               worth keeping. */
                            jobKind: job ? job.kind : null,
                        },
                        transaction,
                    }
                );
            }

            /* Progress, kept over time so a rate can be worked out. The attempt
               row holds only the latest value -- every heartbeat overwrites it --
               so without this there is no second reading to subtract from.
               Written whenever the heartbeat carried progress at all, with or
               without telemetry: an older worker sends no GPU reading and its
               throughput is still worth drawing. */
            if (progress && progress.done !== undefined && progress.done !== null) {
                await this.db.sequelize.query(
                    `INSERT INTO gpu_attempt_progress
                            (attempt_id, at, progress_done, progress_total, progress_unit, job_kind)
                     VALUES (:attemptId, date_trunc('minute', NOW()), :done, :total, :unit, :jobKind)
                     ON CONFLICT (attempt_id, at)
                     DO UPDATE SET progress_done = EXCLUDED.progress_done,
                                   progress_total = EXCLUDED.progress_total,
                                   progress_unit = EXCLUDED.progress_unit,
                                   job_kind = EXCLUDED.job_kind`,
                    {
                        replacements: {
                            attemptId: attempt.id,
                            done: progress.done,
                            total: progress.total ?? null,
                            unit: progress.unit ?? null,
                            jobKind: job ? job.kind : null,
                        },
                        transaction,
                    }
                );
            }

            // No time limit on an attempt (#390): a run that keeps heartbeating
            // keeps its lease, however many days it needs.

            // Progress and the reported state are written whatever the answer
            // turns out to be: they are evidence about a lease that is still
            // valid, and a cancelling worker's last progress is worth keeping.
            const nextState = state && LIVE_ATTEMPT_STATES.includes(state) ? state : attempt.state;

            const [updatedAttempt] = await this.db.sequelize.query(
                `UPDATE gpu_job_attempts
                    SET state = :nextState,
                        last_heartbeat_at = NOW(),
                        lease_expires_at = NOW() + (:leaseSeconds * INTERVAL '1 second'),
                        progress_done = COALESCE(:progressDone, progress_done),
                        progress_total = COALESCE(:progressTotal, progress_total),
                        progress_unit = COALESCE(:progressUnit, progress_unit),
                        progress_phase = COALESCE(:progressPhase, progress_phase),
                        progress_elapsed_s = COALESCE(:progressElapsedSeconds, progress_elapsed_s)
                  WHERE id = :attemptId
                  RETURNING *`,
                {
                    replacements: {
                        attemptId,
                        nextState,
                        leaseSeconds: LEASE_SECONDS,
                        progressDone: progress && progress.done !== undefined ? progress.done : null,
                        progressTotal: progress && progress.total !== undefined ? progress.total : null,
                        progressUnit: progress && progress.unit !== undefined ? progress.unit : null,
                        progressPhase: progress && progress.phase !== undefined ? progress.phase : null,
                        progressElapsedSeconds: progress && progress.elapsed_s !== undefined
                            ? progress.elapsed_s
                            : null,
                    },
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );

            await transaction.commit();

            // Cancel first: a cancelled job is cancelled whatever the machine's
            // own state is. The lease is still extended, so the worker has time
            // to wind down and report a terminal result rather than being
            // declared expired while it does.
            if (job.state === 'cancelled') {
                return {
                    action: 'cancel',
                    reason: 'the job was cancelled',
                    lease_expires_at: updatedAttempt.lease_expires_at,
                    attempt: updatedAttempt,
                };
            }

            // **Pause now and Retire hand the job back** (#319): `yield`, so it keeps its
            // resume point and uses no attempt, and another machine carries on. A
            // draining machine is answered `continue`: drain means finish this one.
            if (worker && (worker.state === 'paused' || worker.state === 'retired')) {
                return {
                    action: 'yield',
                    reason: `this worker is ${worker.state}`,
                    lease_expires_at: updatedAttempt.lease_expires_at,
                    attempt: updatedAttempt,
                };
            }

            // The job moved on without this attempt -- it was expired and
            // reassigned, or another attempt published a result.
            if (job.state !== 'leased') {
                return {
                    action: 'abandon',
                    reason: `the job is ${job.state}`,
                    lease_expires_at: null,
                    attempt: updatedAttempt,
                };
            }

            return {
                action: 'continue',
                reason: null,
                lease_expires_at: updatedAttempt.lease_expires_at,
                attempt: updatedAttempt,
            };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Record the inference settings an attempt ran with (#232).
     *
     * **The first report is the record, except for what the engine resolved.** An
     * inference attempt settles its settings once, before its first frame, so a
     * second report is kept as an event and written nowhere else -- the same rule as
     * `published_attempt_id`, which is set once and never overwritten.
     *
     * **Training does not fit that, and the exception is narrow.** The first report
     * goes out *before the model is loaded*, which is what lets an attempt that dies
     * during setup still say what it was trying to run. Ultralytics resolves
     * `optimizer: auto` into an optimizer, a learning rate and a momentum after that,
     * inside `build_optimizer`, and never writes them back -- so a second report from
     * `on_train_start` carries them, read off the live optimizer. Entries marked
     * `source: 'resolved'` replace the stored value for their name; everything else,
     * including the ignored list, keeps first-wins.
     *
     * **Requested is not lost.** `gpu_jobs.spec` still holds what was asked for, so a
     * run that asked for `auto` and got `AdamW` has both, and the disagreement is the
     * interesting part rather than a conflict to resolve.
     *
     * **A setting the catalogue does not know is registered, not refused.** A
     * newer worker reporting a setting this database has not seen would otherwise
     * lose exactly the record this exists to make. It arrives with the type the
     * worker declared and no description.
     *
     * @async
     * @param {number} attemptId - Attempt the settings belong to.
     * @param {{engine: string, settings: Array<Object>, ignored: Array<Object>}} report - Parsed by the service.
     * @param {Object} transaction - The events transaction, so the report and its event land together.
     * @returns {Promise<void>} Resolves once the rows are written, or skipped as a repeat.
     * @throws {ApiError} 400 when a value's type disagrees with its catalogue entry.
     */
    async recordAttemptSettings(attemptId, report, transaction) {
        const [already] = await this.db.sequelize.query(
            `SELECT 1 AS present FROM gpu_attempt_settings WHERE attempt_id = :attemptId
             UNION ALL
             SELECT 1 FROM gpu_attempt_ignored_params WHERE attempt_id = :attemptId
             LIMIT 1`,
            { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
        );

        const resolved = report.settings.filter((setting) => setting.source === 'resolved');

        /* A repeat report with nothing resolved in it changes nothing, which is what
           this has always done and what the log line has always said. */
        if (already && !resolved.length) {
            logger.info(`attempt ${attemptId} reported its settings again; the first report stands`);
            return;
        }

        /* **Only the resolved entries, once something is stored.** A second report
           carrying job-sourced values as well must not reopen them -- first-wins is
           the rule for everything that is not the engine telling us what it chose. */
        const settings = already ? resolved : report.settings;

        for (const setting of settings) {
            const entry = await this.catalogueEntry(report.engine, setting, transaction);

            // The catalogue's type decides the column. A worker reporting a
            // different one means the two disagree about what the setting is,
            // and storing it anyway would put a value in the wrong column.
            if (entry.value_type !== setting.type) {
                throw new ApiError(
                    400,
                    ERROR_CODES.VALIDATION_ERROR,
                    `setting ${report.engine}.${setting.name} is recorded as ${entry.value_type} `
                    + `in the catalogue but was reported as ${setting.type}.`
                );
            }

            const column = SETTING_VALUE_COLUMN[entry.value_type];

            /* **`resolved` replaces; everything else defers.** The two conflict
               clauses are the whole merge rule, and they are here rather than in a
               branch above so that a report mixing both kinds behaves per entry. */
            const onConflict = setting.source === 'resolved'
                ? `DO UPDATE SET ${column} = EXCLUDED.${column}, source = EXCLUDED.source, recorded_at = NOW()`
                : 'DO NOTHING';

            await this.db.sequelize.query(
                `INSERT INTO gpu_attempt_settings (attempt_id, setting_id, ${column}, source)
                 VALUES (:attemptId, :settingId, :value, :source)
                 ON CONFLICT (attempt_id, setting_id) ${onConflict}`,
                {
                    replacements: {
                        attemptId,
                        settingId: entry.id,
                        value: setting.value,
                        source: setting.source,
                    },
                    transaction,
                }
            );
        }

        /* The first report owns the ignored list, and the second is documented to
           send an empty one. Skipped rather than looped over nothing, so a worker
           that did send some cannot quietly add to a settled record. */
        for (const item of already ? [] : report.ignored) {
            await this.db.sequelize.query(
                `INSERT INTO gpu_attempt_ignored_params (attempt_id, key, requested_value)
                 VALUES (:attemptId, :key, :requestedValue)
                 ON CONFLICT (attempt_id, key) DO NOTHING`,
                {
                    replacements: { attemptId, key: item.key, requestedValue: item.requestedValue },
                    transaction,
                }
            );
        }

        if (resolved.some((setting) => setting.name === 'lr0' || setting.name === 'optimizer')) {
            await this.fillResolvedTrainingRun(attemptId, transaction);
        }
    }

    /**
     * Copy an attempt's resolved learning rate and optimizer into its job's training run (#384).
     *
     * **The run usually opens first.** `openTrainingRun` reads these at the first metric
     * event (#295), and a real worker's metric batch is committed before the batch
     * carrying its resolved settings -- so every run had both columns null while every
     * attempt had both recorded. `appendEvents` locks the attempt, so whichever batch
     * lands second sees the other's rows, and writing from this side closes the gap.
     *
     * **Read back from `gpu_attempt_settings`, `resolved` only**, the same rule the run
     * opens with: the stored row is what the merge decided, and a requested value for
     * these two exists and is wrong.
     *
     * **Fills an empty column and never overwrites one.** A run belongs to the job, so a
     * retry or a resume reports into a run an earlier attempt already filled; each
     * attempt's own values stay in `gpu_attempt_settings`.
     *
     * @async
     * @param {number} attemptId - The attempt whose settings were just recorded.
     * @param {Object} transaction - The events transaction.
     * @returns {Promise<void>} Resolves once the run is filled, or when there is no run yet.
     */
    async fillResolvedTrainingRun(attemptId, transaction) {
        await this.db.sequelize.query(
            `UPDATE training_runs r
                SET learning_rate = COALESCE(r.learning_rate, (
                        SELECT a.value_real
                          FROM gpu_attempt_settings a
                          JOIN inference_settings s ON s.id = a.setting_id
                         WHERE a.attempt_id = :attemptId AND a.source = 'resolved' AND s.name = 'lr0')),
                    optimizer = COALESCE(r.optimizer, (
                        SELECT a.value_text
                          FROM gpu_attempt_settings a
                          JOIN inference_settings s ON s.id = a.setting_id
                         WHERE a.attempt_id = :attemptId AND a.source = 'resolved' AND s.name = 'optimizer')),
                    updated_at = NOW()
               FROM gpu_job_attempts t
              WHERE t.id = :attemptId
                AND r.job_id = t.job_id
                AND (r.learning_rate IS NULL OR r.optimizer IS NULL)`,
            { replacements: { attemptId }, transaction }
        );
    }

    /**
     * Find a setting in the catalogue, registering it if it is not there.
     *
     * Insert-or-read rather than read-then-insert, so two attempts reporting the
     * same new setting at once both end up pointing at one row.
     *
     * @async
     * @param {string} engine - Engine the setting belongs to.
     * @param {{name: string, type: string}} setting - The reported setting.
     * @param {Object} transaction - Transaction to work inside.
     * @returns {Promise<{id: number, value_type: string}>} The catalogue row.
     */
    async catalogueEntry(engine, setting, transaction) {
        const [registered] = await this.db.sequelize.query(
            `INSERT INTO inference_settings (engine, name, value_type)
             VALUES (:engine, :name, :valueType)
             ON CONFLICT (engine, name) DO NOTHING
             RETURNING id, value_type`,
            {
                replacements: { engine, name: setting.name, valueType: setting.type },
                type: QueryTypes.SELECT,
                transaction,
            }
        );

        if (registered) {
            logger.info(`registered inference setting ${engine}.${setting.name} (${setting.type}) from a worker report`);
            return registered;
        }

        const [existing] = await this.db.sequelize.query(
            'SELECT id, value_type FROM inference_settings WHERE engine = :engine AND name = :name',
            { replacements: { engine, name: setting.name }, type: QueryTypes.SELECT, transaction }
        );

        return existing;
    }



    /**
     * Marks a training run finished, if this job opened one.
     *
     * `total_epochs` is set from what was actually recorded rather than from what
     * the job asked for. A run that was stopped, or that stopped early on
     * `patience`, did fewer -- and the column is read as "how long was this
     * trained for", which the request cannot answer.
     *
     * Does nothing for a job that is not training, or that never reported an
     * epoch: a run with nothing in it is not something to open and immediately
     * close.
     *
     * @async
     * @param {Object} job - The job row, with `id` and `kind`.
     * @param {Object} transaction - The open transaction.
     * @returns {Promise<void>} Resolves when the run is closed, or skipped.
     */
    async closeTrainingRun(job, transaction) {
        if (!job || job.kind !== 'training') return;

        await this.db.sequelize.query(
            `UPDATE training_runs
                SET end_time = NOW(),
                    total_epochs = (SELECT COUNT(*) FROM epochs WHERE training_run_id = training_runs.id),
                    updated_at = NOW()
              WHERE job_id = :jobId
                AND end_time IS NULL`,
            { replacements: { jobId: job.id }, transaction }
        );
    }

    /**
     * The training run a training attempt reports into, opened if it is not yet.
     *
     * **Opened by the first reading, not the first finished epoch** (#295). The run
     * used to be opened by `recordTrainingEpoch` alone, and the Training tab finds a
     * run's per-batch readings through the run -- so for the whole of epoch 1, an hour
     * and forty minutes on dataset 391, the live charts had nothing to draw although
     * the readings were arriving. Both projections now call this, so whichever reading
     * comes first opens the one run the job gets.
     *
     * @async
     * @param {number} attemptId - The attempt that reported.
     * @param {Object} transaction - The events transaction.
     * @returns {Promise<?number>} The run id, or null for a job that is not a training
     * job or names no model.
     */
    async openTrainingRun(attemptId, transaction) {
        const [job] = await this.db.sequelize.query(
            `SELECT j.id, j.kind, j.spec
               FROM gpu_job_attempts a
               JOIN gpu_jobs j ON j.id = a.job_id
              WHERE a.id = :attemptId`,
            { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
        );

        if (!job || job.kind !== 'training') return null;

        const spec = job.spec || {};
        const params = spec.params || {};

        /* `training_runs.model_id` is NOT NULL, so without one there is no run to
           open. Submission refuses a training job that has no registered model,
           which makes this unreachable for anything queued since -- but a job
           queued before that check, or by something else, must not have its
           event batch fail over the record. The events are still written; only
           the projection is skipped. */
        const modelId = spec.model && spec.model.ml_model_id;
        if (!modelId) return null;

        // One run per job. `FOR UPDATE` because two heartbeats carrying metrics
        // can arrive close together and both would otherwise open a run.
        const [existing] = await this.db.sequelize.query(
            'SELECT id FROM training_runs WHERE job_id = :jobId ORDER BY id LIMIT 1 FOR UPDATE',
            { replacements: { jobId: job.id }, type: QueryTypes.SELECT, transaction }
        );

        let trainingRunId = existing && existing.id;

        if (!trainingRunId) {
            /* **What the run actually used, not what the job asked for.** These two
               columns were filled from `spec.params`, which is the request -- and
               Ultralytics discards it: `optimizer: auto` picks its own optimizer, its
               own learning rate and its own momentum, and says so in its log while
               leaving `trainer.args` reading the values it ignored. A run that asked
               for `lr0: 0.01` and got 0.002 had 0.01 recorded against it.

               So the engine reports what it resolved, and that is what a training run
               -- a record of what happened -- carries. The request is not lost: it is
               in `gpu_jobs.spec`, where it always was, and the two disagreeing is the
               fact worth having.

               **Null when nothing resolved them**, which is a run that failed before
               `on_train_start`, or an older worker. Falling back to the request would
               put a number in the column that the run may well not have used, and a
               column that is sometimes the request and sometimes the truth cannot be
               read at all. The attempt is scoped rather than the job, because a retry
               resolves its own. */
            /* **Two rules in one statement, because the two halves answer different
               questions.**

               `lr0` and `optimizer` are scoped to `resolved` because a *requested*
               value for them exists and is wrong: the paragraph above is about
               exactly that. Anything else in the column would be the ask rather than
               the outcome.

               `compute_device` and `train_script_commit` have no requested form.
               Nobody submits a graphics card. A job may name a device, but what it
               gets is whatever the worker resolves that to against the hardware it
               has, so the only value that ever reaches this table is already the
               fact -- and the merge rule in `recordAttemptSettings` means the stored
               row IS the answer: `resolved` replaced, everything else first-wins.
               Filtering by source here would re-decide a precedence that has already
               been applied, and would drop these two, whose source is `worker`. */
            const settled = await this.db.sequelize.query(
                `SELECT s.name, a.value_real, a.value_text
                   FROM gpu_attempt_settings a
                   JOIN inference_settings s ON s.id = a.setting_id
                  WHERE a.attempt_id = :attemptId
                    AND (
                         (a.source = 'resolved' AND s.name IN ('lr0', 'optimizer'))
                      OR s.name IN ('compute_device', 'train_script_commit')
                    )`,
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            const byName = new Map(settled.map((row) => [row.name, row]));
            const resolvedLr = byName.get('lr0');
            const resolvedOptimizer = byName.get('optimizer');

            /* **The card, not the slot.** The column asks for hardware -- its comment
               says 'e.g. "RTX 6000 Ada"' -- and the worker sent `cuda:0` until
               2026-10-27, which answers a different question: two runs on two
               different cards both reported `cuda:0`, so the column could not have
               told them apart even once something read it. The slot is still
               reported, as `compute_device_index`, and is deliberately left in
               `gpu_attempt_settings` -- it is diagnostic for a multi-GPU machine
               with one bad card, and it is not comparable between machines, which is
               what a column on `training_runs` is for. */
            const card = byName.get('compute_device');
            const scriptCommit = byName.get('train_script_commit');

            const [opened] = await this.db.sequelize.query(
                `INSERT INTO training_runs (job_id, model_id, dataset_id, start_time,
                                            total_epochs, batch_size, learning_rate, optimizer,
                                            compute_device, train_script_commit,
                                            notes, created_at, updated_at)
                 VALUES (:jobId, :modelId, :datasetId, NOW(),
                         :totalEpochs, :batchSize, :learningRate, :optimizer,
                         :computeDevice, :trainScriptCommit,
                         :notes, NOW(), NOW())
                 RETURNING id`,
                {
                    replacements: {
                        jobId: job.id,
                        /* The model the run STARTED from. The model it produces does
                           not exist yet and will be registered from the published
                           weights, so putting it here would be a guess at a row id
                           that may never be created. */
                        modelId,
                        datasetId: (spec.dataset && spec.dataset.dataset_id) || null,
                        totalEpochs: Number.isFinite(Number(params.epochs)) ? Number(params.epochs) : null,
                        batchSize: Number.isFinite(Number(params.batch)) ? Number(params.batch) : null,
                        learningRate: resolvedLr && Number.isFinite(Number(resolvedLr.value_real))
                            ? Number(resolvedLr.value_real) : null,
                        optimizer: resolvedOptimizer && resolvedOptimizer.value_text
                            ? String(resolvedOptimizer.value_text) : null,
                        /* Null when no worker reported one -- an older worker, or a run
                           that died before its settings report. Never a guess at the
                           machine from the job spec. */
                        computeDevice: card && card.value_text ? String(card.value_text) : null,
                        trainScriptCommit: scriptCommit && scriptCommit.value_text
                            ? String(scriptCommit.value_text) : null,
                        notes: `Opened by GPU job ${job.id}.`,
                    },
                    type: QueryTypes.SELECT,
                    transaction,
                }
            );
            trainingRunId = opened.id;
        }

        return trainingRunId;
    }

    /**
 * Keep one per-batch sample of a training attempt.
 *
 * **The other half of {@link recordTrainingEpoch}, and the two are exclusive.** Both
 * read the same `metric` events; `db/epoch-metrics.js` decides which is which from the
 * phase, so a finished epoch writes a row in `epochs` and a sample writes one here, and
 * neither can write the other's. That routing is the whole reason the phase vocabulary
 * exists -- the two series overlap numerically, since a sample's step is a global batch
 * counter and an epoch's is the epoch number.
 *
 * **Every sample is kept, not just the latest.** A progress snapshot answers "where is
 * this now" and is overwritten; this answers "what has it been doing", which is a
 * series and cannot be. The volume is a chart rather than a flood: about 64 points per
 * epoch at the worker's 2.5-second rate.
 *
 * **The measurements are stored as they arrived.** A detector reports three losses by
 * name and a classifier one; nothing here maps, renames or drops them, so a worker that
 * starts sending a new number records it the day it does rather than the day MARP
 * learns about it. The four fields lifted out into columns -- epoch, batch,
 * batches_total and the step -- are the ones a query orders and pages on.
 *
 * @async
 * @param {number} attemptId - The attempt that reported it.
 * @param {Object} event - The `metric` event, already accepted onto the stream.
 * @param {Object} transaction - The events transaction, so the sample and its event
 * land together or not at all.
 * @returns {Promise<void>} Resolves once the row is written, or skipped.
 */
    async recordTrainingSample(attemptId, event, transaction) {
        const payload = event.payload || {};
        const metrics = payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : null;
        const step = Number(payload.step);
        const seq = Number(event.seq);

        /* The seq is the row key now, so a sample without one cannot be stored. Nothing
           produces that -- the events route requires a seq and this runs only for an
           event already accepted onto the stream -- which is exactly why it is checked
           here rather than left to a NOT NULL violation inside a shared transaction. */
        if (!metrics || !Number.isInteger(step) || !Number.isInteger(seq)) return;

        const phase = readPhase(payload.phase);

        /* An epoch, or a phase MARP does not know. `recordTrainingEpoch` has already
           said so for the unknown one; saying it twice would double every log line. */
        if (phase.epoch || !phase.known) return;

        /* So the run, and with it the Training tab's live charts, exists from the first
           batch rather than from the end of the first epoch (#295). */
        await this.openTrainingRun(attemptId, transaction);

        /* **Lifted out, not removed.** These four stay in `metrics` as well as becoming
           columns: the column is what a query uses, and the untouched bag is what lets
           a reader see exactly what the worker sent. */
        const whole = (value) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : null);

        /* The worker's own clock, kept as it sent it. Ordering and duration only --
           valid within a run, never compared against MARP's clock or another machine's.
           A sample with no usable timestamp keeps its step, which is what the series is
           ordered by anyway. */
        const at = event.at && !Number.isNaN(Date.parse(event.at)) ? event.at : null;

        /* **Keyed by the event, not by what the sample says.** The first key here was
           (attempt_id, step, phase), which assumed one sample per step per phase -- and
           the worker sends validating/validated/saving markers through the same phase, at
           the same step as the next epoch's batch 0. Job 21801 sent 14 events and MARP
           kept 4, and the ones it kept were markers rather than measurements.

           `seq` is the identity of the event this is a projection of, and gpu_job_events
           is already unique on (attempt_id, seq) -- so a resend still dedupes and two
           different events at one step both survive. */
        await this.db.sequelize.query(
            `INSERT INTO training_batch_samples
                 (attempt_id, seq, step, phase, epoch, batch, batches_total, at, metrics, created_at)
             VALUES (:attemptId, :seq, :step, :phase, :epoch, :batch, :batchesTotal, :at, :metrics, NOW())
             ON CONFLICT (attempt_id, seq) DO NOTHING`,
            {
                replacements: {
                    attemptId,
                    seq,
                    step,
                    phase: String(payload.phase),
                    epoch: whole(metrics.epoch),
                    batch: whole(metrics.batch),
                    batchesTotal: whole(metrics.batches_total),
                    at,
                    metrics: JSON.stringify(metrics),
                },
                transaction,
            }
        );
    }
/**
     * Writes one epoch of a training run, opening the run if this is its first.
     *
     * **Why this exists at all.** The ML schema -- `training_runs`, `epochs`,
     * `metrics_summary` -- was written for the legacy desktop script and nothing
     * in the job path has ever filled it in. An event stream is enough to watch a
     * job, and not enough to answer "what did this model learn, and when", which
     * is what the dashboard and anybody comparing two models is actually asking.
     *
     * Silently does nothing for an inference job. Every job sends metrics; only a
     * training job has epochs, and deciding that here rather than at the call
     * site keeps one rule in one place.
     *
     * @async
     * @param {number} attemptId - The attempt the event arrived on.
     * @param {Object} event - The accepted metric event.
     * @param {Object} transaction - The open transaction to write inside.
     * @returns {Promise<void>} Resolves when the epoch is written, or skipped.
     */
    async recordTrainingEpoch(attemptId, event, transaction) {
        const payload = event.payload || {};
        const metrics = payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : null;

        // An epoch needs a number to be an epoch.
        const epochNumber = Number(payload.step);
        if (!metrics || !Number.isInteger(epochNumber)) return;

        /* **And a number is no longer enough to tell an epoch from a sample.** This
           used to read "a metric event without a step is a progress sample", which was
           true while epochs were the only thing reported with one. The worker now
           sends per-batch samples through the same call with a global batch counter
           as the step, so the two series overlap numerically -- and because the insert
           below is first-write-wins on `epoch_number`, a sample arriving as step 1
           would take epoch 1 and the real one would never be written.

           So the routing is on the word. `db/epoch-metrics.js` owns the vocabulary,
           the same way it owns the metric names, so the ingest and anything
           backfilling from the events cannot disagree about what a phase meant. */
        const phase = readPhase(payload.phase);

        if (!phase.known) {
            /* **Said out loud rather than dropped.** A phase MARP has not been taught
               is a worker and a coordinator disagreeing about the contract; the event
               keeps the reading either way, so this is recoverable -- but only if
               somebody knows to go and look. */
            logger.info(
                `attempt ${attemptId} reported metrics under an unrecognised phase `
                + `"${payload.phase}"; kept on the event stream and written to no table`
            );
        }

        if (!phase.epoch) return;

        const trainingRunId = await this.openTrainingRun(attemptId, transaction);

        if (!trainingRunId) return;

        /* Ultralytics names its metrics by task and version, which is why the event
           payload is free-form, and anything not named in `db/epoch-metrics.js` stays
           in the event -- the record that does not lose what it was not expecting.

           **This mapped five names and the table has seven columns.** `map50` and
           `map5095` were never written at all, and the three losses were looked up as
           `train/box_loss` and friends while the worker sends `val/`. So five of seven
           metric columns were null on every row MARP had written, with the values
           sitting in the events the whole time. `scripts/backfill-epoch-metrics.js`
           recovers them; the mapping is shared with it so the two cannot disagree. */
        const columns = epochMetrics(metrics);

        await this.db.sequelize.query(
            `INSERT INTO epochs (training_run_id, epoch_number, precision, recall,
                                 map50, map5095, box_loss, cls_loss, dfl_loss,
                                 train_box_loss, train_cls_loss, train_dfl_loss,
                                 loss, train_loss, accuracy_top1, accuracy_top5,
                                 test_precision, test_recall, test_map50, test_map5095,
                                 duration_seconds, start_offset_s, end_offset_s,
                                 timestamp, created_at, updated_at)
             SELECT :runId, :epochNumber, :precision, :recall,
                    :map50, :map5095, :box_loss, :cls_loss, :dfl_loss,
                    :train_box_loss, :train_cls_loss, :train_dfl_loss,
                    :loss, :train_loss, :accuracy_top1, :accuracy_top5,
                    :test_precision, :test_recall, :test_map50, :test_map5095,
                    :duration_seconds, :start_offset_s, :end_offset_s,
                    NOW(), NOW(), NOW()
              WHERE NOT EXISTS (
                  SELECT 1 FROM epochs WHERE training_run_id = :runId AND epoch_number = :epochNumber
              )`,
            {
                replacements: {
                    runId: trainingRunId,
                    epochNumber,
                    ...columns,
                },
                transaction,
            }
        );

        await this.recordEpochClassMetrics(trainingRunId, epochNumber, metrics, transaction);
    }

    /**
     * Writes each species' score for one epoch, when the worker sent them.
     *
     * Read with the same parser as the end-of-run report, because the worker sends
     * the same blocks: one parser means one answer to what a missing count or a
     * `nan` means. Only per-class rows are kept; the all-classes row is already the
     * epoch's own columns.
     *
     * An older worker sends no `metric_families`, which writes nothing. A replayed
     * event inserts nothing either, on the unique index.
     *
     * @async
     * @param {number} trainingRunId - The run the epoch belongs to.
     * @param {number} epochNumber - The epoch, as the worker numbered it.
     * @param {Object} metrics - The event's metric mapping.
     * @param {Object} transaction - The open transaction to write inside.
     * @returns {Promise<void>} Resolves when written, or skipped.
     */
    async recordEpochClassMetrics(trainingRunId, epochNumber, metrics, transaction) {
        if (!Array.isArray(metrics.metric_families)) return;

        // The split is required by the parser and stored nowhere here: an epoch is
        // always scored on validation.
        const parsed = finalMetrics({ split: 'validation', metrics: metrics.metric_families });
        const rows = parsed ? parsed.rows.filter((row) => row.class_name !== null) : [];

        if (!rows.length) return;

        for (const row of rows) {
            await this.db.sequelize.query(
                `INSERT INTO epoch_class_metrics (epoch_id, metric_family, class_name, precision,
                                                  recall, f1_score, map50, map5095, support,
                                                  image_count)
                 SELECT e.id, :family, :className, :precision, :recall, :f1, :map50,
                        :map5095, :support, :imageCount
                   FROM epochs e
                  WHERE e.training_run_id = :runId AND e.epoch_number = :epochNumber
                 ON CONFLICT (epoch_id, metric_family, class_name) DO NOTHING`,
                {
                    replacements: {
                        runId: trainingRunId,
                        epochNumber,
                        family: row.metric_family,
                        className: row.class_name,
                        precision: row.precision ?? null,
                        recall: row.recall ?? null,
                        f1: row.f1_score ?? null,
                        map50: row.map50 ?? null,
                        map5095: row.map5095 ?? null,
                        support: row.support ?? null,
                        imageCount: row.image_count ?? null,
                    },
                    transaction,
                }
            );
        }
    }

    /**
     * Append a batch of worker events, ignoring any the coordinator already has.
     *
     * `ON CONFLICT DO NOTHING` against the `(attempt_id, seq)` primary key is the
     * whole of the replay safety: a worker that resends a batch it never saw the
     * answer to inserts nothing the second time and is told so.
     *
     * @async
     * @param {Object} params
     * @param {number} params.attemptId - Attempt the events belong to.
     * @param {number} params.workerId - Worker sending them.
     * @param {number} params.leaseEpoch - Lease epoch it holds.
     * @param {Array<Object>} params.events - `{seq, kind, at, payload, settings}` entries; `settings` is the parsed report on a settings event.
     * @returns {Promise<Object>} `{action, reason, accepted, duplicates, next_seq}`.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async appendEvents({ attemptId, workerId, leaseEpoch, events }) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [attempt] = await this.db.sequelize.query(
                'SELECT * FROM gpu_job_attempts WHERE id = :attemptId FOR UPDATE',
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            const refusal = leaseRefusalReason(attempt, workerId, leaseEpoch);

            if (refusal) {
                await transaction.commit();
                return { action: 'abandon', reason: refusal, accepted: 0, duplicates: 0, next_seq: null };
            }

            let accepted = 0;
            // Hashes rotation stopped naming, whose files go once this commits.
            const freed = [];

            for (const event of events) {
                const inserted = await this.db.sequelize.query(
                    `INSERT INTO gpu_job_events (attempt_id, seq, at, kind, payload)
                     VALUES (:attemptId, :seq, COALESCE(:at, NOW()), :kind, :payload)
                     ON CONFLICT (attempt_id, seq) DO NOTHING
                     RETURNING seq`,
                    {
                        replacements: {
                            attemptId,
                            seq: event.seq,
                            at: event.at || null,
                            kind: event.kind,
                            payload: event.payload === undefined ? null : JSON.stringify(event.payload),
                        },
                        type: QueryTypes.SELECT,
                        transaction,
                    }
                );

                if (inserted.length > 0) {
                    accepted += 1;

                    // Only a newly accepted report is written: a replayed batch
                    // arrives with the same seq and must not be recorded twice.
                    if (event.settings) {
                        await this.recordAttemptSettings(attemptId, event.settings, transaction);
                    }

                    // A training job's metrics are also the scientific record of
                    // the run, not only an event stream. Projected here, inside
                    // the same transaction and only for a newly accepted event,
                    // so a replayed batch cannot write an epoch twice.
                    if (event.kind === 'metric') {
                        await this.recordTrainingEpoch(attemptId, event, transaction);
                        await this.recordTrainingSample(attemptId, event, transaction);
                    }

                    // A file handed over mid-run (#391): recorded now, not at the end.
                    if (event.artifact) {
                        freed.push(...await this.recordMidRunArtifact(attempt, event.artifact, transaction));
                    }
                }
            }

            const [highest] = await this.db.sequelize.query(
                `SELECT COALESCE(MAX(seq), -1) AS max_seq
                   FROM gpu_job_events
                  WHERE attempt_id = :attemptId
                    AND seq >= 0`,
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            await transaction.commit();

            /* After the commit, so a rollback never leaves a row naming a deleted file. */
            await this.discardUnreferencedArtifacts(freed);

            return {
                action: 'continue',
                reason: null,
                accepted,
                duplicates: events.length - accepted,
                next_seq: Number(highest.max_seq) + 1,
            };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Record a file a worker handed over mid-run, named by an `artifact` event (#391).
     *
     * **Only when MARP holds the bytes.** The service has already asked the staging row
     * and the disk; an event for bytes that are not here is kept on the stream and
     * records nothing, the same rule a result naming unstaged bytes is refused by.
     *
     * **Idempotent on job, role and hash**, so a worker resending the event, or naming
     * the same bytes again at the end of the run, does not record a second row.
     *
     * An `epoch_weights` row carries its training run in `training_run_id` and its epoch
     * in `metadata.epoch`, which is what ties it to the epoch on the dashboard.
     *
     * @async
     * @param {Object} attempt - The locked attempt row.
     * @param {Object} artifact - `{role, sha256, epoch, size_bytes, staged}`, where
     *   `staged` is the staging row when the bytes are held, else null.
     * @param {Object} transaction - The events transaction.
     * @returns {Promise<string[]>} Hashes rotation stopped naming.
     */
    async recordMidRunArtifact(attempt, artifact, transaction) {
        const { role, sha256, epoch, staged } = artifact;

        if (!staged) {
            logger.info(
                `attempt ${attempt.id} reported ${role} ${sha256}${epoch === null ? '' : ` for epoch ${epoch}`}, `
                + 'but MARP does not hold its bytes; kept on the event stream and recorded nothing'
            );
            return [];
        }

        const [already] = await this.db.sequelize.query(
            `SELECT id FROM artifacts
              WHERE job_id = :jobId AND artifact_type = :role AND hash = :sha256
              LIMIT 1`,
            { replacements: { jobId: attempt.job_id, role, sha256 }, type: QueryTypes.SELECT, transaction }
        );

        if (already) return [];

        // Opened if it is not yet, the way an epoch's metrics open it.
        const trainingRunId = role === 'epoch_weights'
            ? await this.openTrainingRun(attempt.id, transaction)
            : null;

        await this.db.artifacts.create(
            {
                training_run_id: trainingRunId,
                job_id: attempt.job_id,
                artifact_type: role,
                path: `${ARTIFACT_PATH_PREFIX}/${sha256}`,
                // The staged byte count, which MARP measured, rather than the worker's claim.
                size_mb: Number(staged.bytes) / (1024 * 1024),
                hash: sha256,
                metadata: {
                    sha256,
                    role,
                    epoch,
                    attempt_id: attempt.id,
                    worker_id: attempt.worker_id,
                    lease_epoch: attempt.lease_epoch,
                    content_type: staged.content_type || null,
                },
                created_at: new Date(),
                updated_at: new Date(),
            },
            { transaction }
        );

        return ROTATED_ARTIFACT_KEEP[role] ? this.rotateArtifacts(attempt.job_id, role, transaction) : [];
    }

    /**
     * Drop the older rows of a rotated role, keeping what the rules keep (#391).
     *
     * `resume`: the newest two of the job. `epoch_weights`: the newest twenty of the run,
     * plus every row of the suggested epoch, plus any whose weights are registered as a
     * model. A job has one training run, so the run's rows are the job's.
     *
     * "Newest" is the order recorded, not the epoch number: a run resumed from an earlier
     * checkpoint records an epoch again, and the later recording is the one that stands.
     *
     * @async
     * @param {number} jobId - `gpu_jobs.id`.
     * @param {string} role - A key of `ROTATED_ARTIFACT_KEEP`.
     * @param {Object} transaction - The events transaction.
     * @returns {Promise<string[]>} Hashes no remaining row names; their files can go.
     */
    async rotateArtifacts(jobId, role, transaction) {
        const rows = await this.db.sequelize.query(
            `SELECT id, hash, metadata->>'epoch' AS epoch
               FROM artifacts
              WHERE job_id = :jobId AND artifact_type = :role
              ORDER BY id DESC`,
            { replacements: { jobId, role }, type: QueryTypes.SELECT, transaction }
        );

        let doomed = rows.slice(ROTATED_ARTIFACT_KEEP[role]);

        if (!doomed.length) return [];

        if (role === 'epoch_weights') {
            // Ranked on the eval split only; `suggestedEpoch` never reads the test_ columns.
            const epochs = await this.db.sequelize.query(
                `SELECT e.epoch_number, e.map50, e.map5095
                   FROM epochs e
                   JOIN training_runs r ON r.id = e.training_run_id
                  WHERE r.job_id = :jobId`,
                { replacements: { jobId }, type: QueryTypes.SELECT, transaction }
            );
            const suggested = suggestedEpoch(epochs);

            const registered = new Set((await this.db.sequelize.query(
                'SELECT artifact_sha256 FROM ml_models WHERE artifact_sha256 IN (:hashes)',
                { replacements: { hashes: doomed.map((row) => row.hash) }, type: QueryTypes.SELECT, transaction }
            )).map((row) => row.artifact_sha256));

            doomed = doomed.filter((row) => !registered.has(row.hash)
                && !(suggested !== null && row.epoch !== null && Number(row.epoch) === suggested));
        }

        if (!doomed.length) return [];

        await this.db.sequelize.query(
            'DELETE FROM artifacts WHERE id IN (:ids)',
            { replacements: { ids: doomed.map((row) => row.id) }, transaction }
        );

        // A file goes only when no remaining row names its hash -- any job, any role.
        const hashes = [...new Set(doomed.map((row) => row.hash))];
        const named = new Set((await this.db.sequelize.query(
            'SELECT DISTINCT hash FROM artifacts WHERE hash IN (:hashes)',
            { replacements: { hashes }, type: QueryTypes.SELECT, transaction }
        )).map((row) => row.hash));

        return hashes.filter((hash) => !named.has(hash));
    }

    /**
     * Delete the staged bytes of hashes no artifact names any more (#391).
     *
     * Asked again here, after the commit, because another job can have recorded the same
     * bytes in the meantime. The staging row goes with the file, so the two keep agreeing
     * about what MARP holds. Never throws: the rows are already gone, and a file left
     * behind costs disk, not correctness.
     *
     * @async
     * @param {string[]} hashes - Candidates from {@link GpuRepository#rotateArtifacts}.
     * @returns {Promise<void>}
     */
    async discardUnreferencedArtifacts(hashes) {
        for (const hash of [...new Set(hashes)]) {
            try {
                // Named by its hash at staging; nothing else becomes a path here.
                if (!/^[0-9a-f]{64}$/.test(hash)) continue;

                const [named] = await this.db.sequelize.query(
                    'SELECT 1 FROM artifacts WHERE hash = :hash LIMIT 1',
                    { replacements: { hash }, type: QueryTypes.SELECT }
                );
                if (named) continue;

                await this.db.sequelize.query(
                    'DELETE FROM gpu_artifacts_staging WHERE sha256 = :hash',
                    { replacements: { hash } }
                );
                await require('../service/stored-files').remove('gpu-files', hash);
                logger.info(`rotated out artifact ${hash}`);
            } catch (error) {
                logger.error(`could not discard artifact ${hash}: ${error}`);
            }
        }
    }

    /**
     * Record an attempt's terminal report, and decide what it means for the job.
     *
     * The guarded step. `published_attempt_id` is set once and never overwritten,
     * so a second attempt reporting success after the first already published
     * changes its own row and leaves the job's result alone. That is what stops a
     * slow worker, whose job was reassigned and finished elsewhere, from
     * replacing the result somebody has already looked at.
     *
     * Replaying the same report is answered from the rows rather than reapplied:
     * an attempt that has already ended returns the outcome it ended with, and no
     * second set of artifacts appears.
     *
     * @async
     * @param {Object} params
     * @param {number} params.attemptId - Attempt reporting.
     * @param {number} params.workerId - Worker it belongs to.
     * @param {number} params.leaseEpoch - Lease epoch it holds.
     * @param {string} params.outcome - succeeded, failed or cancelled.
     * @param {string} [params.failureReason] - Why, for a failure.
     * @param {Array<Object>} [params.artifacts] - `{sha256, role}` entries, already staged.
     * @returns {Promise<Object>} The ack: `{action, accepted, idempotent, outcome, job_state, published, published_attempt_id, artifacts_recorded}`.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async publishResult({ attemptId, workerId, leaseEpoch, outcome, failureReason, artifacts, completedThroughFrame }) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [attempt] = await this.db.sequelize.query(
                'SELECT * FROM gpu_job_attempts WHERE id = :attemptId FOR UPDATE',
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            // A replay, rather than a stale lease: the same worker at the same
            // epoch, reporting an attempt that already ended *the way a worker
            // reports*. Answered from the rows, so the second call is a no-op
            // that still tells the worker it can stop retrying.
            //
            // The state has to be one a worker itself could have reported.
            // `abandoned` and `preempted` are the coordinator taking a lease
            // away, and a worker that comes back afterwards must be told to
            // abandon rather than handed a comfortable acknowledgement.
            const isReplay = attempt
                && Number(attempt.worker_id) === Number(workerId)
                && Number(attempt.lease_epoch) === Number(leaseEpoch)
                && RESULT_OUTCOMES.includes(attempt.state);

            if (isReplay) {
                const ack = await this.describeAttemptOutcome(attempt, transaction);
                await transaction.commit();

                return { action: 'continue', accepted: true, idempotent: true, ...ack };
            }

            const refusal = leaseRefusalReason(attempt, workerId, leaseEpoch);

            if (refusal) {
                await transaction.commit();
                return { action: 'abandon', accepted: false, idempotent: false, reason: refusal };
            }

            const [job] = await this.db.sequelize.query(
                'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
            );

            let jobState = job.state;
            let published = false;
            let publishedAttemptId = job.published_attempt_id;
            let artifactsRecorded = 0;

            if (outcome === 'succeeded') {
                // The guard, and it has two halves. `published_attempt_id` being
                // null means nobody has published yet, so this attempt becomes
                // the answer; anything else means somebody already did, and this
                // attempt's own row still records that it succeeded while the
                // job keeps the first result.
                //
                // The second half is the job's own state. A job that was
                // cancelled, failed or expired stays that way: a worker
                // finishing just after a human said stop does not get to
                // resurrect it, because a job's state is the coordinator's
                // decision and not a race between the two. The bytes stay in
                // staging, so nothing is destroyed by that.
                const jobStillOpen = !TERMINAL_JOB_STATES.includes(job.state);

                if (publishedAttemptId === null && jobStillOpen) {
                    published = true;
                    publishedAttemptId = attempt.id;
                    jobState = 'succeeded';

                    await this.db.sequelize.query(
                        `UPDATE gpu_jobs
                            SET state = 'succeeded',
                                published_attempt_id = :attemptId,
                                updated_at = NOW(),
                                finished_at = NOW()
                          WHERE id = :jobId`,
                        { replacements: { attemptId: attempt.id, jobId: job.id }, transaction }
                    );

                    artifactsRecorded = await this.recordJobArtifacts({
                        job,
                        attempt,
                        artifacts: artifacts || [],
                        transaction,
                    });

                    // A training run ends when the job that opened it publishes.
                    // Left open, the dashboard cannot tell a run still going from
                    // one that finished three days ago.
                    await this.closeTrainingRun(job, transaction);

                    // And the weights it produced become a model somebody can
                    // actually run. Same transaction deliberately: a run that
                    // succeeded and left no model, or a model whose run is still
                    // open, are both states somebody has to reconcile by hand.
                    await registerTrainedModel({ db: this.db, job, transaction });
                } else {
                    await this.appendCoordinatorNote(
                        attempt.id,
                        {
                            note: 'result not published',
                            reason: publishedAttemptId === null
                                ? `the job was already ${job.state} when this attempt reported success`
                                : 'another attempt had already published this job',
                            job_state: job.state,
                            published_attempt_id: publishedAttemptId,
                        },
                        transaction
                    );
                }

                // `completed_through_frame` is recorded here too, not only on a
                // yield. A succeeded attempt that stopped short -- because the
                // video ran out, or for any other reason -- used to leave no
                // record of how far it actually got, so coverage computed from
                // `spec.range` called the video done. On this database that was
                // 3,042 succeeded attempts carrying nothing, against 7 yielded
                // ones that had it (#257).
                await this.db.sequelize.query(
                    `UPDATE gpu_job_attempts
                        SET state = 'succeeded',
                            completed_through_frame = COALESCE(:completedThroughFrame, completed_through_frame),
                            finished_at = NOW()
                      WHERE id = :attemptId`,
                    {
                        replacements: {
                            attemptId: attempt.id,
                            completedThroughFrame: completedThroughFrame === undefined ? null : completedThroughFrame,
                        },
                        transaction,
                    }
                );

                // Compare what the worker did against what it was asked to do,
                // here, where the evidence arrives. A succeeded attempt that
                // covered less than its range is not a failure -- a video
                // running out is the ordinary reason -- but it is the thing
                // nobody could see afterwards, and reconstructing it from a
                // query months later is how a half-done dive looks finished.
                const askedThrough = Number(job?.spec?.range?.end_frame);
                const shortBy = Number.isFinite(askedThrough) && completedThroughFrame !== null
                    && completedThroughFrame !== undefined
                    ? askedThrough - completedThroughFrame
                    : 0;

                if (shortBy > 0) {
                    await this.appendCoordinatorNote(
                        attempt.id,
                        {
                            note: 'succeeded short of its range',
                            asked_through_frame: askedThrough,
                            completed_through_frame: completedThroughFrame,
                            frames_short: shortBy,
                        },
                        transaction
                    );
                }
            } else if (outcome === 'failed') {
                const released = await this.endAttemptAndReleaseJob({
                    attempt,
                    job,
                    attemptState: 'failed',
                    failureReason: failureReason || 'The worker reported a failure without saying why.',
                    // Nothing to note: failure_reason on the attempt says it, and
                    // a note repeating it would only pad the event stream.
                    note: null,
                    // The frames it got through before it failed are real, and
                    // are the difference between "never started" and "got half
                    // way and died" (#257).
                    completedThroughFrame,
                    transaction,
                    finalState: 'failed',
                });

                jobState = released.jobState;

                // **A failed training run keeps the checkpoint it uploaded** (#319), so
                // the retry carries on from its last epoch rather than from the start.
                // Only that: a failure's other uploads stay unrecorded, as they were.
                artifactsRecorded = await this.recordJobArtifacts({
                    job,
                    attempt,
                    artifacts: (artifacts || []).filter((artifact) => artifact.role === 'resume'),
                    transaction,
                });
            } else if (outcome === 'yielded') {
                // An operator stopped this run part-way. The frames behind it are
                // real, so the attempt is kept and ingested like a success; the
                // rest of the range goes back to the pool for another machine.
                //
                // **`completed_through_frame` is an exclusive bound**, despite
                // the name: the worker computes `start_frame + frames_processed`,
                // which is one past the last frame it finished. That is the same
                // half-open convention as `spec.range.end_frame`, so it is
                // already exactly the frame a resumed lease should start at and
                // needs no adjustment here. Adding one would silently skip a
                // frame on every hand-over.
                await this.db.sequelize.query(
                    `UPDATE gpu_job_attempts
                        SET state = 'yielded',
                            completed_through_frame = :completedThroughFrame,
                            failure_reason = :failureReason,
                            finished_at = NOW()
                      WHERE id = :attemptId`,
                    {
                        replacements: {
                            attemptId: attempt.id,
                            completedThroughFrame: completedThroughFrame === undefined ? null : completedThroughFrame,
                            failureReason: failureReason || null,
                        },
                        transaction,
                    }
                );

                // A job that finished some other way while this attempt was
                // stopping keeps whatever it finished as, exactly as the expiry
                // path decides it.
                if (!TERMINAL_JOB_STATES.includes(job.state)) {
                    jobState = 'queued';

                    // `yields_made` rather than leaving `attempts_made` alone.
                    // `attempts_made` is also the lease epoch, so it has to go on
                    // counting every lease or two of them would share an epoch and
                    // the coordinator could not tell a stale worker from a current
                    // one. Counting yields separately is what lets the budget
                    // ignore them without touching that.
                    //
                    // `resume_from_frame` only moves forward. A worker that
                    // stopped before reaching the point an earlier one had already
                    // covered must not drag the job backwards and cause those
                    // frames to be run twice.
                    await this.db.sequelize.query(
                        `UPDATE gpu_jobs
                            SET state = 'queued',
                                yields_made = yields_made + 1,
                                resume_from_frame = GREATEST(
                                    COALESCE(:completedThroughFrame, resume_from_frame, 0),
                                    COALESCE(resume_from_frame, 0)
                                ),
                                updated_at = NOW(),
                                finished_at = NULL
                          WHERE id = :jobId`,
                        {
                            replacements: {
                                jobId: job.id,
                                completedThroughFrame: completedThroughFrame === undefined ? null : completedThroughFrame,
                            },
                            transaction,
                        }
                    );
                }

                await this.appendCoordinatorNote(
                    attempt.id,
                    {
                        note: 'attempt yielded',
                        completed_through_frame: completedThroughFrame === undefined ? null : completedThroughFrame,
                        job_state: jobState,
                    },
                    transaction
                );

                // The artifacts are recorded the same way a success's are: the
                // bytes exist, they belong to this job, and the next attempt adds
                // to them rather than replacing them.
                artifactsRecorded = await this.recordJobArtifacts({
                    job,
                    attempt,
                    artifacts: artifacts || [],
                    transaction,
                });
            } else {
                // Cancelled by the worker.
                //
                // This used to make the job `cancelled` on the reasoning that "a
                // worker that stops of its own accord and calls it cancelled is
                // saying the same thing" as a human cancelling. It is not the
                // same thing, and the difference is the whole of #257: a human
                // cancelling means nothing is missing, while a worker stopping
                // part-way leaves frames nobody did.
                //
                // Which one this is, is already knowable here. If the job is
                // *already* cancelled, this report is the human's decision
                // coming back round and the job stays cancelled. If it is not,
                // the worker stopped on its own and the job is `interrupted` --
                // the state that gets requeued.
                await this.db.sequelize.query(
                    `UPDATE gpu_job_attempts
                        SET state = 'cancelled',
                            completed_through_frame = COALESCE(:completedThroughFrame, completed_through_frame),
                            failure_reason = :failureReason,
                            finished_at = NOW()
                      WHERE id = :attemptId`,
                    {
                        replacements: {
                            attemptId: attempt.id,
                            failureReason: failureReason || null,
                            completedThroughFrame: completedThroughFrame === undefined ? null : completedThroughFrame,
                        },
                        transaction,
                    }
                );

                if (!TERMINAL_JOB_STATES.includes(job.state)) {
                    jobState = 'interrupted';

                    await this.db.sequelize.query(
                        // `interrupted` rather than `cancelled`, and it still
                        // finishes: the job stopped here and the frames it owed
                        // are requeued as new work rather than resumed in place,
                        // so `finished_at` means the same as it does for the
                        // cancel this used to be (#257, and #104's finish time).
                        "UPDATE gpu_jobs SET state = 'interrupted', updated_at = NOW(), finished_at = NOW() WHERE id = :jobId",
                        { replacements: { jobId: job.id }, transaction }
                    );
                }
            }

            await transaction.commit();

            return {
                action: 'continue',
                accepted: true,
                idempotent: false,
                outcome,
                job_id: job.id,
                job_state: jobState,
                published,
                published_attempt_id: publishedAttemptId,
                artifacts_recorded: artifactsRecorded,

                // Which attempt to ingest, rather than whether the job is
                // finished. A requeued job is finished by several attempts in
                // sequence and each carries its own observations, so the job can
                // no longer be the unit -- see `ingestAttempt`.
                attempt_id: attempt.id,
                ingestable: INGESTABLE_OUTCOMES.includes(outcome),
            };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    // Artifact hand-off
    // -----------------------------------------------------------------

    /**
     * Give up a lease the coordinator could not make usable.
     *
     * The one caller is the poll handler, when the job's video cannot be resolved
     * into something a worker could open. The attempt has already been opened by
     * then -- it is opened in the same transaction that leases the job -- so the
     * choice is what to do with it, not whether it exists.
     *
     * It is failed rather than released, and that costs one of the job's
     * attempts on purpose. Putting the job back as though nothing had happened
     * would retry an unresolvable video forever and never show up anywhere; this
     * way it exhausts its attempts, lands `failed`, and every attempt row carries
     * the reason.
     *
     * @async
     * @param {Object} params
     * @param {number} params.attemptId - Attempt to end.
     * @param {string} params.failureReason - Why, recorded on the attempt.
     * @returns {Promise<Object|null>} `{attempt_id, job_id, job_state}`, or null
     * when the attempt has already gone.
     * @throws {Error} Re-throws after rolling back if anything fails.
     */
    async failAttemptUnresolved({ attemptId, failureReason }) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [attempt] = await this.db.sequelize.query(
                'SELECT * FROM gpu_job_attempts WHERE id = :attemptId FOR UPDATE',
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            if (!attempt) {
                await transaction.commit();
                return null;
            }

            const [job] = await this.db.sequelize.query(
                'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
            );

            const { jobState } = await this.endAttemptAndReleaseJob({
                attempt,
                job,
                attemptState: 'failed',
                failureReason,
                note: { note: 'video could not be resolved for the lease', reason: failureReason },
                // `failed` rather than the default `expired`: nothing timed out,
                // the coordinator could not produce a spec a worker could run.
                finalState: 'failed',
                transaction,
            });

            await transaction.commit();

            return { attempt_id: attempt.id, job_id: attempt.job_id, job_state: jobState };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Look up a staged artifact by hash.
     *
     * A row means MARP holds those bytes, which is the whole answer the check
     * step needs.
     *
     * @async
     * @param {string} sha256 - Lower-case hex hash.
     * @returns {Promise<Object|null>} The staging row, or null.
     * @throws {Error} Re-throws any database failure.
     */
    async findStagedArtifact(sha256) {
        try {
            const staged = await this.db.gpu_artifacts_staging.findByPk(sha256);

            return staged ? staged.get({ plain: true }) : null;
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Record that MARP now holds the bytes for a hash.
     *
     * Upserted rather than inserted, because a worker re-uploading something
     * already held is not an error -- addressing by content means the second copy
     * is the same copy. The `received_at` and `attempt_id` of the most recent
     * hand-off win.
     *
     * @async
     * @param {Object} params
     * @param {string} params.sha256 - Lower-case hex hash of the bytes.
     * @param {number} params.bytes - Size in bytes.
     * @param {string} [params.contentType] - MIME type as declared.
     * @param {number} [params.attemptId] - Attempt handing it over.
     * @returns {Promise<Object>} The staging row.
     * @throws {Error} Re-throws any database failure.
     */
    async recordStagedArtifact({ sha256, bytes, contentType, attemptId }) {
        try {
            const [row] = await this.db.sequelize.query(
                `INSERT INTO gpu_artifacts_staging (sha256, bytes, content_type, received_at, attempt_id)
                 VALUES (:sha256, :bytes, :contentType, NOW(), :attemptId)
                 ON CONFLICT (sha256) DO UPDATE
                    SET bytes = EXCLUDED.bytes,
                        content_type = COALESCE(EXCLUDED.content_type, gpu_artifacts_staging.content_type),
                        received_at = EXCLUDED.received_at,
                        attempt_id = COALESCE(EXCLUDED.attempt_id, gpu_artifacts_staging.attempt_id)
                 RETURNING *`,
                {
                    replacements: {
                        sha256,
                        bytes,
                        contentType: contentType || null,
                        attemptId: attemptId === undefined ? null : attemptId,
                    },
                    type: QueryTypes.SELECT,
                }
            );

            return row;
        } catch (error) {
            logger.error('Error::' + error);
            throw error;
        }
    }

    // -----------------------------------------------------------------
    // Shared internals
    // -----------------------------------------------------------------

    /**
     * Note on an attempt that MARP refused one of its heartbeats, and why.
     *
     * **The worker cannot tell anyone, so MARP has to.** A heartbeat that fails on MARP's
     * side -- a database error, not a refusal the worker can act on -- rolls back, the
     * lease is not extended, and the attempt is later expired as though the worker had
     * gone quiet. This is the record that it had not, read back by
     * {@link GpuRepository#expireStaleLeases} as the failure reason.
     *
     * At most one note a minute for the same error, so a worker heartbeating every five
     * seconds into a broken route does not write twelve a minute. Its own transaction,
     * because the heartbeat's has already rolled back; and it never throws, because it is
     * already reporting a failure.
     *
     * @async
     * @param {number} attemptId - The attempt.
     * @param {string} error - What went wrong, as the database said it.
     * @returns {Promise<void>}
     */
    async noteRefusedHeartbeat(attemptId, error) {
        try {
            await this.db.sequelize.query(
                `INSERT INTO gpu_job_events (attempt_id, seq, at, kind, payload)
                 SELECT :attemptId,
                        LEAST(COALESCE((SELECT MIN(seq) FROM gpu_job_events WHERE attempt_id = :attemptId), 0), 0) - 1,
                        NOW(), 'note', :payload
                  WHERE EXISTS (SELECT 1 FROM gpu_job_attempts WHERE id = :attemptId)
                    AND NOT EXISTS (
                        SELECT 1 FROM gpu_job_events
                         WHERE attempt_id = :attemptId AND kind = 'note'
                           AND payload->>'note' = 'heartbeat refused'
                           AND payload->>'error' = :error
                           AND at > NOW() - INTERVAL '1 minute')`,
                {
                    replacements: {
                        attemptId,
                        error,
                        payload: JSON.stringify({ note: 'heartbeat refused', error }),
                    },
                }
            );
        } catch (noteError) {
            logger.error('Error::could not note a refused heartbeat: ' + noteError);
        }
    }

    /**
     * Append one coordinator note to an attempt's event stream.
     *
     * Notes take negative sequence numbers, counting down. A worker's own
     * sequence numbers start at zero and go up, so the two can never collide --
     * which matters because a collision would be silently swallowed by the
     * `ON CONFLICT DO NOTHING` that makes worker replay safe, and the losing side
     * would be whichever arrived second.
     *
     * @async
     * @param {number} attemptId - Attempt to note against.
     * @param {Object} payload - What to record.
     * @param {Object} transaction - Transaction to write in.
     * @returns {Promise<void>}
     */
    async appendCoordinatorNote(attemptId, payload, transaction) {
        await this.db.sequelize.query(
            `INSERT INTO gpu_job_events (attempt_id, seq, at, kind, payload)
             SELECT :attemptId,
                    LEAST(COALESCE(MIN(seq), 0), 0) - 1,
                    NOW(),
                    'note',
                    :payload
               FROM gpu_job_events
              WHERE attempt_id = :attemptId`,
            {
                replacements: { attemptId, payload: JSON.stringify(payload) },
                transaction,
            }
        );
    }

    /**
     * End an attempt badly and decide what that leaves the job as.
     *
     * Shared by the two paths that take a lease away -- a failure the worker
     * reported, and a cap the coordinator enforced -- because the decision after
     * either is the same one: back to the queue while attempts remain, and
     * finished otherwise.
     *
     * @async
     * @param {Object} params
     * @param {Object} params.attempt - The attempt row, already locked.
     * @param {Object} params.job - The job row, already locked.
     * @param {string} params.attemptState - Terminal state for the attempt.
     * @param {string} params.failureReason - Why.
     * @param {Object|null} params.note - Payload for a coordinator note, or null for none.
     * @param {string} [params.finalState] - What the job becomes when no attempts
     * remain. Defaults to `expired`, which is right for a lease taken back;
     * a reported failure passes `failed`.
     * @param {Object} params.transaction - Transaction to write in.
     * @returns {Promise<{jobState: string}>} What the job is now.
     */
    async endAttemptAndReleaseJob({
        attempt, job, attemptState, failureReason, note, finalState, transaction,
        completedThroughFrame,
    }) {
        // A failed attempt covered real frames before it failed, and that is
        // worth keeping: without it the only record of a half-done range is the
        // absence of a succeeded job over it, which cannot tell "never started"
        // from "got half way and died". COALESCE so a caller that has nothing
        // to report leaves whatever is already there (#257).
        await this.db.sequelize.query(
            `UPDATE gpu_job_attempts
                SET state = :attemptState,
                    failure_reason = :failureReason,
                    completed_through_frame = COALESCE(:completedThroughFrame, completed_through_frame),
                    finished_at = NOW()
              WHERE id = :attemptId`,
            {
                replacements: {
                    attemptId: attempt.id,
                    attemptState,
                    failureReason,
                    completedThroughFrame: completedThroughFrame === undefined ? null : completedThroughFrame,
                },
                transaction,
            }
        );

        if (note) {
            await this.appendCoordinatorNote(attempt.id, note, transaction);
        }

        let jobState = job.state;

        if (!TERMINAL_JOB_STATES.includes(job.state)) {
            jobState = attemptsSpent(job) < Number(job.max_attempts)
                ? 'queued'
                : (finalState || 'expired');

            await this.db.sequelize.query(
                `UPDATE gpu_jobs SET state = :jobState, updated_at = NOW(), ${FINISHED_AT_SQL} WHERE id = :jobId`,
                { replacements: { jobState, jobId: job.id }, transaction }
            );

            // **What it already wrote live is kept, and the retry starts after it** (#393).
            // Every result for the frames before `live_through_frame` is in MARP, so running
            // them again would write them twice. An animal on screen when it failed is cut
            // there: the retry finds it again from this frame. Only forward, as a yield moves it.
            const liveThrough = attempt.live_through_frame;
            const rangeEnd = Number(job?.spec?.range?.end_frame);

            // Every frame's results already arrived live, and only the end went wrong -- the
            // results file, say. Running it again would write all of them twice, and nothing
            // is missing, so the job is done.
            if (jobState === 'queued' && liveThrough !== null && liveThrough !== undefined
                && Number.isFinite(rangeEnd) && liveThrough >= rangeEnd) {
                jobState = 'succeeded';
                await this.db.sequelize.query(
                    `UPDATE gpu_jobs SET state = 'succeeded', updated_at = NOW(), finished_at = NOW() WHERE id = :jobId`,
                    { replacements: { jobId: job.id }, transaction }
                );
                await this.appendCoordinatorNote(attempt.id, {
                    note: 'every frame\'s results arrived live, so the job is done although this attempt failed',
                    live_through_frame: liveThrough,
                }, transaction);
            } else if (jobState === 'queued' && liveThrough !== null && liveThrough !== undefined) {
                await this.db.sequelize.query(
                    `UPDATE gpu_jobs SET resume_from_frame = GREATEST(COALESCE(resume_from_frame, 0), :liveThrough)
                      WHERE id = :jobId`,
                    { replacements: { liveThrough, jobId: job.id }, transaction }
                );
                await this.appendCoordinatorNote(attempt.id, {
                    note: 'resuming after the frames this attempt reported live',
                    live_through_frame: liveThrough,
                }, transaction);
            }
        }

        return { jobState };
    }

    /**
     * Undo a published success whose data never reached the database (#225).
     *
     * `publishResult` has already set the attempt `succeeded` and the job with
     * it, because publishing and ingesting are two steps and only the first had
     * happened. When the second fails, that success is not true: *"if a job is
     * considered finished the api has actually ingested it's data, otherwise the
     * job isn't finished"* -- Isaac, 2026-09-19.
     *
     * So this is deliberately not `endAttemptAndReleaseJob`. That one refuses to
     * move a job already in a terminal state, which is right when a lease is
     * taken back from a job somebody else finished, and wrong here: the terminal
     * state it would be protecting is the very one being withdrawn.
     *
     * `published_attempt_id` is cleared for the same reason. It records which
     * attempt finished the job, and a retry has to be able to publish.
     *
     * The job goes back to the queue while attempts remain. Re-running costs GPU
     * time, and that is accepted rather than overlooked: an ingest that fails
     * means MARP does not have data it was supposed to have, and a retry is how
     * the system says so rather than filing the loss quietly.
     *
     * @async
     * @param {number} attemptId - The attempt whose ingest failed.
     * @param {string} reason - Why the ingest refused it.
     * @returns {Promise<{attemptState: string, jobState: string}|null>} What the
     * two are now, or null when the attempt has gone.
     */
    async failAttemptAfterIngest(attemptId, reason) {
        const transaction = await this.db.sequelize.transaction();

        try {
            const [attempt] = await this.db.sequelize.query(
                'SELECT * FROM gpu_job_attempts WHERE id = :attemptId FOR UPDATE',
                { replacements: { attemptId }, type: QueryTypes.SELECT, transaction }
            );

            if (!attempt) {
                await transaction.rollback();

                return null;
            }

            const [job] = await this.db.sequelize.query(
                'SELECT * FROM gpu_jobs WHERE id = :jobId FOR UPDATE',
                { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
            );

            await this.db.sequelize.query(
                `UPDATE gpu_job_attempts
                    SET state = 'failed',
                        failure_reason = :reason,
                        finished_at = NOW()
                  WHERE id = :attemptId`,
                { replacements: { attemptId, reason }, transaction }
            );

            // A cancelled job stays cancelled: somebody stopped it deliberately
            // and a late ingest failure is not grounds to start it again.
            let jobState = job ? job.state : null;

            if (job && job.state !== 'cancelled') {
                jobState = attemptsSpent(job) < Number(job.max_attempts) ? 'queued' : 'failed';

                await this.db.sequelize.query(
                    `UPDATE gpu_jobs
                        SET state = :jobState,
                            published_attempt_id = CASE
                                WHEN published_attempt_id = :attemptId THEN NULL
                                ELSE published_attempt_id END,
                            updated_at = NOW(),
                            ${FINISHED_AT_SQL}
                      WHERE id = :jobId`,
                    { replacements: { jobState, jobId: job.id, attemptId }, transaction }
                );
            }

            await this.appendCoordinatorNote(
                attemptId,
                { note: 'attempt failed because its results were not ingested', reason, job_state: jobState },
                transaction
            );

            await transaction.commit();

            return { attemptState: 'failed', jobState };
        } catch (error) {
            await transaction.rollback();
            logger.error('Error::' + error);
            throw error;
        }
    }

    /**
     * Claim an attempt for ingest, or refuse because somebody already has.
     *
     * One statement, and the `IS NULL` is the whole mechanism: PostgreSQL takes
     * a row lock for the `UPDATE`, so two results arriving for one attempt at the
     * same instant cannot both find it null. The loser updates nothing and is
     * told so by the row count.
     *
     * This replaces `gpu_jobs.published_attempt_id` as the ingest guard. That
     * column names one attempt and is written once, which was right while a job
     * had exactly one result and is wrong now that a stopped job is finished by
     * several in sequence.
     *
     * @async
     * @param {number} attemptId - The attempt to claim.
     * @returns {Promise<boolean>} True when this caller took the claim.
     * @throws {Error} Re-throws any database failure.
     */
    async claimAttemptForIngest(attemptId) {
        const [, result] = await this.db.sequelize.query(
            `UPDATE gpu_job_attempts
                SET ingested_at = NOW()
              WHERE id = :attemptId
                AND ingested_at IS NULL`,
            { replacements: { attemptId } }
        );

        // `rowCount` on postgres; the array form is the fallback other dialects
        // answer with, and this is the one place the difference would be silent.
        const changed = result && result.rowCount !== undefined
            ? result.rowCount
            : (Array.isArray(result) ? result.length : 0);

        return Number(changed) === 1;
    }

    /**
     * Give a claim back, for an ingest that did not happen after all.
     *
     * An attempt whose ingest threw, or which had nothing to ingest, has not been
     * ingested -- and leaving the stamp on it would make the recovery route
     * refuse to try again, which is the one job that route has.
     *
     * @async
     * @param {number} attemptId - The attempt to release.
     * @returns {Promise<void>}
     * @throws {Error} Re-throws any database failure.
     */
    async releaseAttemptIngestClaim(attemptId) {
        await this.db.sequelize.query(
            'UPDATE gpu_job_attempts SET ingested_at = NULL WHERE id = :attemptId',
            { replacements: { attemptId } }
        );
    }

    /**
     * Record the staged artifacts a successful attempt handed over, as rows in
     * the existing `artifacts` table.
     *
     * No new artifacts table: `artifacts` already models a tracked output file
     * and already has a `hash`. `training_run_id` is null here and `job_id` names
     * the job instead -- the pair that the migration made possible.
     *
     * Skips a hash **this attempt** already recorded under the same role, so a
     * replay that somehow reaches this far still cannot double-record.
     *
     * **Per attempt, not per job (#230).** It used to skip a hash already recorded
     * for the *job*, and a retry that reproduces its predecessor's output byte for
     * byte names the same hash. So the retry got no row, the ingest -- which reads
     * only the current attempt's artifacts -- found nothing, and a job whose first
     * attempt had failed honestly ended `succeeded` with nothing in the database:
     * 505 of them by 2026-09-20. A replay is the same attempt reporting twice; a
     * retry is a different attempt handing over the same bytes, and gets its own
     * row pointing at the same staged file.
     *
     * @async
     * @param {Object} params
     * @param {Object} params.job - The job row.
     * @param {Object} params.attempt - The attempt that produced them.
     * @param {Array<Object>} params.artifacts - `{sha256, role}` entries.
     * @param {Object} params.transaction - Transaction to write in.
     * @returns {Promise<number>} How many rows were written.
     */
    async recordJobArtifacts({ job, attempt, artifacts, transaction }) {
        let written = 0;

        for (const artifact of artifacts) {
            const role = artifact.role || 'result';

            const recorded = await this.db.artifacts.findAll({
                where: { job_id: job.id, hash: artifact.sha256, artifact_type: role },
                transaction,
            });

            // Only this attempt's own earlier row makes this a replay.
            const replay = recorded.some(
                (row) => row.metadata && Number(row.metadata.attempt_id) === Number(attempt.id)
            );

            if (replay) {
                continue;
            }

            const staged = await this.db.gpu_artifacts_staging.findByPk(artifact.sha256, { transaction });

            await this.db.artifacts.create(
                {
                    training_run_id: null,
                    job_id: job.id,
                    artifact_type: role,
                    // Relative to storage/, like a species picture's filename, so
                    // nothing recorded depends on where the API is deployed.
                    path: `${ARTIFACT_PATH_PREFIX}/${artifact.sha256}`,
                    size_mb: staged ? Number(staged.bytes) / (1024 * 1024) : null,
                    hash: artifact.sha256,
                    metadata: {
                        sha256: artifact.sha256,
                        role,
                        attempt_id: attempt.id,
                        worker_id: attempt.worker_id,
                        lease_epoch: attempt.lease_epoch,
                        content_type: staged ? staged.content_type : null,
                    },
                    created_at: new Date(),
                    updated_at: new Date(),
                },
                { transaction }
            );

            written += 1;
        }

        return written;
    }

    /**
     * Describe how an attempt already ended, for a replayed terminal report.
     *
     * @async
     * @param {Object} attempt - The attempt row, already locked.
     * @param {Object} transaction - Transaction to read in.
     * @returns {Promise<Object>} The same fields a fresh result returns.
     */
    async describeAttemptOutcome(attempt, transaction) {
        const [job] = await this.db.sequelize.query(
            'SELECT * FROM gpu_jobs WHERE id = :jobId',
            { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
        );

        const [counted] = await this.db.sequelize.query(
            'SELECT COUNT(*)::int AS n FROM artifacts WHERE job_id = :jobId',
            { replacements: { jobId: attempt.job_id }, type: QueryTypes.SELECT, transaction }
        );

        return {
            outcome: attempt.state,
            job_id: job.id,
            job_state: job.state,
            published: Number(job.published_attempt_id) === Number(attempt.id),
            published_attempt_id: job.published_attempt_id,
            artifacts_recorded: counted.n,
        };
    }

    /**
     * Frame ranges over one video that are already waiting to be done.
     *
     * Coverage counts work that *finished*, so a range sitting in the queue is
     * not covered -- correctly, because nothing has processed it yet. It is
     * still not owed, though: somebody has already asked for it. Without this,
     * requeueing twice piles a second copy of every gap onto the pool, which a
     * test caught rather than a reading of the code (#257 R7).
     *
     * @async
     * @param {Object} params - Which video.
     * @param {string} [params.jellyfinItemId] - By Jellyfin item id.
     * @param {string} [params.sourceName] - By source name.
     * @param {number} [params.sessionId] - Narrow to one session.
     * @returns {Promise<Array<{start_frame: number, end_frame: number}>>}
     *   Ranges of jobs that are queued or leased, ascending.
     */
    async pendingRanges({ jellyfinItemId = null, sourceName = null, sessionId = null }) {
        const rows = await this.db.sequelize.query(
            `SELECT (spec->'range'->>'start_frame')::int AS start_frame,
                    (spec->'range'->>'end_frame')::int   AS end_frame
               FROM gpu_jobs
              WHERE kind = 'inference'
                AND state IN ('queued', 'leased')
                AND (:jellyfinItemId::text IS NULL
                     OR spec->'video'->>'jellyfin_item_id' = :jellyfinItemId)
                AND (:sourceName::text IS NULL
                     OR spec->'video'->>'source_name' = :sourceName)
                AND (:sessionId::int IS NULL
                     OR (spec->'session'->>'session_id')::int = :sessionId)
              ORDER BY start_frame`,
            {
                replacements: { jellyfinItemId, sourceName, sessionId },
                type: QueryTypes.SELECT,
            }
        );

        return rows.map((row) => ({
            start_frame: Number(row.start_frame),
            end_frame: Number(row.end_frame),
        }));
    }

    /**
     * Videos with work that was interrupted, and the spec to redo it from.
     *
     * Only `interrupted`. A `cancelled` job means a human changed their mind and
     * nothing is missing; a `failed` one has already been retried as far as
     * retrying is worth and waits for somebody to look at it (#257).
     *
     * The newest interrupted job per video supplies the spec a requeue copies --
     * its model, params and reduction -- because what is owed is the rest of
     * *that* work, not a fresh decision about how to do it.
     *
     * @async
     * @param {Object} [params] - Narrowing.
     * @param {string} [params.jellyfinItemId] - One video, by item id.
     * @param {string} [params.sourceName] - One video, by source name.
     * @returns {Promise<Array<Object>>} One row per video: its identity, the
     *   session, and the spec of the most recent interrupted job over it.
     */
    async interruptedWork({ jellyfinItemId = null, sourceName = null } = {}) {
        return this.db.sequelize.query(
            `SELECT DISTINCT ON (item_id, source_name, session_id)
                    item_id, source_name, session_id, spec, job_id
               FROM (
                     SELECT j.spec->'video'->>'jellyfin_item_id'    AS item_id,
                            j.spec->'video'->>'source_name'         AS source_name,
                            (j.spec->'session'->>'session_id')::int AS session_id,
                            j.spec                                  AS spec,
                            j.id                                    AS job_id,
                            j.created_at
                       FROM gpu_jobs j
                      WHERE j.kind = 'inference'
                        AND j.state = 'interrupted'
                        AND (:jellyfinItemId::text IS NULL
                             OR j.spec->'video'->>'jellyfin_item_id' = :jellyfinItemId)
                        AND (:sourceName::text IS NULL
                             OR j.spec->'video'->>'source_name' = :sourceName)
                   ) AS interrupted
              ORDER BY item_id, source_name, session_id, created_at DESC, job_id DESC`,
            {
                replacements: { jellyfinItemId, sourceName },
                type: QueryTypes.SELECT,
            }
        );
    }

    /**
     * The frame intervals actually covered for one video, merged.
     *
     * **Covered means a job reported covering it, never that a job asked to.**
     * A job submitted 0-60,000 that finished at 22,320 because the video ran out
     * covers 22,320 frames, and reading `spec.range` instead would call the
     * video done (#257).
     *
     * A job's coverage is `[spec.range.start_frame, max(completed_through_frame))`
     * across its attempts, and that is contiguous rather than a union of pieces:
     * a resumed lease starts at exactly where the last attempt stopped, so the
     * attempts of one job tile its range in order. Attempts carry no start frame
     * of their own, which is why this is computed per job.
     *
     * Merging is done here rather than in JavaScript because a long video split
     * into pieces is thousands of rows, and folding them in the database keeps
     * that out of the process.
     *
     * @async
     * @param {Object} params - Which video.
     * @param {string} [params.jellyfinItemId] - Jellyfin item id.
     * @param {string} [params.sourceName] - `video.source_name`, for a job that
     *   carried a bare url instead of an item id.
     * @param {number} [params.sessionId] - Narrow to one session. Omitted, every
     *   session's work over this video counts.
     * @returns {Promise<Array<{start_frame: number, end_frame: number, job_ids: Array<number>}>>}
     *   Merged covered intervals, ascending, half-open.
     */
    async coveredIntervals({ jellyfinItemId = null, sourceName = null, sessionId = null }) {
        // Islands and gaps. `runningMax` is the furthest any earlier job reached;
        // a job starting beyond it opens a new island, and the cumulative sum of
        // those breaks numbers the islands so they can be grouped.
        const rows = await this.db.sequelize.query(
            `WITH job_coverage AS (
                 SELECT j.id AS job_id,
                        (j.spec->'range'->>'start_frame')::int AS start_frame,
                        MAX(a.completed_through_frame)         AS end_frame
                   FROM gpu_jobs j
                   JOIN gpu_job_attempts a ON a.job_id = j.id
                  WHERE j.kind = 'inference'
                    AND a.completed_through_frame IS NOT NULL
                    AND (:jellyfinItemId::text IS NULL
                         OR j.spec->'video'->>'jellyfin_item_id' = :jellyfinItemId)
                    AND (:sourceName::text IS NULL
                         OR j.spec->'video'->>'source_name' = :sourceName)
                    AND (:sessionId::int IS NULL
                         OR (j.spec->'session'->>'session_id')::int = :sessionId)
                  GROUP BY j.id, start_frame
                 HAVING MAX(a.completed_through_frame) > (j.spec->'range'->>'start_frame')::int
             ),
             marked AS (
                 SELECT job_id, start_frame, end_frame,
                        CASE WHEN start_frame > MAX(end_frame) OVER (
                                 ORDER BY start_frame, end_frame
                                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                             ) THEN 1 ELSE 0 END AS opens_island
                   FROM job_coverage
             ),
             islands AS (
                 SELECT job_id, start_frame, end_frame,
                        SUM(opens_island) OVER (ORDER BY start_frame, end_frame) AS island
                   FROM marked
             )
             SELECT MIN(start_frame)::int        AS start_frame,
                    MAX(end_frame)::int          AS end_frame,
                    ARRAY_AGG(job_id ORDER BY job_id) AS job_ids
               FROM islands
              GROUP BY island
              ORDER BY start_frame`,
            {
                replacements: { jellyfinItemId, sourceName, sessionId },
                type: QueryTypes.SELECT,
            }
        );

        return rows.map((row) => ({
            start_frame: Number(row.start_frame),
            end_frame: Number(row.end_frame),
            job_ids: (row.job_ids || []).map(Number),
        }));
    }
}

module.exports = new GpuRepository();

/* The sort whitelist travels with the repository that applies it, so the
   service validates against the same list rather than a second copy of it. */
module.exports.JOB_SORT_COLUMNS = JOB_SORT_COLUMNS;
module.exports.BATCH_SORT_COLUMNS = BATCH_SORT_COLUMNS;
module.exports.RUN_SORT_COLUMNS = RUN_SORT_COLUMNS;
