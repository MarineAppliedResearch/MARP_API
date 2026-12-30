'use strict';

/**
 * Records the worker versions MARP hosts itself (MARP#40).
 *
 * A computer that can reach MARP should be able to get a worker without any other site. MARP
 * keeps each version's files in `service/stored-files.js`, and this says which versions there
 * are and what each is made of: its own description, exactly as the worker's build wrote it,
 * with every file an install needs and the SHA-256 of each.
 *
 * `worker_releases` is a different thing and is unchanged: which version workers are offered.
 *
 * No `guardDataIntegrity`: this creates a table and writes nothing to an existing one.
 *
 * @fileoverview Migration creating worker_versions.
 * @author Isaac Travers
 * @module migrations/worker-versions-kept-by-marp
 */

/** @type {Object} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const transaction = await queryInterface.sequelize.transaction();
        try {
            await queryInterface.createTable('worker_versions', {
                id: {
                    type: Sequelize.INTEGER, allowNull: false, autoIncrement: true, primaryKey: true,
                    comment: 'Unique identifier for this version on this platform.',
                },
                version: { type: Sequelize.STRING(64), allowNull: false, comment: 'The worker version, such as 0.1.41.' },
                platform: { type: Sequelize.STRING(32), allowNull: false, comment: 'windows or linux.' },
                architecture: { type: Sequelize.STRING(32), allowNull: false, comment: 'Such as x86_64.' },
                manifest: {
                    type: Sequelize.JSONB, allowNull: false,
                    comment: 'The build\'s own release.json: its package, its installer, and every file an install downloads.',
                },
                added_at: {
                    type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW'),
                    comment: 'When it was given to MARP. The latest is the one offered for installing.',
                },
                added_by_user_id: {
                    type: Sequelize.INTEGER, allowNull: true,
                    references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL',
                    comment: 'Who gave it to MARP. Null when a script did.',
                },
            }, { transaction });
            await queryInterface.addConstraint('worker_versions', {
                fields: ['version', 'platform', 'architecture'], type: 'unique',
                name: 'worker_versions_version_platform_architecture_key', transaction,
            });
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        await queryInterface.dropTable('worker_versions');
    },
};
