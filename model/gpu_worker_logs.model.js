'use strict';

/**
 * What a GPU worker says about itself: the lines of its own log (#424).
 *
 * Distinct from `gpu_job_events`, which belong to one attempt at one job. These belong to the
 * machine, and are where to look when it is the machine that has trouble.
 *
 * @fileoverview One line of a worker's log.
 * @author Isaac Travers
 * @module model/gpu_worker_logs
 */

const { Model, DataTypes } = require('sequelize');

/**
 * @param {Object} sequelize - Sequelize instance.
 * @returns {Object} The initialised model.
 */
module.exports = (sequelize) => {
    /** One line one machine wrote. */
    class gpu_worker_logs extends Model {
        /**
         * @param {Object} models - Every initialised model.
         * @returns {void}
         */
        static associate(models) {
            gpu_worker_logs.belongsTo(models.gpu_workers, { foreignKey: 'worker_id' });
        }
    }

    gpu_worker_logs.init(
        {
            id: { type: DataTypes.BIGINT, allowNull: false, autoIncrement: true, primaryKey: true, comment: 'Unique identifier for this line, in the order MARP received them.' },
            worker_id: { type: DataTypes.INTEGER, allowNull: false, comment: 'The machine that said it.' },
            run: { type: DataTypes.STRING(40), allowNull: false, comment: 'One start of the worker, named by the worker.' },
            seq: { type: DataTypes.INTEGER, allowNull: false, comment: 'The line\'s number within that run. A line sent twice is recorded once.' },
            at: { type: DataTypes.DATE, allowNull: false, comment: 'When the worker said it, by its own clock.' },
            received_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW, comment: 'When MARP was told, which is later for a machine that was cut off.' },
            level: { type: DataTypes.STRING(10), allowNull: false, comment: 'info, warning, error or critical.' },
            message: { type: DataTypes.TEXT, allowNull: false, comment: 'What it said.' },
            worker_version: { type: DataTypes.STRING(64), allowNull: true, comment: 'The version that sent it.' },
        },
        {
            sequelize,
            modelName: 'gpu_worker_logs',
            tableName: 'gpu_worker_logs',
            schema: 'public',
            timestamps: false,
            comment: 'The lines of each worker\'s own log, kept for a limited time and number.',
        }
    );

    return gpu_worker_logs;
};
