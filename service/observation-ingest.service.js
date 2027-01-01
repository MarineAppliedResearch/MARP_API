/**
 * Turning a finished GPU job's result file into observations.
 *
 * This is the one place in MARP where machine output becomes annotation, and the
 * whole point of it is that afterwards there is nothing machine-shaped left: an
 * ingested row is an `observations` row with `keyframes`, in the shape the
 * annotation GUI writes, so the mosaic reviewer and every existing report read it
 * without a translation step. What marks it as machine work is provenance --
 * `ml_model_id`, `gpu_job_id` and `confidence` -- not a different shape.
 *
 * **Four rules, and each of them is a decision that was made rather than a
 * detail.**
 *
 * 1. *The worker sends a name and MARP resolves the species.* The class index
 *    never leaves the worker: it loads the model, so it holds the model's own
 *    index-to-name mapping and writes the name. It sends no `taxserial` and no
 *    `species_id` because it knows nothing about MARP. Where a name matches more
 *    than one species row, the model's own trained-species list settles it --
 *    `model_species` is a record of what a model was trained with, and is read
 *    here in that sense and no other. **An unresolvable or ambiguous name fails
 *    the whole ingest**, because a skipped observation is a silently lost animal
 *    and a guessed species is a corrupted record.
 * 2. *The session's `type` is checked against the model, not trusted.* An inverts
 *    model writing into a `Fish` session is wrong in a way nothing downstream
 *    would ever complain about, so it is refused here.
 * 3. *The timecode columns are derived from `observation_frame`, not copied.* The
 *    worker's `mediaPosition` text is a millisecond short wherever the float
 *    arithmetic truncates -- three of six observations in job 1256's real result
 *    file -- and carries three fractional digits where the column holds .NET
 *    `TimeSpan` text with seven. Copied in, `deriveFrame` would then disagree
 *    with the worker's own `frame`, `classifyRow` would report the derived
 *    columns as unreproducible, and a timecode resync would skip exactly the rows
 *    a machine produced. Derived at 25 fps everything agrees -- and R8's check
 *    against the worker's own `tc` and `frame` is the only available signal that
 *    the video was not 25 fps.
 * 4. *Nothing is repaired on the way through.* `Fragile pink urchin`'s taxserial
 *    really is 100 where its neighbours are six digits, and a keyframe box wider
 *    than 1.0 is what the reduction produced. Both are written as they stand.
 *
 * @fileoverview Parsing a GPU job's observation artifact into the annotation record.
 * @author Isaac Travers
 * @module service/observation-ingest
 */

'use strict';

const storedFiles = require('./stored-files');

const ingestRepository = require('../repository/observation-ingest.repository');
const jellyfinRepository = require('../repository/jellyfin.repository');
const logger = require('../logger/api.logger');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const {
    INGESTIBLE_JOB_KINDS,
    ENGINE_DATA_TYPES,
    HABITAT_ENGINE,
} = require('../config/gpu-orchestration');
const { speciesListForSessionType } = require('../db/species-lists');
const {
    ASSUMED_FPS,
    formatTimeSpan,
    deriveTc,
    deriveFrame,
} = require('../db/timecode');
const videoClockService = require('./video-clock.service');
const { clockAt } = require('./video-clock.service');

/**
 * The artifact role that holds reduced observations.
 *
 * @constant
 * @type {string}
 */
const OBSERVATIONS_ROLE = 'observations';

/**
 * The artifact role a habitat run publishes its stretches under (#287): one JSON line per
 * stretch, which the ingest writes as a habitat observation with an end time. The frame scores
 * travel beside it as `habitat_scores` and are kept, not ingested.
 *
 * @constant
 * @type {string}
 */
const HABITAT_STRETCHES_ROLE = 'habitat_stretches';

/**
 * Refuse an ingest because the data does not make sense.
 *
 * 409 rather than 400: the request was well formed and it is the recorded data
 * that cannot be reconciled, which is also what makes it worth retrying after
 * somebody fixes the species list or the session.
 *
 * @param {string} message - What could not be reconciled, and against what.
 * @returns {void}
 * @throws {ApiError} Always.
 */
function unreconcilable(message) {
    throw new ApiError(409, ERROR_CODES.CONFLICT, message);
}

/**
 * Refuse an ingest because the request itself is wrong.
 *
 * @param {string} message - What is wrong with it.
 * @returns {void}
 * @throws {ApiError} Always.
 */
function invalid(message) {
    throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);
}


/**
 * Whether a video's average frame rate says its timestamps jump (#231).
 *
 * An average below the nominal rate means time passed with no frames in it. The
 * tolerance allows for a nominal rate Jellyfin rounds, such as 29.97 for 30000/1001.
 *
 * @param {number} average - Jellyfin's `AverageFrameRate`.
 * @param {number} nominal - Jellyfin's `RealFrameRate`.
 * @returns {boolean} True when the two differ by more than 0.05%.
 */
function hasTimestampGap(average, nominal) {
    return Math.abs(average - nominal) / nominal > 0.0005;
}

/**
 * Refuse a result line that is not a reduced observation. Per-frame detection dumps share the
 * role, and a run from a superseded engine produced files of `{frame, detections}` lines.
 * Refused rather than skipped: a file in the wrong shape means nobody knows what was ingested.
 *
 * @param {Object} job
 * @param {Object} row
 * @param {number} index - Its line, for the message.
 * @throws {ApiError} 409.
 */
function checkObservationRow(job, row, index) {
    if (!row || typeof row !== 'object' || typeof row.comname !== 'string') {
        unreconcilable(
            `Job ${job.id}'s result file line ${index + 1} is not a reduced observation: `
            + 'it carries no comname. A per-frame detection dump cannot be ingested as observations.'
        );
    }
}

/**
 * Refuse a habitat line that is not a stretch (#287).
 *
 * @param {Object} job
 * @param {Object} row
 * @param {number} index - Its line, for the message.
 * @throws {ApiError} 409.
 */
function checkHabitatRow(job, row, index) {
    const whole = (v) => Number.isInteger(v) && v >= 0;
    if (!row || typeof row.substrate !== 'string' || !whole(row.start_ms) || !whole(row.end_ms)
        || row.end_ms <= row.start_ms || !whole(row.start_frame) || !whole(row.end_frame)) {
        unreconcilable(`Job ${job.id}'s stretch on line ${index + 1} is not a stretch: it needs a substrate, `
            + 'whole start_ms < end_ms and whole start_frame and end_frame.');
    }
}

/**
 * Which of its attempt's results a line is (#393), or null when the line cannot say.
 *
 * @param {Object} row - A result line.
 * @param {boolean} habitat
 * @returns {string|null}
 */
function rowKey(row, habitat) {
    if (habitat) return `stretch:${row.substrate}:${row.start_frame}`.slice(0, 96);
    return Number.isInteger(row.track_id) ? `track:${row.track_id}` : null;
}

/**
 * Application behaviour for turning a job's result into observations.
 *
 * @class ObservationIngestService
 */
class ObservationIngestService {

    /**
     * Ingest one job's observations.
     *
     * Idempotent: a job whose observations are already present is reported as
     * such and nothing is written. **Re-running inference over the same range is
     * a different job and therefore a different set of observations** -- it does
     * not replace or merge the earlier model's results, because comparing two
     * models depends on both surviving.
     *
     * @async
     * @param {Object} job - The `gpu_jobs` row, as the repository returns it.
     * @returns {Promise<Object>} What was written, and what it resolved to.
     * @throws {ApiError} 400 when the job cannot be ingested at all, 409 when its
     * result cannot be reconciled with the species catalogue or the session.
     */
    async ingestJob(job) {
        if (!job) {
            throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'There is no such GPU job.');
        }

        if (!INGESTIBLE_JOB_KINDS.includes(job.kind)) {
            invalid(
                `A ${job.kind} job produces no observations. Only ${INGESTIBLE_JOB_KINDS.join(' and ')} jobs do.`
            );
        }

        // **A named attempt carries its own result, whatever the job is.**
        //
        // This used to require the job to have succeeded, which was right while
        // a job had exactly one result: anything else genuinely had nothing to
        // read. A job an operator stopped is back to `queued` with its
        // remaining range, and the attempt that stopped still produced real
        // observations for the frames it did -- so refusing on the job's state
        // threw away the work this whole feature exists to keep, and reported
        // it as a failure to ingest rather than as a refusal.
        //
        // Without an attempt the old rule stands: the manual re-ingest route
        // reads whatever the job published, and a job that has not finished has
        // not published anything.
        if (!job.attempt_id && job.state !== 'succeeded') {
            invalid(
                `Job ${job.id} is ${job.state}. Observations are ingested from a job that succeeded, `
                + 'because anything else has no published result to read.'
            );
        }

        const spec = job.spec || {};
        const session = this.validateSpecSession(spec.session);

        if (!session) {
            invalid(
                `Job ${job.id} names no session in its spec, so its observations have nowhere to go. `
                + 'Add spec.session -- either {session_id} or {project_id, dive, line, type} -- and run the job again.'
            );
        }

        const mlModelId = this.validateSpecModel(spec.model);

        // The check outside the write transaction is the cheap one; the write
        // takes it again under the advisory lock, where it actually holds.
        //
        // **Skipped when an attempt is named.** A stopped job is finished by
        // several attempts in sequence and each brings its own observations, so
        // asking "does this job already have any" would see the first
        // attempt's rows and refuse every one after it. `gpu_job_attempts.
        // ingested_at`, claimed by the caller, is the guard there.
        if (job.attempt_id === undefined || job.attempt_id === null) {
            const already = await ingestRepository.countObservationsForJob(job.id);

            if (already > 0) {
                return {
                    job_id: job.id,
                    ingested: false,
                    already_ingested: already,
                    observations: 0,
                    keyframes: 0,
                };
            }
        }

        // A habitat run (#287) publishes stretches rather than tracked observations.
        const habitat = spec.engine === HABITAT_ENGINE;
        const rows = habitat ? await this.readHabitatArtifact(job) : await this.readObservationArtifact(job);

        const { model, sessionRow, frameRate } = await this.prepare(job, session, mlModelId);
        const built = await this.buildRows(rows, habitat, { job, model, sessionRow, frameRate });

        const written = await ingestRepository.writeJobObservations({
            jobId: job.id,
            attemptId: job.attempt_id,
            sessionId: sessionRow.session_id,
            projectId: sessionRow.project_id,
            sessionType: sessionRow.type,
            observations: built,
        });

        return {
            job_id: job.id,
            ingested: written.already_ingested === 0,
            already_ingested: written.already_ingested,
            already_held: written.already_held || 0,
            session_id: sessionRow.session_id,
            session_created: Boolean(sessionRow.created),
            ml_model_id: model.id,
            observations: written.observations,
            keyframes: written.keyframes,
            observation_ids: written.observation_ids,
            frame_rate: frameRate.fps,
            frame_rate_source: frameRate.source,
        };
    }

    /**
     * What every row of a job is built against: its model, its session, its video's rate.
     *
     * @async
     * @param {Object} job
     * @param {Object} session - The spec's session, validated.
     * @param {number} mlModelId
     * @returns {Promise<{model: Object, sessionRow: Object, frameRate: Object}>}
     * @throws {ApiError} 409 when the model is not registered or the session does not fit it.
     */
    async prepare(job, session, mlModelId) {
        const model = await ingestRepository.getModel(mlModelId);

        if (!model) {
            unreconcilable(
                `Job ${job.id} names model ${mlModelId}, which is not in the model registry.`
            );
        }

        const sessionRow = await this.resolveSession(session, job);

        await this.checkSessionTypeAgainstModel(sessionRow, model);

        // Once per job: every line of a job comes from one video (#231).
        const frameRate = await this.frameRateForSpec(job.spec || {}, job);
        return { model, sessionRow, frameRate };
    }

    /**
     * Build rows ready to write, each with the key that says which of its attempt's
     * results it is (#393): `track:<id>` for a species track, `stretch:<substrate>:<start
     * frame>` for a habitat stretch. A row from a worker that sends no track id has none,
     * and is written as it always was.
     *
     * @async
     * @param {Array<Object>} rows - Result lines, checked.
     * @param {boolean} habitat
     * @param {Object} context - `{job, model, sessionRow, frameRate}`, and the species and
     *     clocks already looked up, when the caller keeps them.
     * @returns {Promise<Array<Object>>} `{row, keyframes}` each.
     */
    async buildRows(rows, habitat, context) {
        const shared = { speciesByName: new Map(), clocks: new Map(), ...context };
        const built = [];
        for (let index = 0; index < rows.length; index += 1) {
            const build = habitat ? this.buildHabitatObservation : this.buildObservation;
            const one = await build.call(this, rows[index], index, shared);
            one.row.gpu_row_key = rowKey(rows[index], habitat);
            built.push(one);
        }
        return built;
    }

    /**
     * Write the observations a running attempt has found so far (#393), as the end-of-piece
     * ingest would write them, skipping any the attempt already wrote. The results file still
     * comes at the end and adds only what is missing.
     *
     * @async
     * @param {Object} job - The `gpu_jobs` row, with `attempt_id`.
     * @param {Array<Object>} rows - Result lines as the worker writes them to its file.
     * @param {Object} cache - Kept by the caller per attempt, so the model, session and video
     *     are looked up once rather than every second.
     * @param {Object} live - `{workerId, leaseEpoch, throughFrame}`: the lease is checked where the
     *     rows are written, and the attempt's live_through_frame moves with them.
     * @returns {Promise<{observation_ids: Array<number>, already_held: number, refused: (string|undefined)}>}
     * @throws {ApiError} 400 or 409, as the end-of-piece ingest would refuse the same rows.
     */
    async ingestLive(job, rows, cache, live) {
        const spec = job.spec || {};
        const habitat = spec.engine === HABITAT_ENGINE;
        rows.forEach((row, index) => (habitat ? checkHabitatRow : checkObservationRow)(job, row, index));
        if (!cache.prepared) {
            const session = this.validateSpecSession(spec.session);
            if (!session) invalid(`Job ${job.id} names no session in its spec, so its observations have nowhere to go.`);
            cache.prepared = await this.prepare(job, session, this.validateSpecModel(spec.model));
            cache.speciesByName = new Map();
            cache.clocks = new Map();
        }
        const { model, sessionRow, frameRate } = cache.prepared;
        const built = await this.buildRows(rows, habitat,
            { job, model, sessionRow, frameRate, speciesByName: cache.speciesByName, clocks: cache.clocks });
        const written = await ingestRepository.writeJobObservations({
            jobId: job.id,
            attemptId: job.attempt_id,
            sessionId: sessionRow.session_id,
            projectId: sessionRow.project_id,
            sessionType: sessionRow.type,
            observations: built,
            live,
        });
        if (!habitat) await this.storeWorkerTiles(job, rows);
        return { observation_ids: written.observation_ids, already_held: written.already_held || 0, refused: written.refused };
    }

    /**
     * Keep the tiles a worker cut for its live rows, as their pictures (#443).
     *
     * The worker had the video decoded, so MARP does not open it again. A row whose
     * picture is already made -- a resent report -- is left alone, and a tile that fails
     * its checks is logged and left to MARP's own queue, which still has the row queued.
     *
     * @async
     * @param {Object} job - The `gpu_jobs` row, with `attempt_id`.
     * @param {Array<Object>} rows - The live rows, some carrying `thumbnail`.
     * @returns {Promise<number>} How many tiles were kept.
     */
    async storeWorkerTiles(job, rows) {
        const tiled = new Map();
        for (const row of rows) {
            const key = rowKey(row, false);
            if (key && row.thumbnail) tiled.set(key, row.thumbnail);
        }
        if (!tiled.size) return 0;
        // Required here rather than at the top: the picture service is heavy, and most
        // callers of this module never reach a live row.
        const { recordWorkerTile } = require('./thumbnail-extraction.service');
        let kept = 0;
        for (const found of await ingestRepository.liveRowPictures(job.attempt_id, [...tiled.keys()])) {
            if (found.status === 'ready') continue;
            try {
                if (await recordWorkerTile(found.id, tiled.get(found.key), found.subset)) kept += 1;
            } catch (error) {
                logger.info(`job ${job.id}: observation ${found.id}'s tile from the worker was not kept (${error.message}); MARP will cut it.`);
            }
        }
        return kept;
    }

    /**
     * The frame rate a job's video runs at, for deriving its timecodes (#231).
     *
     * **Jellyfin's `RealFrameRate`, the nominal rate.** A frame number is playback
     * time times the nominal rate, so that is the rate that turns one back into a
     * time. The average is not a rate the video runs at: on `20260611_161158_Fwd`
     * it reads 24.946 because the timestamps jump 2.4 s after the twelfth frame,
     * and the video is 25 fps on either side of the jump.
     *
     * **`gapped` when the average is below the nominal rate.** That is a jump in
     * the timestamps, and a worker that numbers frames by counting them numbers
     * every frame after it early. `ingestJob` stores such a result and logs it,
     * unless it says its frames are on the playback clock.
     *
     * **25 when no rate can be read**, which is what every ingest did before --
     * a bare `video.url`, Jellyfin unreachable, or no rate reported. It is safe
     * because `deriveTimecodes` checks every line against the worker's own
     * report: at 25 a 25 fps video still ingests, and any other is refused as
     * it always was, never stored wrong.
     *
     * @async
     * @param {Object} spec - The job's spec.
     * @param {Object} job - The job, for the log line.
     * @returns {Promise<{fps: number, source: string, gapped: boolean}>} The rate,
     *   where it came from, and whether the video's timestamps jump.
     */
    async frameRateForSpec(spec, job) {
        const itemId = spec.video && spec.video.jellyfin_item_id;

        if (!itemId) {
            return { fps: ASSUMED_FPS, source: 'assumed: the job names no Jellyfin item', gapped: false };
        }

        let reported = null;
        let reason;

        try {
            reported = await jellyfinRepository.getVideoFrameRate(itemId);
        } catch (error) {
            reason = `Jellyfin could not be read: ${error.message}`;
        }

        if (reported && reported.realFrameRate) {
            const average = reported.averageFrameRate;

            return {
                fps: reported.realFrameRate,
                source: 'jellyfin RealFrameRate',
                gapped: Boolean(average) && hasTimestampGap(average, reported.realFrameRate),
            };
        }

        reason = reason || 'Jellyfin reported no RealFrameRate for the video';
        logger.info(
            `job ${job.id}: ${reason}; deriving timecodes at the assumed ${ASSUMED_FPS} fps. `
            + 'A video at any other rate will be refused by the consistency check, not stored wrong.'
        );

        return { fps: ASSUMED_FPS, source: `assumed: ${reason}`, gapped: false };
    }

    /**
     * Read and parse the job's observation artifact.
     *
     * **A zero-byte file is a valid outcome**, not an error: the job ran and
     * detected nothing. One of the real result files on disk is exactly that --
     * the sha256 of nothing -- and treating it as a failure would make "found no
     * animals" indistinguishable from "broke".
     *
     * @param {Object} job - The job row, for its id in messages.
     * @returns {Promise<Array<Object>>} One parsed observation per line, in file order.
     * @throws {ApiError} 409 when the artifact is missing or a line is not a
     * reduced observation.
     */
    async readObservationArtifact(job) {
        const artifact = job.artifacts
            ? job.artifacts.find((row) => row.artifact_type === OBSERVATIONS_ROLE)
            : null;

        if (!artifact) {
            unreconcilable(
                `Job ${job.id} succeeded but has no ${OBSERVATIONS_ROLE} artifact, so there is nothing to read.`
            );
        }

        const bytes = await storedFiles.read('gpu-files', artifact.hash);

        if (!bytes) {
            unreconcilable(
                `Job ${job.id}'s ${OBSERVATIONS_ROLE} artifact ${artifact.hash} is recorded but its bytes are not in storage.`
            );
        }

        const text = bytes.toString('utf8');
        const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');

        return lines.map((line, index) => {
            let row;

            try {
                row = JSON.parse(line);
            } catch (error) {
                unreconcilable(
                    `Job ${job.id}'s result file is not readable: line ${index + 1} is not JSON.`
                );
            }

            checkObservationRow(job, row, index);
            return row;
        });
    }

    /**
     * Read and parse a habitat run's stretches (#287): `habitat_stretches`, one JSON line per
     * stretch, `{substrate, start_ms, end_ms, start_frame, end_frame, confidence, video_source,
     * jellyfin_item_id}`. An empty file is a run that found no stretch, which is valid.
     *
     * @param {Object} job - The job row, with its artifacts.
     * @returns {Promise<Array<Object>>} One stretch per line, in file order.
     * @throws {ApiError} 409 when the artifact is missing or a line is not a stretch.
     */
    async readHabitatArtifact(job) {
        const artifact = job.artifacts
            ? job.artifacts.find((row) => row.artifact_type === HABITAT_STRETCHES_ROLE)
            : null;

        if (!artifact) {
            unreconcilable(`Job ${job.id} is a habitat run with no ${HABITAT_STRETCHES_ROLE} artifact, so there is nothing to read.`);
        }

        const bytes = await storedFiles.read('gpu-files', artifact.hash);
        if (!bytes) {
            unreconcilable(`Job ${job.id}'s ${HABITAT_STRETCHES_ROLE} artifact ${artifact.hash} is recorded but its bytes are not in storage.`);
        }

        const lines = bytes.toString('utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '');
        return lines.map((line, index) => {
            let row;
            try {
                row = JSON.parse(line);
            } catch (error) {
                unreconcilable(`Job ${job.id}'s stretches are not readable: line ${index + 1} is not JSON.`);
            }
            checkHabitatRow(job, row, index);
            return row;
        });
    }

    /**
     * Build one habitat observation and its two keyframes from one stretch (#287).
     *
     * As an annotator records a habitat stretch: the substrate, `tc` and `etc` on the clock --
     * the video's clock where it is set (#76), its position otherwise -- the positions, the
     * video, and the model's confidence. Its start and end keyframes carry the crop the model
     * looked at, as the model's decision rules state it, so the Mosaic cuts its picture from
     * the same patch.
     *
     * @async
     * @param {Object} row - One stretch.
     * @param {number} index - Its line, for messages.
     * @param {Object} context - As `buildObservation` takes it.
     * @returns {Promise<Object>} `{row, keyframes}` ready to write.
     * @throws {ApiError} 409 when the stretch cannot be reconciled.
     */
    async buildHabitatObservation(row, index, { job, model, speciesByName, frameRate, clocks = new Map() }) {
        const where = `line ${index + 1} of job ${job.id}'s stretches`;
        const species = await this.resolveSpecies(row.substrate, model, speciesByName);
        const confidence = this.readConfidence(row, where);
        const fps = frameRate ? frameRate.fps : ASSUMED_FPS;
        const videoSource = typeof row.video_source === 'string' ? row.video_source : null;

        // Positions in the video, then the clock where the video has one.
        const mediaMs = row.start_ms;
        const lengthMs = row.end_ms - row.start_ms;
        const start = await this.clockFor(videoSource, clocks);
        const timed = start ? clockAt(start, mediaMs) : { actualMs: mediaMs, observedAt: null };

        const crop = (model.decision_rules && model.decision_rules.crop) || null;
        if (!crop) {
            unreconcilable(`Model ${model.id} has no crop in its decision rules, so ${where} cannot be given a box.`);
        }
        const box = {
            x: (crop.x0 + crop.x1) / 2, y: (crop.y0 + crop.y1) / 2,
            width: crop.x1 - crop.x0, height: crop.y1 - crop.y0,
        };
        const keyframe = (type, framenum) => ({
            subset: '1', comname: species.comname, type, framenum, ...box, confidence: null,
        });

        return {
            row: {
                user_id: job.created_by === undefined ? null : job.created_by,
                tc: deriveTc(timed.actualMs),
                etc: deriveTc(timed.actualMs + lengthMs),
                frame: deriveFrame(timed.actualMs, fps),
                taxserial: species.taxserial,
                species_id: species.id,
                comname: species.comname,
                count: 1,
                video_source: videoSource,
                videoLocation: videoSource,
                mediaPosition: formatTimeSpan(mediaMs),
                actualPosition: formatTimeSpan(timed.actualMs),
                confidence,
                ml_model_id: model.id,
                jellyfin_item_id: typeof row.jellyfin_item_id === 'string' ? row.jellyfin_item_id : null,
                observed_at: timed.observedAt,
            },
            keyframes: [keyframe('start', row.start_frame), keyframe('end', row.end_frame)],
        };
    }

    /**
     * Validate `spec.session`, which says where a job's observations go.
     *
     * **Exactly one form.** `{session_id}` names a session that exists;
     * `{project_id, dive, line, type}` carries enough for one to be found or
     * created. Both together is refused rather than one silently winning, the
     * same way `spec.video` refuses an item id and a url together.
     *
     * The submitter owns this. Project, dive and line are human decisions and are
     * not recoverable from a video and a frame range, so the coordinator does not
     * invent scientific groupings.
     *
     * @param {*} session - `spec.session` as submitted, or absent.
     * @returns {Object|null} The validated form, or null when there is none.
     * @throws {ApiError} 400 when it is present and malformed.
     */
    validateSpecSession(session) {
        if (session === undefined || session === null) {
            return null;
        }

        if (typeof session !== 'object' || Array.isArray(session)) {
            invalid('spec.session must be an object.');
        }

        const hasId = session.session_id !== undefined && session.session_id !== null;
        const named = ['project_id', 'dive', 'line', 'type']
            .filter((field) => session[field] !== undefined && session[field] !== null);

        if (hasId && named.length > 0) {
            invalid(
                'spec.session must carry either session_id or all of project_id, dive, line and type, '
                + `not both. It carried session_id and ${named.join(', ')}.`
            );
        }

        if (hasId) {
            if (!Number.isInteger(Number(session.session_id)) || Number(session.session_id) < 1) {
                invalid('spec.session.session_id must be a positive integer.');
            }

            return { session_id: Number(session.session_id) };
        }

        if (named.length === 0) {
            invalid(
                'spec.session must carry either session_id or all of project_id, dive, line and type.'
            );
        }

        if (named.length < 4) {
            const missing = ['project_id', 'dive', 'line', 'type'].filter((field) => !named.includes(field));

            invalid(
                'spec.session must carry all of project_id, dive, line and type when it does not name a '
                + `session_id, because a session cannot be created without them. Missing: ${missing.join(', ')}.`
            );
        }

        if (!Number.isInteger(Number(session.project_id)) || Number(session.project_id) < 1) {
            invalid('spec.session.project_id must be a positive integer.');
        }

        for (const field of ['dive', 'line', 'type']) {
            if (typeof session[field] !== 'string' || session[field].trim() === '') {
                invalid(`spec.session.${field} must be a non-empty string.`);
            }
        }

        return {
            project_id: Number(session.project_id),
            dive: session.dive.trim(),
            line: session.line.trim(),
            type: session.type.trim(),
        };
    }

    /**
     * The session type a job's observations will be recorded under.
     *
     * Two forms to read, and the same two `validateSpecSession` accepts, because
     * this deliberately reuses that rather than parsing `spec.session` a second
     * way: a job describing its session already carries `type`, and one naming a
     * `session_id` has it in `sessions`.
     *
     * Null when the session is named but is not there. That is not this method's
     * refusal to make -- a session can be deleted between a submission and a
     * lease, so submit-time cannot be the authority on existence, and ingest
     * already refuses a missing session with the reason named.
     *
     * @async
     * @param {Object|null} session - The validated `spec.session`, or null.
     * @returns {Promise<string|null>} The session type, or null when unknowable.
     */
    async sessionTypeForSpec(session) {
        if (!session) {
            return null;
        }

        if (session.type) {
            return session.type;
        }

        const row = await ingestRepository.getSession(session.session_id);

        return row ? row.type : null;
    }

    /**
     * Refuse a session type the worker's engine does not branch on.
     *
     * **The failure this prevents is silent.** `params.data_type` chooses which
     * frame of a track an observation is recorded at, by survey convention;
     * `pick_observation_time` matches two tuples and returns nothing for
     * anything else, and `build_observation` then falls back to the track's first
     * frame. So a session type MARP allows but the engine has never heard of does
     * not error -- it scores the observation by a third rule nobody chose, and
     * the resulting timecode looks entirely ordinary.
     *
     * MARP holds session types the engine has no rule for (`Habitat`,
     * `MarineDebris`, `Substrate60Second`), so this is a real case and not a
     * defence against typing mistakes.
     *
     * @param {string|null} sessionType - The session's type, or null when unknown.
     * @returns {void}
     * @throws {ApiError} 400 when the engine has no rule for it.
     */
    assertEngineUnderstandsSessionType(sessionType) {
        // Null means the session could not be read, which is a different
        // complaint and belongs to whoever resolves it.
        if (sessionType === null || sessionType === undefined) {
            return;
        }

        if (!ENGINE_DATA_TYPES.includes(sessionType)) {
            invalid(
                `Session type "${sessionType}" is not one the inference engine has a counting rule for. `
                + `It branches on ${ENGINE_DATA_TYPES.join(', ')}, and anything else silently falls back `
                + 'to the first frame of each track -- a third survey convention nobody chose, with the '
                + 'wrong timecode and no error. Use a session whose type the engine understands, or set '
                + 'spec.params.data_type deliberately.'
            );
        }
    }

    /**
     * Validate that the spec names a registered model.
     *
     * `spec.model.sha256` identifies the *weights* and is what the worker
     * verifies; it cannot identify a registry row, because `ml_models` has no
     * hash column. So the submitter names the registry row, which is also what
     * locking the model at submission means in `MARP_API#104`.
     *
     * @param {*} model - `spec.model` as submitted.
     * @returns {number} The registered model identifier.
     * @throws {ApiError} 400 when it is missing or not an integer.
     */
    validateSpecModel(model) {
        const value = model && typeof model === 'object' ? model.ml_model_id : undefined;

        if (value === undefined || value === null) {
            invalid(
                'spec.model.ml_model_id is required to ingest observations: every row records which '
                + 'model produced it, and the model\'s trained-species list is what settles a common '
                + 'name that more than one species carries.'
            );
        }

        if (!Number.isInteger(Number(value)) || Number(value) < 1) {
            invalid('spec.model.ml_model_id must be a positive integer.');
        }

        return Number(value);
    }

    /**
     * Resolve `spec.session` to a real session row.
     *
     * @async
     * @param {Object} session - The validated `spec.session`.
     * @param {Object} job - The job, for `created_by` and for messages.
     * @returns {Promise<Object>} The session row, with `created` set.
     * @throws {ApiError} 409 when a named session does not exist.
     */
    async resolveSession(session, job) {
        if (session.session_id) {
            const row = await ingestRepository.getSession(session.session_id);

            if (!row) {
                unreconcilable(
                    `Job ${job.id} names session ${session.session_id}, which does not exist.`
                );
            }

            return { ...row, created: false };
        }

        // A session inference creates belongs to the inference processor, not to
        // whoever submitted the job -- that is what puts it on the GUI's opening
        // screen. The submitter is still recorded on each observation, and now on
        // `created_by` too: two different facts that `user_id` alone cannot hold,
        // because every automated session has the same producer and a different
        // requester.
        const { session: row, created } = await ingestRepository.findOrCreateSession({
            projectId: session.project_id,
            dive: session.dive,
            line: session.line,
            type: session.type,
            userId: await ingestRepository.inferenceProcessorId(),
            createdBy: job.created_by === undefined ? null : job.created_by,
        });

        return { ...row, created };
    }

    /**
     * The annotation list a session type reads against, static map or database.
     *
     * Two sources, in this order, and the order is the point. The static map in
     * `db/species-lists.js` names every type whose list is called something else
     * -- `Invert` reads `Inverts` -- so it has to win, or those types would stop
     * resolving the moment a list happened to share their name.
     *
     * Failing that, a type that **is** the name of a seeded list resolves to it.
     * That is #223: registering a new model was a seeder run plus an edit to a
     * frozen object plus a restart, and forgetting the last two was silent --
     * the job succeeded and its observations went nowhere. Now the seeder is
     * enough.
     *
     * @async
     * @param {string} sessionType - A `sessions.type` value.
     * @returns {Promise<string|null>} The species list, or null when nothing says.
     */
    async speciesListForSession(sessionType) {
        return speciesListForSessionType(sessionType)
            || ingestRepository.speciesListNamed(sessionType);
    }

    /**
     * Check that the session's type is one this model's species belong to.
     *
     * `sessions.type` is what the annotation GUI routes on, and an inverts
     * model's output belongs in an `Invert` session. Nothing downstream would
     * complain about a mismatch, which is exactly why it is checked here.
     *
     * A model with no `model_species` rows is not refused: the join table is
     * seeded per model and an unseeded model is unhelpful rather than wrong. Name
     * resolution then falls back to the whole catalogue and still requires a
     * single match.
     *
     * @async
     * @param {Object} sessionRow - The resolved session.
     * @param {Object} model - The registered model.
     * @returns {Promise<void>} Resolves when the two are consistent.
     * @throws {ApiError} 409 when they are not.
     */
    async checkSessionTypeAgainstModel(sessionRow, model) {
        /* **A base model is refused before the no-species shortcut below can let it
           through.** That shortcut is right for an unseeded *trained* model, which is
           unhelpful rather than wrong -- but a pretrained base model has no species by
           definition, and its classes are the upstream vocabulary rather than MARP's.
           Resolving ImageNet labels against `species.comname` and writing what matches
           into observations would put invented records into the scientific record.
           Submission refuses this first and far more cheaply; this is the backstop for a
           job queued before that gate existed. */
        if (model.is_base) {
            unreconcilable(
                `Model ${model.id} (${model.name}) is a pretrained base model, so its classes are `
                + 'the upstream vocabulary rather than MARP species and none of its output can '
                + 'become an observation. Train from it and ingest the model that comes out.'
            );
        }

        const lists = await ingestRepository.listModelSpeciesLists(model.id);

        if (lists.length === 0) {
            return;
        }

        const sessionList = await this.speciesListForSession(sessionRow.type);

        if (!sessionList) {
            unreconcilable(
                `Session ${sessionRow.session_id} has type "${sessionRow.type}", which does not say which `
                + 'species list its observations are recorded against, so it cannot be checked against '
                + `model ${model.id}. Seed the list with scripts/seed-morphotaxa-vocabulary.js, or name `
                + 'the session type after an existing list.'
            );
        }

        if (!lists.includes(sessionList)) {
            unreconcilable(
                `Model ${model.id} (${model.name}) was trained on ${lists.join(', ')}, but session `
                + `${sessionRow.session_id} has type "${sessionRow.type}", which reads against `
                + `${sessionList}. An inverts model's output belongs in an inverts session.`
            );
        }
    }

    /**
     * Resolve one class name to a species row, and cache it for the run.
     *
     * The model's trained-species list first, because that is a recorded fact
     * about the model. The whole catalogue only as a fallback, for a model whose
     * join table has not been seeded. Either way **exactly one match**: two rows
     * means the name is ambiguous, and choosing between them is not this code's
     * decision to make.
     *
     * @async
     * @param {string} comname - Common name as the worker reported it.
     * @param {Object} model - The registered model.
     * @param {Map<string, Object>} cache - Per-run resolution cache.
     * @returns {Promise<Object>} The species row.
     * @throws {ApiError} 409 when the name resolves to none or to more than one.
     */
    async resolveSpecies(comname, model, cache) {
        if (cache.has(comname)) {
            return cache.get(comname);
        }

        const trained = await ingestRepository.findTrainedSpeciesByName(model.id, comname);

        if (trained.length > 1) {
            unreconcilable(
                `"${comname}" matches ${trained.length} of the species model ${model.id} was trained with `
                + `(${trained.map((row) => `${row.id}/${row.species_list}`).join(', ')}), so which species `
                + 'it means is not recorded anywhere. Nothing was ingested.'
            );
        }

        if (trained.length === 1) {
            cache.set(comname, trained[0]);
            return trained[0];
        }

        const all = await ingestRepository.findSpeciesByName(comname);

        if (all.length === 0) {
            unreconcilable(
                `"${comname}" is not a species MARP knows, and model ${model.id} was not trained with a `
                + 'species of that name either. Nothing was ingested; add the species or correct the '
                + 'model\'s class names.'
            );
        }

        if (all.length > 1) {
            unreconcilable(
                `"${comname}" matches ${all.length} species rows `
                + `(${all.map((row) => `${row.id}/${row.species_list}`).join(', ')}) and model ${model.id} `
                + 'was not trained with any of them, so nothing settles which is meant. Nothing was '
                + `ingested; seed model_species for model ${model.id}.`
            );
        }

        cache.set(comname, all[0]);

        return all[0];
    }

    /**
     * Build one observation row and its keyframes from one result line.
     *
     * @async
     * @param {Object} row - One parsed line of the worker's result file.
     * @param {number} index - Its position in the file, for messages.
     * @param {Object} context - `{job, model, sessionRow, speciesByName, frameRate}`.
     *   `frameRate` is `frameRateForSpec`'s answer; without one, 25 as before.
     * @returns {Promise<Object>} `{row, keyframes}` ready to write.
     * @throws {ApiError} 409 when the line cannot be reconciled.
     */
    async buildObservation(row, index, { job, model, sessionRow, speciesByName, frameRate, clocks = new Map() }) {
        const where = `line ${index + 1} of job ${job.id}'s result file`;

        if (!Number.isInteger(row.observation_frame)) {
            unreconcilable(
                `${where} has no integer observation_frame, so there is no frame to record the observation at.`
            );
        }

        const species = await this.resolveSpecies(row.comname, model, speciesByName);
        // A worker that counts frames numbers everything after a timestamp jump
        // early, by the length of the jump. Stored anyway, by the human's
        // decision (2026-09-24), and said in the log so it can be found later.
        if (frameRate && frameRate.gapped && row.frame_clock !== 'playback') {
            logger.info(
                `job ${job.id}: ${where} numbers its frames by counting them, and this video's timestamps `
                + `jump (average rate below its nominal ${frameRate.fps} fps). Stored as reported; frames `
                + 'after the jump are early by the length of the jump.'
            );
        }

        const fps = frameRate ? frameRate.fps : ASSUMED_FPS;
        const videoSource = typeof row.video_source === 'string' ? row.video_source : null;
        const timecodes = this.timeByClock(
            this.deriveTimecodes(row, where, fps),
            await this.clockFor(videoSource, clocks),
            fps
        );
        const confidence = this.readConfidence(row, where);

        return {
            row: {
                user_id: job.created_by === undefined ? null : job.created_by,
                tc: timecodes.tc,
                frame: timecodes.frame,
                taxserial: species.taxserial,
                species_id: species.id,
                comname: species.comname,
                count: Number.isInteger(row.count) ? row.count : 1,
                video_source: typeof row.video_source === 'string' ? row.video_source : null,
                // The file's name on disk, the same as video_source and the same
                // as the annotation GUI writes: video is found in Jellyfin by
                // filename. Not the stream URL, which is per-lease and carries an
                // expiring token, and not the item id, which changes when items
                // change on the Jellyfin server.
                videoLocation: typeof row.video_source === 'string' ? row.video_source : null,
                mediaPosition: timecodes.mediaPosition,
                actualPosition: timecodes.actualPosition,
                confidence,
                ml_model_id: model.id,
                jellyfin_item_id: typeof row.jellyfin_item_id === 'string' ? row.jellyfin_item_id : null,
                observed_at: timecodes.observedAt,
            },
            keyframes: this.buildKeyframes(row, species, where),
        };
    }

    /**
     * Derive the four timecode columns from the worker's `observation_frame`.
     *
     * Derived rather than copied, and then checked against what the worker itself
     * reported. See rule 3 in this module's header for why copying is wrong, and
     * R8 for why the check is the only signal that the 25 fps assumption broke.
     *
     * **At the video's rate, since #231.** It was 25 always, and a video at 24.946
     * fps was refused whole. The check below is unchanged: it still compares every
     * line against the worker's own `tc` and `frame`, so a result that genuinely
     * disagrees with itself is refused at any rate.
     *
     * @param {Object} row - One parsed result line.
     * @param {string} where - Where it came from, for messages.
     * @param {number} [fps] - The video's frame rate. Defaults to 25.
     * @returns {Object} `{tc, frame, mediaPosition, actualPosition, positionMs}`.
     * @throws {ApiError} 409 when the derivation disagrees with the worker.
     */
    deriveTimecodes(row, where, fps = ASSUMED_FPS) {
        // Truncated, as ticks are and as the worker truncates seconds. Rounding put a
        // frame 0.09 ms before a second into the next one. At 25 every frame is whole ms.
        const milliseconds = Math.floor((row.observation_frame * 1000) / fps);
        const position = formatTimeSpan(milliseconds);
        const tc = deriveTc(milliseconds);
        const frame = deriveFrame(milliseconds, fps);

        if (typeof row.tc === 'string' && row.tc !== tc) {
            unreconcilable(
                `${where} reports tc "${row.tc}" at frame ${row.observation_frame}, but ${fps} fps `
                + `puts that frame at "${tc}". The timecode columns are derived at the video's frame rate, `
                + 'so a disagreement means the result and the video do not agree about when this frame is, '
                + 'and its observations cannot be stored correctly. Nothing was ingested.'
            );
        }

        if (row.frame !== undefined && row.frame !== null && String(row.frame) !== frame) {
            unreconcilable(
                `${where} reports frame "${row.frame}" at absolute frame ${row.observation_frame}, but `
                + `${fps} fps makes the sub-second index "${frame}". Nothing was ingested.`
            );
        }

        return {
            tc,
            frame,
            // Both, and equal, as positions. `timeByClock` moves actualPosition onto
            // the recording's clock when the video has one (#76).
            mediaPosition: position,
            actualPosition: position,
            positionMs: milliseconds,
        };
    }

    /**
     * The clock a video's results are timed by, or null when none is set (#76).
     *
     * @async
     * @param {string|null} videoSource
     * @param {Map} clocks - Per-ingest cache.
     * @returns {Promise<Date|null>}
     */
    async clockFor(videoSource, clocks) {
        if (!videoSource) return null;
        if (!clocks.has(videoSource)) clocks.set(videoSource, await videoClockService.startOf(videoSource));
        return clocks.get(videoSource);
    }

    /**
     * Move derived timecodes onto the video's clock, where it has one (#76).
     *
     * Checked against the worker first, by `deriveTimecodes`, in position terms -- the
     * worker knows nothing of clocks. Then, with a clock, `tc`, `frame` and
     * `actualPosition` become the time of day the frame was recorded and `observed_at`
     * the moment, exactly as setting the clock afterwards would make them. Without one
     * they stay the position in the video and `observed_at` stays null, which is how the
     * Mosaic knows to say so.
     *
     * @param {Object} timecodes - From `deriveTimecodes`.
     * @param {Date|null} start - The video's recorded start.
     * @param {number} fps
     * @returns {Object} `{tc, frame, mediaPosition, actualPosition, observedAt}`.
     */
    timeByClock(timecodes, start, fps) {
        const { positionMs, ...columns } = timecodes;
        if (!start) return { ...columns, observedAt: null };
        const { actualMs, observedAt } = clockAt(start, positionMs);
        return {
            ...columns,
            tc: deriveTc(actualMs),
            frame: deriveFrame(actualMs, fps),
            actualPosition: formatTimeSpan(actualMs),
            observedAt,
        };
    }

    /**
     * Read the detection score at the observation frame.
     *
     * **Part of the observation contract**: the key is present on every row the
     * worker writes, and its value may be null -- ByteTrack predicts through
     * gaps, so a track can exist on a frame with no detection behind it. A
     * *missing* key is a contract violation and is refused, because the
     * alternative is a column that quietly fills with nulls nobody chose.
     *
     * @param {Object} row - One parsed result line.
     * @param {string} where - Where it came from, for messages.
     * @returns {number|null} The score, or null.
     * @throws {ApiError} 409 when the key is absent or out of range.
     */
    readConfidence(row, where) {
        if (!Object.prototype.hasOwnProperty.call(row, 'confidence')) {
            unreconcilable(
                `${where} carries no confidence key. The detection score at the observation frame is part `
                + 'of the observation contract: it may be null where the tracker predicted through a gap, '
                + 'but it is always present. Nothing was ingested.'
            );
        }

        if (row.confidence === null) {
            return null;
        }

        if (typeof row.confidence !== 'number' || !Number.isFinite(row.confidence)
            || row.confidence < 0 || row.confidence > 1) {
            unreconcilable(
                `${where} reports confidence ${JSON.stringify(row.confidence)}, which is not a score `
                + 'between zero and one. Nothing was ingested.'
            );
        }

        return row.confidence;
    }

    /**
     * Build one observation's keyframe rows.
     *
     * `comname` is taken from the resolved species rather than from the keyframe,
     * so that an observation and its keyframes cannot disagree about what was
     * seen -- which is the same invariant `observation.repository.js#updateObservation`
     * maintains when a species correction propagates. Geometry is passed through
     * untouched.
     *
     * @param {Object} row - One parsed result line.
     * @param {Object} species - The resolved species row.
     * @param {string} where - Where the line came from, for messages.
     * @returns {Array<Object>} Keyframe rows.
     * @throws {ApiError} 409 when a keyframe is not usable.
     */
    buildKeyframes(row, species, where) {
        const keyframes = Array.isArray(row.keyframes) ? row.keyframes : [];

        return keyframes.map((keyframe, index) => {
            const at = `keyframe ${index + 1} of ${where}`;

            if (!keyframe || typeof keyframe !== 'object') {
                unreconcilable(`${at} is not an object.`);
            }

            if (!Number.isInteger(keyframe.framenum)) {
                unreconcilable(`${at} has no integer framenum.`);
            }

            if (typeof keyframe.type !== 'string' || keyframe.type.trim() === '') {
                unreconcilable(`${at} has no type; it should be start, middle or end.`);
            }

            for (const field of ['x', 'y', 'width', 'height']) {
                if (typeof keyframe[field] !== 'number' || !Number.isFinite(keyframe[field])) {
                    unreconcilable(`${at} has no numeric ${field}.`);
                }
            }

            return {
                // The subset the worker sent, defaulted to the "1" every
                // reduction in the live script writes.
                subset: keyframe.subset === undefined || keyframe.subset === null
                    ? '1'
                    : String(keyframe.subset),
                comname: species.comname,
                type: keyframe.type,
                framenum: keyframe.framenum,
                x: keyframe.x,
                y: keyframe.y,
                width: keyframe.width,
                height: keyframe.height,
                confidence: typeof keyframe.confidence === 'number' ? keyframe.confidence : null,
            };
        });
    }
}

module.exports = new ObservationIngestService();
