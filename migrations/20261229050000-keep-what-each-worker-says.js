'use strict';

/**
 * Keeps what each GPU worker says about itself (#424).
 *
 * A worker that has trouble is on somebody else's computer. A failed job carries its reason,
 * but everything around it was lost: why a machine went quiet, why an update did not go in,
 * why it could not join. The worker now writes a log and sends it a few lines at a time, and
 * this is where the lines are kept.
 *
 * **`(worker_id, run, seq)` is unique.** `run` names one start of the worker and `seq` counts
 * its lines. A worker sends a batch again when it could not tell whether the first one
 * arrived, and the constraint is what keeps a line from being recorded twice.
 *
 * **Two times.** `at` is when the worker said it, by its own clock. `received_at` is when MARP
 * was told, which is later for a machine that was cut off, and is the one to believe when the
 * machine's clock is wrong.
 *
 * Lines are removed by age and by number as new ones arrive (`WORKER_LOG` in
 * `config/gpu-orchestration.js`), and with the worker they belong to.
 *
 * No `guardDataIntegrity`: this creates a table and writes nothing to an existing one.
 *
 * @fileoverview Migration creating gpu_worker_logs.
 * @author Isaac Travers
 * @module migrations/keep-what-each-worker-says
 */

/** @type {Object} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const transaction = await queryInterface.sequelize.transaction();

        try {
            await queryInterface.createTable('gpu_worker_logs', {
                id: {
                    type: Sequelize.BIGINT, allowNull: false, autoIncrement: true, primaryKey: true,
                    comment: 'Unique identifier for this line, in the order MARP received them.',
                },
                worker_id: {
                    type: Sequelize.INTEGER, allowNull: false,
                    references: { model: 'gpu_workers', key: 'id' }, onDelete: 'CASCADE',
                    comment: 'The machine that said it.',
                },
                run: {
                    type: Sequelize.STRING(40), allowNull: false,
                    comment: 'One start of the worker, named by the worker.',
                },
                seq: {
                    type: Sequelize.INTEGER, allowNull: false,
                    comment: 'The line\'s number within that run. A line sent twice is recorded once.',
                },
                at: {
                    type: Sequelize.DATE, allowNull: false,
                    comment: 'When the worker said it, by its own clock.',
                },
                received_at: {
                    type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW'),
                    comment: 'When MARP was told, which is later for a machine that was cut off.',
                },
                level: {
                    type: Sequelize.STRING(10), allowNull: false,
                    comment: 'info, warning, error or critical.',
                },
                message: {
                    type: Sequelize.TEXT, allowNull: false,
                    comment: 'What it said. The worker takes out access keys and the owner\'s name before it is sent.',
                },
                worker_version: {
                    type: Sequelize.STRING(64), allowNull: true,
                    comment: 'The version that sent it, which an update changes between one line and the next.',
                },
            }, { transaction });

            await queryInterface.addConstraint('gpu_worker_logs', {
                fields: ['worker_id', 'run', 'seq'], type: 'unique',
                name: 'gpu_worker_logs_worker_run_seq_unique', transaction,
            });

            // Reading one machine newest first, and removing its oldest.
            await queryInterface.addIndex('gpu_worker_logs', ['worker_id', 'id'], {
                name: 'gpu_worker_logs_worker_id_idx', transaction,
            });

            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        await queryInterface.dropTable('gpu_worker_logs');
    },
};
