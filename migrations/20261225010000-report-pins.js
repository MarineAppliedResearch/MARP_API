'use strict';
/**
 * Pinned reports (#408, 2026-12-25). A test report's query and how it is drawn, kept so the
 * shared dashboard can run it again on every visit. One dashboard for everyone who runs
 * reports; nothing about the result is stored, only what to run.
 *
 * @fileoverview Migration for pinned reports.
 * @module migrations/report-pins
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable('report_pins', {
            id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
            title: { type: Sequelize.STRING(200), allowNull: false },
            // A key of the reports service's REPORTS ('density', 'map', ...).
            report_key: { type: Sequelize.STRING(40), allowNull: false },
            // The body POSTed to /api/v2/reports/:key: cruises, groupings and the report's options.
            query: { type: Sequelize.JSONB, allowNull: false },
            // The table or figure made from it, as the report builder keeps it; null draws its default.
            view: { type: Sequelize.JSONB, allowNull: true },
            preset: { type: Sequelize.STRING(200), allowNull: true },
            // Across the whole dashboard rather than half of it.
            wide: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
            position: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
            created_by_user_id: {
                type: Sequelize.INTEGER, allowNull: true,
                references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL',
            },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('report_pins');
    },
};
