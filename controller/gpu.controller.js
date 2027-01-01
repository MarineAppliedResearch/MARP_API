/**
 * Controller layer for the GPU orchestration API.
 *
 * Delegates incoming requests to the GPU service and logs each call. Request
 * delegation and logging only: validation and shaping are in the service, and
 * every atomic state decision is in the repository.
 *
 * @fileoverview GPU orchestration request delegation.
 * @author Isaac Travers
 * @module controller/gpu
 */

'use strict';

const gpuService = require('../service/gpu.service');
const logger = require('../logger/api.logger');

/**
 * Handles GPU orchestration HTTP request delegation.
 *
 * @class GpuController
 */
class GpuController {

    /**
     * Enrol a GPU machine into the pool.
     *
     * @async
     * @param {Object} body - Enrolment request body.
     * @returns {Promise<Object>} `{worker_id, heartbeat_seconds, ...}`.
     */
    async enrolWorker(body) {
        logger.info('Controller: enrolWorker');
        return gpuService.enrolWorker(body);
    }

    /**
     * Poll for work on behalf of a worker.
     *
     * @async
     * @param {Object} body - Poll request body.
     * @param {Function} [isAbandoned] - Answers true once the polling worker's
     * connection has gone, so a wait nobody is listening to takes no lease.
     * @returns {Promise<Object|null>} The lease, or null when there is no work.
     */
    async pollForWork(body, isAbandoned) {
        logger.info('Controller: pollForWork');
        return gpuService.pollForWork(body, isAbandoned);
    }

    /**
     * Record a heartbeat and return the control action.
     *
     * @async
     * @param {number|string} attemptId - Attempt identifier from the path.
     * @param {Object} body - Heartbeat request body.
     * @returns {Promise<Object>} `{action, lease_expires_at, ...}`.
     */
    async heartbeat(attemptId, body) {
        logger.info('Controller: heartbeat');
        return gpuService.heartbeat(attemptId, body);
    }

    /**
     * Append a batch of attempt events.
     *
     * @async
     * @param {number|string} attemptId - Attempt identifier from the path.
     * @param {Object} body - Events request body.
     * @returns {Promise<Object>} `{accepted, next_seq, ...}`.
     */
    async recordEvents(attemptId, body) {
        logger.info('Controller: recordEvents');
        return gpuService.recordEvents(attemptId, body);
    }

    /**
     * Record an attempt's terminal result.
     *
     * @async
     * @param {number|string} attemptId - Attempt identifier from the path.
     * @param {Object} body - Result request body.
     * @returns {Promise<Object>} The idempotent ack.
     */
    async recordLive(attemptId, body) {
        logger.info('Controller: recordLive');
        return gpuService.recordLive(attemptId, body);
    }

    async recordResult(attemptId, body) {
        logger.info('Controller: recordResult');
        return gpuService.recordResult(attemptId, body);
    }

    /**
     * Answer whether MARP already holds an artifact's bytes.
     *
     * @async
     * @param {Object} body - `{sha256, bytes}`.
     * @returns {Promise<Object>} `{already_have, upload_url}`.
     */
    async checkArtifact(body) {
        logger.info('Controller: checkArtifact');
        return gpuService.checkArtifact(body);
    }

    /**
     * Record that an artifact's bytes have arrived.
     *
     * @async
     * @param {Object} params - `{sha256, bytes, contentType, attemptId}`.
     * @returns {Promise<Object>} The staged artifact.
     */
    async stageArtifact(params) {
        logger.info('Controller: stageArtifact');
        return gpuService.stageArtifact(params);
    }

    /**
     * Fetch the compute pool.
     *
     * @async
     * @returns {Promise<Array<Object>>} One entry per worker.
     */
    async listPool() {
        logger.info('Controller: listPool');
        return gpuService.listPool();
    }

    /**
     * One machine's readings over a window.
     *
     * @async
     * @param {number|string} workerId - The machine.
     * @param {Object} window - `{since, until}` as ISO instants.
     * @returns {Promise<Object>} Parallel arrays, one entry per sample.
     */
    async readWorkerSeries(workerId, window) {
        logger.info('Controller: readWorkerSeries');
        return gpuService.readWorkerSeries(workerId, window);
    }

    /**
     * Rename a GPU machine.
     *
     * @async
     * @param {number|string} workerId - Worker identifier from the path.
     * @param {Object} body - `{name}`.
     * @returns {Promise<Object>} The machine as it now stands.
     */
    async renameWorker(workerId, body) {
        logger.info('Controller: renameWorker');
        return gpuService.renameWorker(workerId, body);
    }

    /** Pause now, drain, resume or retire a worker (#319). */
    async resumeAllWorkers() {
        logger.info('Controller: resumeAllWorkers');
        return gpuService.resumeAllWorkers();
    }

    async controlWorker(workerId, body) {
        logger.info('Controller: controlWorker');
        return gpuService.controlWorker(workerId, body);
    }

    /** Retry failed and expired jobs (#319). */
    async retryJobs(body) {
        logger.info('Controller: retryJobs');
        return gpuService.retryJobs(body);
    }

    /** Move a queued job and its run in the queue (#319). */
    async moveJob(jobId, body) {
        logger.info('Controller: moveJob');
        return gpuService.moveJob(jobId, body);
    }

    /** The free disk a worker keeps for datasets (#320). */
    async setDatasetKeepFree(workerId, body) {
        logger.info('Controller: setDatasetKeepFree');
        return gpuService.setDatasetKeepFree(workerId, body);
    }

    /** Ask a worker to clear its dataset cache (#320). */
    async requestDatasetCacheClear(workerId) {
        logger.info('Controller: requestDatasetCacheClear');
        return gpuService.requestDatasetCacheClear(workerId);
    }

    /** What a polling worker is asked to do outside any job (#320). */
    async takeWorkerInstructions(workerId) {
        return gpuService.takeWorkerInstructions(workerId);
    }

    /**
     * List GPU jobs.
     *
     * What the pool's GPUs were doing, over a window.
     *
     * @async
     * @param {Object} query - `{since, until, bucket}`.
     * @returns {Promise<Object>} `{since, until, bucket, points}`.
     */
    async gpuUtilizationSeries(query) {
        logger.info('Controller: gpuUtilizationSeries');
        return gpuService.gpuUtilizationSeries(query);
    }

    /**
     * How much work finished and how much was waiting, over a window.
     *
     * @async
     * @param {Object} query - `{since, until, bucket}`.
     * @returns {Promise<Object>} `{since, until, bucket, points}`.
     */
    async jobThroughputSeries(query) {
        logger.info('Controller: jobThroughputSeries');
        return gpuService.jobThroughputSeries(query);
    }

    /**
     * How fast work went through, with what is waiting now.
     *
     * @async
     * @param {Object} query - `{since, until, bucket, kind}`.
     * @returns {Promise<Object>} `{since, until, bucket, kind, points, queued}`.
     */
    async throughputSeries(query) {
        logger.info('Controller: throughputSeries');
        return gpuService.throughputSeries(query);
    }

    /**
     * How the model registry grew.
     *
     * @async
     * @param {Object} query - `{since, until, bucket}`.
     * @returns {Promise<Object>} `{since, until, bucket, points}`.
     */
    async registrySeries(query) {
        logger.info('Controller: registrySeries');
        return gpuService.registrySeries(query);
    }

    /**
     * List jobs.
     *
     * @async
     * @param {Object} query - Query-string filters.
     * @returns {Promise<Object>} `{jobs, total, limit, offset}`.
     */
    async listJobs(query) {
        logger.info('Controller: listJobs');
        return gpuService.listJobs(query);
    }

    /**
     * List jobs grouped into batches (#268).
     *
     * @async
     * @param {Object} query - Query-string filters.
     * @returns {Promise<Object>} `{batches, total, limit, offset}`.
     */
    async listBatches(query) {
        logger.info('Controller: listBatches');
        return gpuService.listBatches(query);
    }

    /**
     * List inference grouped into runs, and other jobs one to a row (#268).
     *
     * @async
     * @param {Object} query - Query-string filters.
     * @returns {Promise<Object>} `{runs, total, active_total, finished_total, limit, offset}`.
     */
    async listRuns(query) {
        logger.info('Controller: listRuns');
        return gpuService.listRuns(query);
    }

    /**
     * One level of a run's drill-down: its dives, a dive's lines, or a line's pieces (#268).
     *
     * @async
     * @param {string} level - `dives`, `lines` or `pieces`.
     * @param {Object} query - Query-string parameters.
     * @returns {Promise<Object>}
     */
    async listRunPart(level, query) {
        logger.info(`Controller: listRunPart ${level}`);
        return gpuService.listRunPart(level, query);
    }

    /**
     * Which frames of a video have actually been processed (#257).
     *
     * @async
     * @param {Object} query - `jellyfin_item_id` or `source_name`, optional `session_id`.
     * @returns {Promise<Object>} Covered intervals, gaps, and the video's extent.
     */
    async coverage(query) {
        logger.info('Controller: coverage');
        return gpuService.coverage(query);
    }

    /**
     * Queue the frames interrupted work left owed (#257).
     *
     * @async
     * @param {Object} body - Optional narrowing to one video.
     * @param {Object} principal - Who asked.
     * @returns {Promise<Object>} What was queued, per video.
     */
    async requeueInterrupted(body, principal) {
        logger.info('Controller: requeueInterrupted');
        return gpuService.requeueInterrupted(body, principal);
    }

    /**
     * Fetch one job with its attempts and artifacts.
     *
     * @async
     * @param {number|string} jobId - Job identifier from the path.
     * @returns {Promise<Object>} `{job, attempts, artifacts}`.
     */
    async getJob(jobId) {
        logger.info('Controller: getJob');
        return gpuService.getJob(jobId);
    }

    /**
     * Submit one job, or a batch covering a video in pieces.
     *
     * @async
     * @param {Object} body - Submission request body.
     * @param {Object} [principal] - Authenticated caller, for `created_by`.
     * @returns {Promise<Object>} `{batch_id, jobs}`.
     */
    async submitJobs(body, principal) {
        logger.info('Controller: submitJobs');
        return gpuService.submitJobs(body, principal);
    }

    /**
     * Cancel a job.
     *
     * @async
     * @param {number|string} jobId - Job identifier from the path.
     * @returns {Promise<Object>} `{job, changed}`.
     */
    async cancelJob(jobId) {
        logger.info('Controller: cancelJob');
        return gpuService.cancelJob(jobId);
    }

    /**
     * Cancel a selection of jobs, or one run.
     *
     * @async
     * @param {Object} body - `{ids}` or `{batch_id}`.
     * @returns {Promise<Object>} How many were cancelled, and why the rest were not.
     */
    async cancelJobs(body) {
        logger.info('Controller: cancelJobs');
        return gpuService.cancelJobs(body);
    }

    /**
     * What clearing a state would take with it. Counts; deletes nothing.
     *
     * @async
     * @param {Object} query - `{state}`.
     * @returns {Promise<Object>} Jobs, attempts, events, blocked, observations, builds.
     */
    async deletableJobs(query) {
        logger.info('Controller: deletableJobs');
        return gpuService.deletableJobs(query);
    }

    /**
     * Delete every job in one state.
     *
     * @async
     * @param {Object} query - `{state}`.
     * @returns {Promise<Object>} What went and what was held back.
     */
    async deleteJobsInState(query) {
        logger.info('Controller: deleteJobsInState');
        return gpuService.deleteJobsInState(query);
    }

    /**
     * Delete a selection of jobs.
     *
     * @async
     * @param {Object} query - `{ids}`.
     * @returns {Promise<Object>} What went, and why the rest did not.
     */
    async deleteJobsByIds(query) {
        logger.info('Controller: deleteJobsByIds');
        return gpuService.deleteJobsByIds(query);
    }

    /**
     * Delete one job.
     *
     * @async
     * @param {string|number} jobId - From the path.
     * @param {Object} query - `{acknowledgeObservations}`.
     * @returns {Promise<Object>} What went with it.
     */
    async deleteJob(jobId, query) {
        logger.info('Controller: deleteJob');
        return gpuService.deleteJob(jobId, query);
    }


    /**
     * Where a dataset's archive is, for streaming to a worker.
     *
     * @async
     * @param {number|string} datasetId - Dataset identifier from the path.
     * @returns {Promise<Object>} `{absolutePath, sha256, bytes, name}`.
     */
    async datasetArchive(datasetId) {
        logger.info('Controller: datasetArchive');
        return gpuService.datasetArchive(datasetId);
    }

    /**
     * The checkpoint a paused training job carries on from (#319).
     *
     * @async
     * @param {number|string} jobId - Job identifier from the path.
     * @returns {Promise<Object>} `{sha256, absolutePath}`.
     */
    async resumeCheckpoint(jobId) {
        logger.info('Controller: resumeCheckpoint');
        return gpuService.resumeCheckpoint(jobId);
    }

    /**
     * Ingest one job's observations into the annotation record.
     *
     * @async
     * @param {number|string} jobId - Job identifier from the path.
     * @returns {Promise<Object>} What was written, and what it resolved to.
     */
    async ingestJobObservations(jobId) {
        logger.info('Controller: ingestJobObservations');
        return gpuService.ingestJobObservations(jobId);
    }
}

module.exports = new GpuController();
