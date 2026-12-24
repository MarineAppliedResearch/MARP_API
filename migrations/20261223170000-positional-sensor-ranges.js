'use strict';
/**
 * Sensor ranges as cruise settings (#405, 2026-12-23): each end of each sensor's range on the
 * Check page -- temperatureMin, temperatureMax and so on -- set for a cruise or a dive with a
 * reason, like the other check numbers. MARP's starting ranges are in service/positional-qa.js.
 *
 * @fileoverview Migration allowing sensor range settings in positional_settings.
 * @module migrations/positional-sensor-ranges
 */

const KEYS = (list) => `CHECK (key IN (${list.map((k) => `'${k}'`).join(', ')}))`;
const BEFORE = ['outlierLimitM', 'smoothWindow', 'maxDistanceM', 'maxDepthM'];
// Written out rather than read from the service, so this migration means the same thing forever.
const SENSORS = ['temperature', 'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation'];
const RANGES = SENSORS.flatMap((s) => [`${s}Min`, `${s}Max`]);

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key', { transaction });
            await sequelize.query(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key ${KEYS([...BEFORE, ...RANGES])}`, { transaction });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query(`DELETE FROM positional_settings WHERE key IN (${RANGES.map((k) => `'${k}'`).join(', ')})`, { transaction });
            await sequelize.query('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key', { transaction });
            await sequelize.query(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key ${KEYS(BEFORE)}`, { transaction });
        });
    },
};
