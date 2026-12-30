/**
 * The numbers and vocabularies the GPU orchestration layer is built on.
 *
 * Gathered in one file because they are the parts most likely to be tuned, and
 * because a timeout written into three places drifts. The routes, the service and
 * the repository all read them from here.
 *
 * The migrations deliberately do **not** read them. A migration is a record of
 * what was done to a database on a particular day and has to keep saying the same
 * thing forever, so its check constraints spell their vocabularies out. If a
 * vocabulary changes here, the constraint has to change in a new migration too --
 * and the mismatch will show up as a database error rather than as silence.
 *
 * @fileoverview Timeouts, limits and state vocabularies for GPU orchestration.
 * @author Isaac Travers
 * @module config/gpu-orchestration
 */

'use strict';

const path = require('path');

/**
 * How often a worker is told to heartbeat, in seconds. Returned to the worker at
 * enrolment so the interval is the coordinator's to change, not each machine's.
 *
 * @constant
 * @type {number}
 */
const HEARTBEAT_SECONDS = 10;

/**
 * How long a lease lasts without a heartbeat, in seconds.
 *
 * Six missed heartbeats rather than one: a worker on a home connection will lose
 * a beat now and then, and taking its job away for that is worse than waiting.
 *
 * @constant
 * @type {number}
 */
const LEASE_SECONDS = 60;

/* No limit on how long one attempt may run (#390). A 24-hour cap here killed a
   training run that was finishing an epoch every two hours, and its replacement
   started from epoch 0. A run lasts as long as it keeps heartbeating. */

/**
 * Ceiling on a poll's `wait_seconds`, in seconds. A worker asking to wait longer
 * is held for this instead, so one request cannot occupy a connection
 * indefinitely.
 *
 * @constant
 * @type {number}
 */
const POLL_MAX_WAIT_SECONDS = 60;

/**
 * How long a worker may go unheard before the pool reports it `offline`, in
 * seconds.
 *
 * Derived from the poll ceiling above rather than from the heartbeat, because
 * the *idle* cadence is the slow one: a machine between jobs long-polls and only
 * touches `last_seen_at` when that poll returns, so it can legitimately be
 * quiet for a whole `POLL_MAX_WAIT_SECONDS`. A running machine beats every
 * `HEARTBEAT_SECONDS`, so this is eighteen missed heartbeats for it and three
 * missed polls for the other -- and a single threshold fits both because it is
 * sized for the slower one.
 *
 * Three rather than one for the reason `LEASE_SECONDS` is six: a worker on a
 * home connection loses a beat now and then, and flapping a row between
 * `online` and `offline` makes the pool view exactly as hard to read as leaving
 * a ghost in it.
 *
 * @constant
 * @type {number}
 */
const WORKER_OFFLINE_SECONDS = 3 * POLL_MAX_WAIT_SECONDS;

/**
 * How often a waiting poll looks again, in milliseconds.
 *
 * Repeated looking rather than `LISTEN`/`NOTIFY`: a job appears every few
 * minutes at most, half a second of latency on picking it up is irrelevant next
 * to a job that runs for an hour, and this needs no second channel between the
 * API and Postgres to go wrong.
 *
 * @constant
 * @type {number}
 */
const POLL_RETRY_INTERVAL_MS = 500;

/**
 * Body limit for the GPU route family.
 *
 * The API-wide default is body-parser's own 100 KB, which is generous for a
 * survey record and too small here: a batch of events carrying log lines, or a
 * job submission whose spec names a model and a reduction, both go past it. This
 * is raised for this family only rather than globally -- every other route is
 * still held to 100 KB.
 *
 * Large hand-offs do not come through here at all. They stream to the upload
 * route, which is mounted before any body parser.
 *
 * @constant
 * @type {string}
 */
const JSON_BODY_LIMIT = '2mb';

/**
 * Longest name a worker may be given, matching `gpu_workers.name`. Checked in
 * the service so an over-long name is a 400 rather than a database error
 * surfacing as a 500.
 *
 * @constant
 * @type {number}
 */
const MAX_WORKER_NAME_LENGTH = 255;

/**
 * Longest durable id a worker may enrol with, matching `gpu_workers.local_id`.
 * A uuid is 36 characters; the room above that is for a worker that identifies
 * itself some other way.
 *
 * @constant
 * @type {number}
 */
const MAX_WORKER_LOCAL_ID_LENGTH = 128;

/**
 * Longest name a job may be given, matching `gpu_jobs.name`. Checked in the
 * service for the same reason as a worker's: an over-long name should be a 400
 * rather than a database error surfacing as a 500.
 *
 * @constant
 * @type {number}
 */
const MAX_JOB_NAME_LENGTH = 255;

/**
 * How long a per-minute GPU reading is kept.
 *
 * `gpu_worker_samples` grows at one row per working machine per minute, which is
 * small and unbounded. Thirty days is what the dashboard's utilization chart can
 * look back over; past that the rows answer no question anybody asks, and the
 * pool read sweeps them.
 *
 * @constant
 * @type {number}
 */
const SAMPLE_RETENTION_DAYS = 30;

/**
 * How a worker's own log is taken and kept (#424).
 *
 * `KEEP_DAYS` and `KEEP_LINES` both apply, per machine: the first so that nothing is kept for
 * ever, the second so that a machine with a fault that logs all day cannot fill the database.
 * `MAX_BATCH` is the worker's own batch size, and `MAX_MESSAGE` leaves room for a traceback.
 *
 * @constant
 * @type {Object<string, *>}
 */
const WORKER_LOG = Object.freeze({
    KEEP_DAYS: 30,
    KEEP_LINES: 5000,
    MAX_BATCH: 200,
    MAX_MESSAGE: 8000,
    LEVELS: Object.freeze(['info', 'warning', 'error', 'critical']),
    PROBLEM_LEVELS: Object.freeze(['warning', 'error', 'critical']),
});

/**
 * Longest phase name a worker may report. Phase vocabularies belong to each job
 * type, so the coordinator bounds the string without closing the vocabulary.
 *
 * @constant
 * @type {number}
 */
const MAX_PROGRESS_PHASE_LENGTH = 64;

/**
 * Most events one batch may carry. A worker with more than this to say sends two
 * batches; `(attempt_id, seq)` makes that free.
 *
 * @constant
 * @type {number}
 */
const MAX_EVENTS_PER_BATCH = 500;

/**
 * Largest artifact one upload may carry, in bytes. Weights are hundreds of
 * megabytes and a long video's detections can be larger; this is a bound against
 * a mistake filling the disk rather than a statement about what is normal.
 *
 * @constant
 * @type {number}
 */
const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Directory the staged artifact bytes live in.
 *
 * On disk rather than in the database, the same arrangement as species pictures.
 * `storage/` is git-ignored, so nothing here becomes a repository file.
 *
 * **Configurable, for the reason `THUMBNAIL_STORAGE_DIR` is.** Five places assume an
 * artifact is on this machine in this checkout: the upload route writes here, the result
 * and check calls test for the bytes here, the ingest opens an observations file here, and
 * registering a trained model copies weights out of here. That holds while one API process
 * both receives uploads and ingests them, which is the deployment today -- and stops
 * holding the moment there are two, or storage moves off the checkout, which #120 records
 * as an unanswered deployment question. Unset, it is what it always was.
 *
 * @constant
 * @type {string}
 */
const ARTIFACT_DIRECTORY = process.env.ARTIFACT_STORAGE_DIR
    ? path.resolve(process.env.ARTIFACT_STORAGE_DIR)
    : path.join(__dirname, '..', 'storage', 'gpu-artifacts');

/**
 * What `artifacts.path` says for a staged artifact: this prefix and the hash,
 * relative to `storage/`. Relative, so nothing recorded depends on where the API
 * is deployed.
 *
 * @constant
 * @type {string}
 */
const ARTIFACT_PATH_PREFIX = 'gpu-artifacts';

/**
 * Where packaged dataset archives live.
 *
 * **Configurable, unlike the artifact directory beside it, and for the reason
 * `THUMBNAIL_STORAGE_DIR` is.** A dataset archive is paired with the `datasets` row that
 * names it: the row holds a path relative to this root, so a database and the archives it
 * points at are one unit. An API serving that database from a second checkout -- a
 * worktree, another machine, a testing database -- resolved this relative to its own tree,
 * found nothing, and answered 404. The worker then failed minutes into a job, at
 * `fetching_dataset`, which is a long way from the cause.
 *
 * Unset, it is what it always was, so nothing existing changes.
 *
 * @constant
 * @type {string}
 */
const DATASET_DIRECTORY = process.env.DATASET_STORAGE_DIR
    ? path.resolve(process.env.DATASET_STORAGE_DIR)
    : path.join(__dirname, '..', 'storage', 'datasets');

/**
 * The free disk a worker keeps by evicting cached datasets, when nobody set its own (#320).
 *
 * Settled with Isaac on 2026-10-31: 50 GB, adjustable per worker through
 * `gpu_workers.dataset_keep_free_bytes`. Decimal gigabytes, as a disk is sold.
 *
 * @constant
 * @type {number}
 */
const DEFAULT_DATASET_KEEP_FREE_BYTES = 50 * 1000 ** 3;

/**
 * What `datasets.archive_path` says, relative to the dataset directory's parent.
 *
 * @constant
 * @type {string}
 */
const DATASET_PATH_PREFIX = 'datasets';


/**
 * How MARP identifies itself to Jellyfin when it resolves a video for a lease.
 *
 * A constant rather than something read off the poll request: the coordinator is
 * the Jellyfin client here, not the worker. The worker never speaks to Jellyfin
 * and holds no media credential -- it is handed a URL it can open -- so
 * attributing the Jellyfin session to a machine that made no Jellyfin request
 * would make Jellyfin's own session view wrong.
 *
 * @constant
 * @type {Object}
 */
const MEDIA_CLIENT_IDENTITY = { name: 'MARP GPU coordinator' };

/**
 * Worker lifecycle states.
 *
 * @constant
 * @type {Array<string>}
 */
/* `draining` and `retired` since #319: drain finishes the running job and takes no more;
   retire takes no work and leaves the pool list, keeping its history and its token. */
const WORKER_STATES = ['online', 'offline', 'paused', 'draining', 'retired'];

/**
 * The states an operator sets, which a worker's own check-ins must not undo (#319).
 *
 * @constant
 * @type {string[]}
 */
const OPERATOR_WORKER_STATES = ['paused', 'draining', 'retired'];

/**
 * The attempts a retried job is given: the same budget a new one gets (#319).
 *
 * @constant
 * @type {number}
 */
const RETRY_ATTEMPTS = 3;

/**
 * What a job can be.
 *
 * @constant
 * @type {Array<string>}
 */
const JOB_KINDS = ['inference', 'tracking', 'training', 'diagnostic', 'dataset_build'];

/**
 * Job kinds a worker may lease.
 *
 * **`dataset_build` is a job that no GPU touches.** It gets a `gpu_jobs` row because what
 * a build needs is exactly what this table is -- a queue, a state machine, attempts,
 * progress, cancellation, and a row the Jobs screen can already draw -- but the API runs
 * it, not the pool. Settled by the human on 2026-10-20: *"it doesn't really make sense to
 * be streaming the video over to a worker and then to re-download the entire thing when it
 * can just be a background thread on the API."* Handing one to a worker would also give
 * that worker video access, which A8 deliberately took away.
 *
 * So `POST /gpu/poll` filters on this list rather than on `JOB_KINDS`. A kind absent from
 * here is invisible to the pool and is somebody else's to run.
 *
 * @constant
 * @type {Array<string>}
 */
const LEASABLE_JOB_KINDS = ['inference', 'tracking', 'training', 'diagnostic'];

/**
 * Job states.
 *
 * **`cancelled` and `interrupted` are not the same thing.** `cancelled` means a
 * human changed their mind and nothing is missing. `interrupted` means the job
 * stopped part-way and the frames it never reached are owed -- a volunteer
 * pausing, a worker stopping of its own accord.
 *
 * They were one word until #257, and the cost is job 14372: twelve thousand
 * frames processed, the rest never done, recorded as though nobody had wanted
 * them. Only `interrupted` is ever requeued automatically.
 *
 * @constant
 * @type {Array<string>}
 */
const JOB_STATES = ['queued', 'leased', 'succeeded', 'failed', 'cancelled', 'interrupted', 'expired'];

/**
 * Job kinds whose results become observations in the annotation record.
 *
 * A `training` job produces weights and a `diagnostic` job produces a number;
 * neither has a session to write into, so neither is ingested.
 *
 * @constant
 * @type {Array<string>}
 */
const INGESTIBLE_JOB_KINDS = ['inference', 'tracking'];

/**
 * Survey conventions the worker's `pick_observation_time` actually branches on.
 *
 * It is `params.data_type` that decides **which frame of a track an observation
 * is recorded at**, and the two rules are survey conventions rather than
 * geometry: a fish is counted when its centre crosses near the bottom of frame,
 * an invertebrate when it enters the bottom-centre trapezoid. So this is not a
 * tuning parameter, it is which discipline's counting rule applies.
 *
 * **A value outside this list fails silently and badly.**
 * `pick_observation_time` matches `("Fish", "GULF_Fish")` or
 * `("Invert", "GULF_Inverts")` and returns nothing otherwise, at which point
 * `build_observation` falls back to the track's first frame -- a third
 * convention nobody chose, with no error anywhere. Hence the list is checked
 * here, before a job is queued, rather than trusted.
 *
 * These are `sessions.type` values, deliberately: the mapping is the identity,
 * which is presumably why nobody noticed the parameter was being defaulted.
 *
 * @constant
 * @type {Array<string>}
 */
const ENGINE_DATA_TYPES = ['Fish', 'GULF_Fish', 'Invert', 'GULF_Inverts'];

/**
 * A habitat model's `ml_models.model_type` (#287, settled 2026-11-10): a multi-label substrate
 * classifier, its own kind so no species check or picker mistakes it for a species model.
 *
 * @constant
 * @type {string}
 */
const HABITAT_MODEL_TYPE = 'habitat';

/**
 * The worker engine that runs a habitat model over video, and the only one that may (#287).
 * A habitat model given to the species engine, or another model to this one, is refused at
 * submission.
 *
 * @constant
 * @type {string}
 */
const HABITAT_ENGINE = 'marp_habitat';

/**
 * The worker engine that trains a habitat model, and the only one that may (#287). It takes a
 * habitat dataset and a habitat starting model; the species trainer takes neither.
 *
 * @constant
 * @type {string}
 */
const HABITAT_TRAINING_ENGINE = 'marp_habitat_training';

/**
 * The rule a habitat run turns its frame scores into stretches by (#287), the worker's
 * `habitat_stretches` version 1.
 *
 * @constant
 * @type {{name: string, version: string}}
 */
const HABITAT_REDUCTION = Object.freeze({ name: 'habitat_stretches', version: '1' });

/**
 * The session type a habitat run writes (#287), whose species list holds the substrates.
 *
 * @constant
 * @type {string}
 */
const HABITAT_SESSION_TYPE = 'Habitat';



/**
 * Job states that cannot change again. A cancel or a claim against one of these
 * is refused rather than applied.
 *
 * @constant
 * @type {Array<string>}
 */
const TERMINAL_JOB_STATES = ['succeeded', 'failed', 'cancelled', 'interrupted', 'expired'];

/**
 * Attempt states.
 *
 * @constant
 * @type {Array<string>}
 */
const ATTEMPT_STATES = [
    'assigned', 'preparing', 'running', 'uploading',
    'succeeded', 'failed', 'cancelled', 'preempted', 'abandoned', 'yielded',
];

/**
 * Attempt states a lease is still live in. Everything else is terminal and only
 * the coordinator writes it.
 *
 * @constant
 * @type {Array<string>}
 */
const LIVE_ATTEMPT_STATES = ['assigned', 'preparing', 'running', 'uploading'];

/**
 * The states a worker may report for itself in a heartbeat. Terminal states are
 * absent on purpose: a worker cannot declare itself succeeded, because the
 * coordinator's row is the truth. It reports a terminal outcome through the
 * result route, and the coordinator decides what that means.
 *
 * @constant
 * @type {Array<string>}
 */
const REPORTABLE_ATTEMPT_STATES = ['preparing', 'running', 'uploading'];

/**
 * Event kinds. `note` is the coordinator's own; a worker sends `metric`, `log`,
 * `settings` -- its report of the inference settings it applied (#232) -- or
 * `artifact`, saying a file it handed over mid-run has landed (#391).
 *
 * @constant
 * @type {Array<string>}
 */
const EVENT_KINDS = ['metric', 'log', 'note', 'settings', 'artifact'];

/**
 * The kinds a worker may send. `note` is absent on purpose: it is the
 * coordinator's own kind, used for recording why a lease was taken away, and a
 * worker able to write one could muddy that record.
 *
 * @constant
 * @type {Array<string>}
 */
const WORKER_EVENT_KINDS = ['metric', 'log', 'settings', 'artifact'];

/**
 * The artifact roles a worker records mid-run with an `artifact` event (#391), and how
 * many of each are kept. Older rows of a role rotate out as new ones are recorded.
 *
 * `resume` is `last.pt` with its optimizer, kept per job: only the newest is ever handed
 * out, and the one before it is the fallback while the newest is still being written.
 * `epoch_weights` is a weights-only copy of each epoch, kept per training run, plus the
 * suggested epoch and any epoch registered as a model.
 *
 * @constant
 * @type {Object<string, number>}
 */
const ROTATED_ARTIFACT_KEEP = Object.freeze({ resume: 2, epoch_weights: 20 });

/**
 * How a recorded setting's value is stored, one value column each on
 * `gpu_attempt_settings`. Matches the table's check constraint.
 *
 * @constant
 * @type {Array<string>}
 */
const SETTING_VALUE_TYPES = ['real', 'int', 'bool', 'text'];

/**
 * Where a recorded setting's value came from: the job spec, a default, an engine
 * constant no job can set, or the engine resolving it at startup. Matches the
 * table's check constraint.
 *
 * **`resolved` is the one that arrives late and wins.** Ultralytics turns
 * `optimizer: auto` into an optimizer, a learning rate and a momentum inside
 * `build_optimizer` and never writes them back, so the only honest reading is off the
 * live optimizer once it exists -- which is after the settings report that goes out
 * before the model is loaded. A second report carries them, and `recordAttemptSettings`
 * merges entries marked this way over what is already stored.
 *
 * **`worker` is the one nobody chose.** The card a run got, the slot it sat in and
 * the revision of the training script are facts about the machine, not settings with
 * a requested value to disagree with -- a job may ask for a device, but what it gets
 * is whatever the worker resolves that to against the hardware it actually has. It is
 * first-wins like the rest: the card does not change mid-run, so nothing later revises
 * it, and only `resolved` replaces.
 *
 * **This list is a gate, not a label.** A source not named here fails validation and
 * the request is refused -- and a settings report travels in an event batch beside
 * metrics and logs, so an unrecognised source costs the epochs that shared the POST
 * rather than just the setting. Widening it is a migration as well as a line here.
 *
 * @constant
 * @type {Array<string>}
 */
const SETTING_SOURCES = ['job', 'default', 'engine', 'resolved', 'worker'];

/**
 * What a worker may report as the outcome of an attempt.
 *
 * `yielded` is a stop, not a cancel, and the distinction earns its place: the
 * operator pressed stop, the frames already processed are real and are kept, and
 * the rest of the range goes back to the pool for somebody else to finish.
 * `cancelled` means the opposite -- called off, with nothing to keep -- so
 * overloading it would make the ingest condition depend on whether a frame
 * number happened to be null rather than on what actually happened.
 *
 * @constant
 * @type {Array<string>}
 */
const RESULT_OUTCOMES = ['succeeded', 'failed', 'cancelled', 'yielded'];

/**
 * What a heartbeat can answer.
 *
 * This is the only channel by which MARP tells a worker to do anything, which is
 * what keeps push unrepresentable: there is no route from MARP to a worker, so
 * control has to travel back along a request the worker itself made.
 *
 * @constant
 * @type {Array<string>}
 */
/* `yield` since #319: hand the attempt back now, with its resume point and without using
   an attempt -- what Pause now asks of a running job. */
const CONTROL_ACTIONS = ['continue', 'cancel', 'pause', 'abandon', 'yield'];

module.exports = {
    HEARTBEAT_SECONDS,
    LEASE_SECONDS,
    POLL_MAX_WAIT_SECONDS,
    WORKER_OFFLINE_SECONDS,
    POLL_RETRY_INTERVAL_MS,
    JSON_BODY_LIMIT,
    MAX_WORKER_NAME_LENGTH,
    MAX_JOB_NAME_LENGTH,
    SAMPLE_RETENTION_DAYS,
    WORKER_LOG,
    MAX_WORKER_LOCAL_ID_LENGTH,
    MAX_PROGRESS_PHASE_LENGTH,
    MAX_EVENTS_PER_BATCH,
    MAX_ARTIFACT_BYTES,
    ARTIFACT_DIRECTORY,
    ARTIFACT_PATH_PREFIX,
    DATASET_DIRECTORY,
    DATASET_PATH_PREFIX,
    DEFAULT_DATASET_KEEP_FREE_BYTES,
    MEDIA_CLIENT_IDENTITY,
    WORKER_STATES,
    OPERATOR_WORKER_STATES,
    RETRY_ATTEMPTS,
    JOB_KINDS,
    LEASABLE_JOB_KINDS,
    INGESTIBLE_JOB_KINDS,
    ENGINE_DATA_TYPES,
    HABITAT_MODEL_TYPE,
    HABITAT_ENGINE,
    HABITAT_TRAINING_ENGINE,
    HABITAT_REDUCTION,
    HABITAT_SESSION_TYPE,
    JOB_STATES,
    TERMINAL_JOB_STATES,
    ATTEMPT_STATES,
    LIVE_ATTEMPT_STATES,
    REPORTABLE_ATTEMPT_STATES,
    EVENT_KINDS,
    WORKER_EVENT_KINDS,
    ROTATED_ARTIFACT_KEEP,
    SETTING_VALUE_TYPES,
    SETTING_SOURCES,
    RESULT_OUTCOMES,
    CONTROL_ACTIONS,
};
