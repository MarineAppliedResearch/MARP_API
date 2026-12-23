'use strict';
/**
 * The ROV's power and error logs as raw files (#405, 2026-12-23).
 *
 * - raw_files: two more kinds, `power` (the power system's volts, about one a second) and `errors`
 *   (what the ROV logged as an error, with the time).
 * - raw_readings: a `power` reading carries `power_v`; an `error` reading carries its `message`.
 * - position_samples: each processed second keeps the volts at that second.
 *
 * @fileoverview Migration for power and error logs.
 * @module migrations/positional-power-and-errors
 */

const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
const FILE_BEFORE = ['osd', 'sm', 'hypack'];
const READING_BEFORE = ['position', 'sensors'];

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await sequelize.query('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind', opts);
            await sequelize.query(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list([...FILE_BEFORE, 'power', 'errors'])}))`, opts);
            await sequelize.query('ALTER TABLE raw_readings DROP CONSTRAINT raw_readings_kind', opts);
            await sequelize.query(`ALTER TABLE raw_readings ADD CONSTRAINT raw_readings_kind CHECK (reading_kind IN (${list([...READING_BEFORE, 'power', 'error'])}))`, opts);
            await queryInterface.addColumn('raw_readings', 'power_v', { type: Sequelize.DOUBLE, allowNull: true }, opts);
            await queryInterface.addColumn('raw_readings', 'message', { type: Sequelize.TEXT, allowNull: true }, opts);
            await queryInterface.addColumn('position_samples', 'power_v', { type: Sequelize.DOUBLE, allowNull: true }, opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.removeColumn('position_samples', 'power_v', opts);
            await sequelize.query("DELETE FROM raw_readings WHERE reading_kind IN ('power', 'error')", opts);
            await queryInterface.removeColumn('raw_readings', 'message', opts);
            await queryInterface.removeColumn('raw_readings', 'power_v', opts);
            await sequelize.query('ALTER TABLE raw_readings DROP CONSTRAINT raw_readings_kind', opts);
            await sequelize.query(`ALTER TABLE raw_readings ADD CONSTRAINT raw_readings_kind CHECK (reading_kind IN (${list(READING_BEFORE)}))`, opts);
            await sequelize.query("DELETE FROM raw_files WHERE kind IN ('power', 'errors')", opts);
            await sequelize.query('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind', opts);
            await sequelize.query(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list(FILE_BEFORE)}))`, opts);
        });
    },
};
