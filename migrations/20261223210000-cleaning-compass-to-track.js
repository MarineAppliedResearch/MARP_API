'use strict';
/**
 * A second kind of cleaning decision (#405, 2026-12-23): `compass_to_track` sets the ROV's heading,
 * over the decision's stretches, to the direction the track is moving. The first kind, `remove`, is
 * what every decision so far has been: the seconds removed and redrawn as a straight line.
 *
 * @fileoverview Migration for compass-to-track cleaning decisions.
 * @module migrations/cleaning-compass-to-track
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.addColumn('cleaning_decisions', 'kind', { type: Sequelize.TEXT, allowNull: false, defaultValue: 'remove' }, opts);
            await sequelize.query("ALTER TABLE cleaning_decisions ADD CONSTRAINT cleaning_decisions_kind CHECK (kind IN ('remove', 'compass_to_track'))", opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await sequelize.query("DELETE FROM cleaning_decisions WHERE kind = 'compass_to_track'", opts);
            await sequelize.query('ALTER TABLE cleaning_decisions DROP CONSTRAINT cleaning_decisions_kind', opts);
            await queryInterface.removeColumn('cleaning_decisions', 'kind', opts);
        });
    },
};
