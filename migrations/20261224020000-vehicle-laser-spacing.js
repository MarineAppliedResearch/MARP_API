'use strict';

/**
 * The distance between a ROV's two parallel lasers, per vehicle version: the scale for
 * calibrating screen width from frames where both dots show, and for laser sizing (#408).
 * Beagle's lasers are 10 cm apart.
 */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
            await run(`ALTER TABLE vehicle_versions ADD COLUMN laser_spacing_m double precision
                         CHECK (laser_spacing_m > 0)`);
            await run(`COMMENT ON COLUMN vehicle_versions.laser_spacing_m IS
                         'Distance between the two parallel lasers, in metres. Null when not recorded.'`);
            await run(`UPDATE vehicle_versions SET laser_spacing_m = 0.10
                         WHERE vehicle_id = (SELECT id FROM vehicles WHERE name = 'Beagle')`);
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('ALTER TABLE vehicle_versions DROP COLUMN laser_spacing_m');
    },
};
