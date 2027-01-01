/**
 * Sequelize model definition for the gpu_workers table.
 *
 * One row per GPU machine enrolled in the compute pool, holding what it says it
 * is (name, version, hardware) and when the coordinator last heard from it.
 *
 * **`local_id` is the identity and `name` is metadata**, not the other way round.
 * A machine generates its `local_id` once and sends it on every enrolment, so
 * re-enrolment keys on that and an operator can rename a machine without its next
 * enrolment forking the row.
 *
 * **There is no host, url or port attribute, and there must never be one.** A
 * worker dials out to MARP; MARP never dials a worker. Keeping an address
 * unrepresentable is what makes that a property of the system rather than a
 * convention somebody could break with one migration.
 *
 * @fileoverview Sequelize model for enrolled GPU workers.
 * @author Isaac Travers
 * @module model/gpu_workers
 */

const { Model } = require('sequelize');

/**
 * Create and initialize the gpu_workers Sequelize model.
 *
 * @param {Object} sequelize - Shared Sequelize connection.
 * @param {Object} DataTypes - Sequelize data-type definitions.
 * @returns {Model} Initialized gpu_workers model.
 */
module.exports = (sequelize, DataTypes) => {
    /**
     * One enrolled GPU machine.
     *
     * @class gpu_workers
     * @extends Model
     */
    class gpu_workers extends Model {
        /**
         * Register relationships between workers and their attempts.
         *
         * @param {Object} models - Initialized Sequelize model registry.
         * @returns {void}
         */
        static associate(models) {
            this.hasMany(models.gpu_job_attempts, {
                as: 'attempts',
                foreignKey: 'worker_id',
            });
            this.belongsTo(models.service_tokens, {
                as: 'serviceToken',
                foreignKey: 'service_token_id',
            });
            this.belongsTo(models.worker_releases, {
                as: 'desiredRelease',
                foreignKey: 'desired_release_id',
            });
        }
    }

    gpu_workers.init(
        {
            id: {
                type: DataTypes.INTEGER,
                allowNull: false,
                autoIncrement: true,
                primaryKey: true,
                comment: 'Unique identifier for this worker.',
            },

            local_id: {
                type: DataTypes.STRING(128),
                allowNull: false,
                unique: true,
                comment: 'The durable id the machine generated for itself. This, not the name, is the worker\'s identity: re-enrolment keys on it, so a machine can be renamed without forking its pool row.',
            },

            name: {
                type: DataTypes.STRING(255),
                allowNull: false,
                comment: 'What this machine is called, for people. Editable metadata rather than identity: not unique, and re-enrolment does not overwrite it.',
            },

            enrolled_at: {
                type: DataTypes.DATE,
                allowNull: false,
                defaultValue: DataTypes.NOW,
                comment: 'When this machine first enrolled.',
            },

            last_seen_at: {
                type: DataTypes.DATE,
                allowNull: true,
                comment: 'Coordinator clock reading at the last poll or heartbeat.',
            },
            up_since: {
                type: DataTypes.DATE,
                allowNull: true,
                comment: 'Start of the current unbroken run of check-ins; a silence over 180 s starts a new one.',
            },
            dataset_keep_free_bytes: {
                type: DataTypes.BIGINT,
                allowNull: true,
                comment: 'Free disk this machine keeps by evicting cached datasets; null is the default.',
            },
            clear_dataset_cache_requested_at: {
                type: DataTypes.DATE,
                allowNull: true,
                comment: 'When clearing the dataset cache was asked for; null once the machine has been told.',
            },

            state: {
                type: DataTypes.STRING(16),
                allowNull: false,
                defaultValue: 'online',
                comment: 'One of online, offline, paused, draining, retired.',
            },

            slot_count: {
                type: DataTypes.INTEGER,
                allowNull: false,
                defaultValue: 1,
                comment: 'How many attempts this machine will run at once.',
            },

            worker_version: {
                type: DataTypes.STRING(64),
                allowNull: true,
                comment: 'Version of the worker software, as reported at enrolment.',
            },

            capabilities: {
                type: DataTypes.JSONB,
                allowNull: true,
                comment: 'GPUs and VRAM, driver, disk, engines, ranges supported. Reported by the worker and not verified.',
            },
            service_token_id: { type: DataTypes.INTEGER, allowNull: true, unique: true },
            platform: { type: DataTypes.STRING(32), allowNull: true },
            architecture: { type: DataTypes.STRING(32), allowNull: true },
            compute_runtime: { type: DataTypes.STRING(32), allowNull: true },
            desired_release_id: { type: DataTypes.INTEGER, allowNull: true },
            update_state: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'current' },
            update_message: { type: DataTypes.TEXT, allowNull: true },
            update_reported_at: { type: DataTypes.DATE, allowNull: true },
            operator_action: {
                type: DataTypes.STRING(16),
                allowNull: true,
                comment: 'What was chosen at the computer itself: running, pause, finish or stop. Null from a worker too old to say.',
            },
            resume_requested_at: {
                type: DataTypes.DATE,
                allowNull: true,
                comment: 'When MARP asked it to take work again, until it answers.',
            },
        },
        {
            sequelize,
            modelName: 'gpu_workers',
            tableName: 'gpu_workers',
            schema: 'public',
            timestamps: false,
            comment: 'GPU machines enrolled in the MARP compute pool. Deliberately holds no address: workers dial out, and push is unrepresentable.',
        }
    );

    return gpu_workers;
};
