'use strict';
/**
 * A cleaning decision covers one or more stretches of seconds (#405, R11).
 *
 * On the cleaning map a person can draw a box over a tangle of track, and a box can catch
 * seconds from more than one pass. Confirming it is still one decision -- one person, one moment,
 * one reason, one undo -- so the seconds move to a table of their own, a stretch per row.
 *
 * `made_on_run_id` is the run the person was looking at when they cleaned. When a later run used
 * different corrections, settings or source, the lines the decision touches are flagged for
 * another look (R12). When somebody looks again and the decision still stands, `checked_on_run_id`
 * records the run they checked it against, with who and when, and the flag clears until the next
 * change.
 *
 * Existing decisions keep their seconds: each becomes one stretch. `down` puts them back,
 * widening a decision with several stretches to their first and last second -- the only shape
 * the old columns can hold.
 *
 * @fileoverview Migration moving cleaning decisions' seconds into stretches.
 * @module migrations/cleaning-stretches
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.createTable('cleaning_stretches', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
                decision_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'cleaning_decisions', key: 'id' }, onDelete: 'CASCADE' },
                start_utc: { type: Sequelize.DATE, allowNull: false },
                end_utc: { type: Sequelize.DATE, allowNull: false },
            }, opts);
            await sequelize.query('ALTER TABLE cleaning_stretches ADD CONSTRAINT cleaning_stretches_order CHECK (start_utc <= end_utc)', opts);
            await queryInterface.addIndex('cleaning_stretches', ['decision_id'], { name: 'cleaning_stretches_decision_id', ...opts });

            await sequelize.query(`INSERT INTO cleaning_stretches (decision_id, start_utc, end_utc)
                                   SELECT id, start_utc, end_utc FROM cleaning_decisions`, opts);
            await sequelize.query('ALTER TABLE cleaning_decisions DROP CONSTRAINT cleaning_decisions_order', opts);
            await queryInterface.removeColumn('cleaning_decisions', 'start_utc', opts);
            await queryInterface.removeColumn('cleaning_decisions', 'end_utc', opts);

            await queryInterface.addColumn('cleaning_decisions', 'made_on_run_id', {
                type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_runs', key: 'id' }, onDelete: 'SET NULL',
            }, opts);
            await queryInterface.addColumn('cleaning_decisions', 'checked_on_run_id', {
                type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_runs', key: 'id' }, onDelete: 'SET NULL',
            }, opts);
            await queryInterface.addColumn('cleaning_decisions', 'checked_by_user_id', {
                type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL',
            }, opts);
            await queryInterface.addColumn('cleaning_decisions', 'checked_at', { type: Sequelize.DATE, allowNull: true }, opts);
        });
    },

    async down(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            for (const c of ['checked_at', 'checked_by_user_id', 'checked_on_run_id', 'made_on_run_id']) {
                await queryInterface.removeColumn('cleaning_decisions', c, opts);
            }
            await queryInterface.addColumn('cleaning_decisions', 'start_utc', { type: Sequelize.DATE, allowNull: true }, opts);
            await queryInterface.addColumn('cleaning_decisions', 'end_utc', { type: Sequelize.DATE, allowNull: true }, opts);
            await sequelize.query(`UPDATE cleaning_decisions c SET start_utc = s.first, end_utc = s.last
                                     FROM (SELECT decision_id, MIN(start_utc) AS first, MAX(end_utc) AS last
                                             FROM cleaning_stretches GROUP BY decision_id) s
                                    WHERE s.decision_id = c.id`, opts);
            // A decision with no stretches cannot be expressed in the old shape.
            await sequelize.query('DELETE FROM cleaning_decisions WHERE start_utc IS NULL', opts);
            await sequelize.query('ALTER TABLE cleaning_decisions ALTER COLUMN start_utc SET NOT NULL, ALTER COLUMN end_utc SET NOT NULL', opts);
            await sequelize.query('ALTER TABLE cleaning_decisions ADD CONSTRAINT cleaning_decisions_order CHECK (start_utc <= end_utc)', opts);
            await queryInterface.dropTable('cleaning_stretches', opts);
        });
    },
};
