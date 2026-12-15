/**
 * Controller layer for what a training run measured and what it produced.
 *
 * Request delegation and logging only, as every controller here is: the reading belongs
 * to the service and the queries to the repository.
 *
 * @fileoverview Training-run metrics and artifact request delegation.
 * @module controller/training-metrics
 */

const trainingMetricsService = require('../service/training-metrics.service');
const logger = require('../logger/api.logger');

/**
 * Handles HTTP request delegation for a training run's final metrics and files.
 *
 * @class TrainingMetricsController
 */
class TrainingMetricsController {
    /**
     * What one run measured: per-class rows and its confusion matrices.
     *
     * @async
     * @param {number|string} runId - Training run identifier.
     * @returns {Promise<Object>} `{metrics, confusion_matrices}`.
     */
    async getMetricsForRun(runId) {
        logger.info('Controller: getMetricsForRun');
        return await trainingMetricsService.readMetrics(runId);
    }

    /**
     * One run's per-threshold curves, a series per class.
     *
     * @async
     * @param {number|string} runId - Training run identifier.
     * @returns {Promise<Array<Object>>} The series.
     */
    async getCurvesForRun(runId) {
        logger.info('Controller: getCurvesForRun');
        return await trainingMetricsService.readCurves(runId);
    }

    /**
     * Every file one run's attempt handed over.
     *
     * @async
     * @param {number|string} runId - Training run identifier.
     * @returns {Promise<Array<Object>>} The files.
     */
    async getArtifactsForRun(runId) {
        logger.info('Controller: getArtifactsForRun');
        return await trainingMetricsService.readArtifacts(runId);
    }

    /**
     * Where one of a run's files is on disk.
     *
     * @async
     * @param {number|string} runId - Training run identifier.
     * @param {string} hash - The sha256 addressing the file.
     * @returns {Promise<Object|null>} `{file, name, content_type}` or null.
     */
    async locateArtifact(runId, hash) {
        logger.info('Controller: locateArtifact');
        return await trainingMetricsService.locateArtifact(runId, hash);
    }

    /**
     * Each recorded epoch of a run, and the suggested one (#391).
     *
     * @param {number|string} runId - The run.
     * @returns {Promise<Object>}
     */
    async getEpochWeightsForRun(runId) {
        logger.info('Controller: getEpochWeightsForRun');
        return await trainingMetricsService.readEpochWeights(runId);
    }

    /**
     * Register one recorded epoch of a run as a model (#391).
     *
     * @param {number|string} runId - The run.
     * @param {number|string} epoch - The epoch.
     * @returns {Promise<Object>}
     */
    async registerEpoch(runId, epoch) {
        logger.info('Controller: registerEpoch');
        return await trainingMetricsService.registerEpoch(runId, epoch);
    }
}

module.exports = new TrainingMetricsController();
