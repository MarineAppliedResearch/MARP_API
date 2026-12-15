'use strict';

/**
 * Lines over transects, and the CTD's own readings (#393, R14 and R15).
 *
 * NOAA Express 2018 and OCNMS 2019 record a *line* -- a longer pass -- with *transects*
 * inside it, where CAMPA's "line" and the Gulf's "transect" are both what these files
 * call a transect. So a transect can now name its parent: a line pass on the same dive.
 * A line that runs across dives (NOAA's `Daisy_2`, dives 2-4) is one line pass per dive,
 * sharing its name. Sessions link to transects, never to a line.
 *
 * OCNMS numbers lines and transects 1, 2, 3 within one dive, so a transect is now unique
 * by dive, kind and label rather than by dive and label.
 *
 * The CTD is a separate instrument with its own clock rows, its own depth and its own
 * temperature, beside the ROV's. One row per dive per second, as recorded.
 *
 * Reversible. `down` removes the line passes first (their transects keep their rows and
 * lose only the parent link), because the old uniqueness cannot hold them; a re-run of
 * the loader puts them back.
 *
 * @fileoverview Migration adding line passes and the CTD table.
 * @module migrations/lines-over-transects-and-ctd
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };

            await queryInterface.addColumn('transects', 'parent_transect_id', {
                type: Sequelize.INTEGER, allowNull: true,
                references: { model: 'transects', key: 'id' }, onDelete: 'SET NULL',
            }, opts);
            await sequelize.query('ALTER TABLE transects DROP CONSTRAINT transects_kind', opts);
            await sequelize.query(
                "ALTER TABLE transects ADD CONSTRAINT transects_kind CHECK (kind IN ('survey', 'transit', 'line'))", opts);
            await queryInterface.removeIndex('transects', 'transects_dive_label', opts);
            await queryInterface.addIndex('transects', ['dive_id', 'kind', 'label'],
                { unique: true, name: 'transects_dive_kind_label', ...opts });

            await queryInterface.createTable('ctd_samples', {
                dive_id: {
                    type: Sequelize.INTEGER, allowNull: false, primaryKey: true,
                    references: { model: 'dives', key: 'id' }, onDelete: 'CASCADE',
                },
                recorded_at: { type: Sequelize.DATE, allowNull: false, primaryKey: true },
                temperature: { type: Sequelize.DOUBLE, allowNull: true },
                conductivity: { type: Sequelize.DOUBLE, allowNull: true },
                pressure: { type: Sequelize.DOUBLE, allowNull: true },
                depth_m: { type: Sequelize.DOUBLE, allowNull: true },
                dissolved_oxygen: { type: Sequelize.DOUBLE, allowNull: true },
                oxygen_saturation: { type: Sequelize.DOUBLE, allowNull: true },
                oxygen_percent: { type: Sequelize.DOUBLE, allowNull: true },
                salinity: { type: Sequelize.DOUBLE, allowNull: true },
                import_id: {
                    type: Sequelize.INTEGER, allowNull: true,
                    references: { model: 'imports', key: 'id' }, onDelete: 'SET NULL',
                },
                source_id: { type: Sequelize.INTEGER, allowNull: true },
            }, opts);
            await sequelize.query(
                "COMMENT ON TABLE ctd_samples IS 'The CTD''s readings, one row per dive per second (UTC), as recorded. Its own depth and temperature, beside the ROV''s in position_samples.'",
                opts);
            await sequelize.query(
                "COMMENT ON COLUMN transects.parent_transect_id IS 'The line pass on the same dive this transect sits inside (NOAA Express, OCNMS).'",
                opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.dropTable('ctd_samples', opts);
            await sequelize.query("DELETE FROM transects WHERE kind = 'line'", opts);
            await queryInterface.removeIndex('transects', 'transects_dive_kind_label', opts);
            await queryInterface.addIndex('transects', ['dive_id', 'label'], { unique: true, name: 'transects_dive_label', ...opts });
            await sequelize.query('ALTER TABLE transects DROP CONSTRAINT transects_kind', opts);
            await sequelize.query("ALTER TABLE transects ADD CONSTRAINT transects_kind CHECK (kind IN ('survey', 'transit'))", opts);
            await queryInterface.removeColumn('transects', 'parent_transect_id', opts);
        });
    },
};
