/**
 * The latest released version of each MARP client application (#261).
 *
 * One row per application, keyed by the id the application sends (the annotation GUI
 * is `Video_Processing_GUI`). Nothing is seeded: an application with no row is
 * "not registered", and an administrator publishes a version when a release goes out.
 *
 * A new table only. No existing row is touched, so no data-integrity guard.
 *
 * Refs #261.
 */

'use strict';

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable('application_versions', {
            app_id: {
                type: Sequelize.STRING(100),
                allowNull: false,
                primaryKey: true,
            },
            latest_version: {
                type: Sequelize.STRING(32),
                allowNull: false,
            },
            release_notes: {
                type: Sequelize.TEXT,
                allowNull: true,
            },
            // Free text rather than a URL: the GUI is shared from a network folder.
            download_url: {
                type: Sequelize.TEXT,
                allowNull: true,
            },
            published_by_user_id: {
                type: Sequelize.INTEGER,
                allowNull: true,
                references: { model: 'users', key: 'user_id' },
                onDelete: 'SET NULL',
                onUpdate: 'CASCADE',
            },
            published_at: {
                type: Sequelize.DATE,
                allowNull: false,
                defaultValue: Sequelize.literal('NOW()'),
            },
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('application_versions');
    },
};
