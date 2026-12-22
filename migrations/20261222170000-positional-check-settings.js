'use strict';
/**
 * The manual's check numbers as cruise settings (#405, 2026-12-22): the most a second may move
 * (2 m) and the deepest a second may be (700 m). The defaults stay the manual's; a cruise or a
 * dive can set its own, with a reason, like the processing settings.
 *
 * @fileoverview Migration allowing check limits in positional_settings.
 * @module migrations/positional-check-settings
 */

const KEYS = (list) => `CHECK (key IN (${list.map((k) => `'${k}'`).join(', ')}))`;

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key', { transaction });
            await sequelize.query(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key ${KEYS(['outlierLimitM', 'smoothWindow', 'maxDistanceM', 'maxDepthM'])}`, { transaction });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query(`DELETE FROM positional_settings WHERE key IN ('maxDistanceM', 'maxDepthM')`, { transaction });
            await sequelize.query('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key', { transaction });
            await sequelize.query(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key ${KEYS(['outlierLimitM', 'smoothWindow'])}`, { transaction });
        });
    },
};
