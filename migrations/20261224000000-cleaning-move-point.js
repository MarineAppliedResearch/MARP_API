'use strict';
/**
 * A third kind of cleaning decision (#405, 2026-12-23): `move_point` puts one second -- usually a
 * line's first or last, which can never be removed -- where the person dragged it on the map. Its
 * one stretch is that second, and the stretch's `via` holds the new position ([{x, y}], UTM).
 *
 * @fileoverview Migration for move-point cleaning decisions.
 * @module migrations/cleaning-move-point
 */

const set = (kinds) => `ALTER TABLE cleaning_decisions ADD CONSTRAINT cleaning_decisions_kind CHECK (kind IN (${kinds.map((k) => `'${k}'`).join(', ')}))`;

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query('ALTER TABLE cleaning_decisions DROP CONSTRAINT cleaning_decisions_kind', { transaction });
            await sequelize.query(set(['remove', 'compass_to_track', 'move_point']), { transaction });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query("DELETE FROM cleaning_decisions WHERE kind = 'move_point'", { transaction });
            await sequelize.query('ALTER TABLE cleaning_decisions DROP CONSTRAINT cleaning_decisions_kind', { transaction });
            await sequelize.query(set(['remove', 'compass_to_track']), { transaction });
        });
    },
};
