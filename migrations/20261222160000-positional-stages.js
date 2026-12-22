'use strict';
/**
 * Process as stages (#405, 2026-12-22).
 *
 * - positional_runs.stages: what each stage did on the run (counts, longest stretches) and its
 *   check, so the Process page can show every dive against every stage.
 * - positional_stage_reviews: somebody looked at a stage on a run and says it is right. Kept
 *   against the run, so a later change to what went into the dive asks for another look.
 * - positional_settings: a processing setting (largest move in a second, the smoothing window)
 *   changed for the whole cruise, one dive, or a stretch of a dive, with who and why. Changing
 *   one withdraws the old row; nothing is deleted.
 *
 * @fileoverview Migration for stage results, stage reviews and processing settings.
 * @module migrations/positional-stages
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const user = () => ({ type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL' });
            const now = { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') };
            await queryInterface.addColumn('positional_runs', 'stages', { type: Sequelize.JSONB, allowNull: false, defaultValue: {} }, opts);

            await queryInterface.createTable('positional_stage_reviews', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                dive_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dives', key: 'id' }, onDelete: 'CASCADE' },
                run_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_runs', key: 'id' }, onDelete: 'SET NULL' },
                stage: { type: Sequelize.STRING, allowNull: false },
                note: { type: Sequelize.TEXT, allowNull: true },
                reviewed_by_user_id: user(),
                reviewed_at: now,
            }, opts);
            await queryInterface.addIndex('positional_stage_reviews', ['dive_id', 'stage'], { name: 'positional_stage_reviews_dive_stage', ...opts });

            await queryInterface.createTable('positional_settings', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                project_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'projects', key: 'project_id' }, onDelete: 'CASCADE' },
                scope: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
                key: { type: Sequelize.STRING, allowNull: false },
                value: { type: Sequelize.DOUBLE, allowNull: false },
                reason: { type: Sequelize.TEXT, allowNull: false },
                created_by_user_id: user(),
                created_at: now,
                withdrawn_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_by_user_id: user(),
                withdrawn_reason: { type: Sequelize.TEXT, allowNull: true },
            }, opts);
            await sequelize.query(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key CHECK (key IN ('outlierLimitM', 'smoothWindow'))`, opts);
            await queryInterface.addIndex('positional_settings', ['project_id'], { name: 'positional_settings_project', ...opts });
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('positional_settings');
        await queryInterface.dropTable('positional_stage_reviews');
        await queryInterface.removeColumn('positional_runs', 'stages');
    },
};
