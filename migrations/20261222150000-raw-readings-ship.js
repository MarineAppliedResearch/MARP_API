'use strict';
/**
 * The ship's own position beside the ROV's (#405, R10a).
 *
 * The SM logs record the ship's GPS position, heading, satellites and GPS mode on every line as
 * well as the ROV's tracking fix; the reader used to drop them. They are optional readings a
 * column mapping can name, kept as the file gives them and never processed.
 *
 * @fileoverview Migration adding the ship's readings to raw_readings.
 * @module migrations/raw-readings-ship
 */

const COLUMNS = ['ship_x', 'ship_y', 'ship_heading', 'ship_satellites', 'ship_gps_mode'];

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            for (const c of COLUMNS) await queryInterface.addColumn('raw_readings', c, { type: Sequelize.DOUBLE, allowNull: true }, { transaction });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            for (const c of COLUMNS) await queryInterface.removeColumn('raw_readings', c, { transaction });
        });
    },
};
