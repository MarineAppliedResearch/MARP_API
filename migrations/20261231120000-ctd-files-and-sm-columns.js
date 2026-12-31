'use strict';
/**
 * CTD files as raw files, and the rest of the SM log's columns (#405, 2026-12-31).
 *
 * - raw_files: one more kind, `ctd` (Sea-Bird's converted files, several readings a second).
 * - raw_readings: a `ctd` reading, with `pressure` and `oxygen_saturation` (ml/l, what the water could
 *   hold; the percentage is `o2_saturation`, as for the ROV's own sensor).
 * - raw_readings: from the SM log, `hypack_line` (the line Hypack was set to) and `speed`.
 *
 * @fileoverview Migration for CTD files and the SM log's remaining columns.
 * @module migrations/ctd-files-and-sm-columns
 */

const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
const FILE_BEFORE = ['osd', 'sm', 'hypack', 'power', 'errors'];
const READING_BEFORE = ['position', 'sensors', 'power', 'error'];
const kinds = (table, column, xs) => `ALTER TABLE ${table} ADD CONSTRAINT ${table}_kind CHECK (${column} IN (${list(xs)}))`;

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await sequelize.query('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind', opts);
            await sequelize.query(kinds('raw_files', 'kind', [...FILE_BEFORE, 'ctd']), opts);
            await sequelize.query('ALTER TABLE raw_readings DROP CONSTRAINT raw_readings_kind', opts);
            await sequelize.query(kinds('raw_readings', 'reading_kind', [...READING_BEFORE, 'ctd']), opts);
            for (const c of ['pressure', 'oxygen_saturation', 'speed']) await queryInterface.addColumn('raw_readings', c, { type: Sequelize.DOUBLE, allowNull: true }, opts);
            await queryInterface.addColumn('raw_readings', 'hypack_line', { type: Sequelize.TEXT, allowNull: true }, opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            for (const c of ['hypack_line', 'speed', 'oxygen_saturation', 'pressure']) await queryInterface.removeColumn('raw_readings', c, opts);
            await sequelize.query("DELETE FROM raw_readings WHERE reading_kind = 'ctd'", opts);
            await sequelize.query('ALTER TABLE raw_readings DROP CONSTRAINT raw_readings_kind', opts);
            await sequelize.query(kinds('raw_readings', 'reading_kind', READING_BEFORE), opts);
            await sequelize.query("DELETE FROM raw_files WHERE kind = 'ctd'", opts);
            await sequelize.query('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind', opts);
            await sequelize.query(kinds('raw_files', 'kind', FILE_BEFORE), opts);
        });
    },
};
