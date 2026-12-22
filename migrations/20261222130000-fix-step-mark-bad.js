'use strict';
/**
 * A second kind of fix step: marking readings bad by a rule and filling them (#405, R8).
 *
 * `mark_bad` finds readings by a rule on any column -- a comparison, outside a range, jumping, or
 * unchanged for several seconds -- and clears the columns it names, so processing fills them by
 * interpolation, or holds the last good value. The definition is JSON; only the list of kinds the
 * table accepts changes here.
 *
 * @fileoverview Migration allowing mark_bad fix steps.
 * @module migrations/fix-step-mark-bad
 */

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query('ALTER TABLE positional_fix_steps DROP CONSTRAINT positional_fix_steps_kind', { transaction });
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_kind CHECK (kind IN ('time_offset', 'mark_bad'))`, { transaction });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query(`DELETE FROM positional_fix_steps WHERE kind = 'mark_bad'`, { transaction });
            await sequelize.query('ALTER TABLE positional_fix_steps DROP CONSTRAINT positional_fix_steps_kind', { transaction });
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_kind CHECK (kind IN ('time_offset'))`, { transaction });
        });
    },
};
