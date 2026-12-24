'use strict';
/**
 * "This dive is cleaned" (#405): somebody has been through the dive on its map and says the
 * cleaning is finished.
 *
 * A mark is kept against the run it was made on, so that when an earlier step changes the dive
 * (a fix, the source, the settings) the mark shows as needing another look rather than quietly
 * standing. Taking a mark back keeps it, with who and why, like every other decision here.
 *
 * @fileoverview Migration creating dive_cleaned_marks.
 * @module migrations/dive-cleaned-marks
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const user = () => ({ type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL' });
            await queryInterface.createTable('dive_cleaned_marks', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                dive_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dives', key: 'id' }, onDelete: 'CASCADE' },
                made_on_run_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_runs', key: 'id' }, onDelete: 'SET NULL' },
                note: { type: Sequelize.TEXT, allowNull: true },
                marked_by_user_id: user(),
                marked_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
                withdrawn_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_by_user_id: user(),
                withdrawn_reason: { type: Sequelize.TEXT, allowNull: true },
            }, opts);
            await queryInterface.addIndex('dive_cleaned_marks', ['dive_id'], { name: 'dive_cleaned_marks_dive_id', ...opts });
            // One mark in force per dive; the taken-back ones stay as the record.
            await sequelize.query('CREATE UNIQUE INDEX dive_cleaned_marks_one ON dive_cleaned_marks (dive_id) WHERE withdrawn_at IS NULL', opts);
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('dive_cleaned_marks');
    },
};
