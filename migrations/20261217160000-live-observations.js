'use strict';

/**
 * Observations written while a GPU job runs (#393).
 *
 * A worker now sends each observation the moment it finds it -- a species track when it
 * ends, a habitat stretch when later frames can no longer change it -- and MARP writes it at
 * once. The results file still arrives at the end of the piece, and its ingest has to add only
 * what the live reports did not. Two columns make that possible:
 *
 * - `observations.gpu_row_key`: which of its attempt's results a row is -- `track:<id>` for a
 *   species track, `stretch:<substrate>:<start frame>` for a habitat stretch. Unique within an
 *   attempt, so a resent report and the end-of-piece ingest cannot write a row twice. Null for
 *   every row written any other way, which the index ignores.
 * - `gpu_job_attempts.live_through_frame`: the first frame whose results are not all in yet.
 *   An attempt that fails after writing live rows keeps them, and its job resumes from here
 *   rather than running those frames again.
 *
 * Reversible: `down` drops both.
 *
 * @fileoverview Migration adding gpu_row_key and live_through_frame.
 * @module migrations/live-observations
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.addColumn('observations', 'gpu_row_key',
                { type: Sequelize.STRING(96), allowNull: true }, { transaction });
            await queryInterface.sequelize.query(
                `CREATE UNIQUE INDEX observations_gpu_attempt_row_key_idx
                    ON observations (gpu_attempt_id, gpu_row_key)
                 WHERE gpu_attempt_id IS NOT NULL AND gpu_row_key IS NOT NULL`, { transaction });
            await queryInterface.addColumn('gpu_job_attempts', 'live_through_frame',
                { type: Sequelize.INTEGER, allowNull: true }, { transaction });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.removeColumn('gpu_job_attempts', 'live_through_frame', { transaction });
            await queryInterface.sequelize.query('DROP INDEX IF EXISTS observations_gpu_attempt_row_key_idx', { transaction });
            await queryInterface.removeColumn('observations', 'gpu_row_key', { transaction });
        });
    },
};
