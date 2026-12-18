'use strict';

/**
 * Still photos, and a Rugosity list (#393).
 *
 * Dudek 2022 records still photos taken from its tow: per photo, its site and habitat, counts
 * of what it shows (holes, tracks, feeding disturbances, shells), its size and laser scale, and
 * its area. They are not timed video observations, and MARP had nowhere to keep them, so they get
 * a table of their own. The photo's size and area are columns, as any still photo has them;
 * what a survey counts is its own, so the counts are `counts` (jsonb), and whatever else the file
 * records is `extra`. Each row names its import and source row, so a re-run adds nothing.
 *
 * NOAA SK 2014 records rugosity along each line -- None, Low, Medium, High -- beside its
 * substrate. A session whose type names a list reads against it (#223), so rugosity is a list of
 * its own, `Rugosity`, and those sessions are typed by it.
 *
 * Reversible. `down` drops the table, and removes the Rugosity entries no observation uses.
 *
 * @fileoverview Migration adding still_photos and the Rugosity species list.
 * @module migrations/still-photos-and-rugosity
 */

const RUGOSITY = ['None', 'Low', 'Medium', 'High'];

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.createTable('still_photos', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                project_id: {
                    type: Sequelize.INTEGER, allowNull: false,
                    references: { model: 'projects', key: 'project_id' }, onDelete: 'CASCADE',
                },
                site_id: {
                    type: Sequelize.INTEGER, allowNull: true,
                    references: { model: 'sites', key: 'id' }, onDelete: 'RESTRICT',
                },
                photo_id: { type: Sequelize.STRING(255), allowNull: false },
                habitat: { type: Sequelize.STRING(255), allowNull: true },
                length_cm: { type: Sequelize.DOUBLE, allowNull: true },
                width_cm: { type: Sequelize.DOUBLE, allowNull: true },
                area_m2: { type: Sequelize.DOUBLE, allowNull: true },
                counts: { type: Sequelize.JSONB, allowNull: true },
                note: { type: Sequelize.TEXT, allowNull: true },
                extra: { type: Sequelize.JSONB, allowNull: true },
                import_id: {
                    type: Sequelize.INTEGER, allowNull: false,
                    references: { model: 'imports', key: 'id' }, onDelete: 'CASCADE',
                },
                source_id: { type: Sequelize.STRING(64), allowNull: false },
            }, opts);
            await queryInterface.addIndex('still_photos', ['import_id', 'source_id'],
                { unique: true, name: 'still_photos_source', ...opts });
            await sequelize.query(
                "COMMENT ON TABLE still_photos IS 'Still photos a survey took, with what it counted in each (counts) and the photo''s size and area. Read from a file: import_id and source_id name the file and row.'",
                opts);

            for (const [i, comname] of RUGOSITY.entries()) {
                const [[had]] = await sequelize.query(
                    "SELECT comname FROM species WHERE species_list = 'Rugosity' AND taxserial = :taxserial",
                    { ...opts, replacements: { taxserial: i + 1 } });
                if (had) {
                    if (had.comname === comname) continue;
                    throw new Error(`Rugosity ${i + 1} is already "${had.comname}", not "${comname}"`);
                }
                await sequelize.query(
                    `INSERT INTO species (taxserial, species_list, comname, gui_display_name, is_active, created_at, updated_at)
                     VALUES (:taxserial, 'Rugosity', :comname, :comname, true, NOW(), NOW())`,
                    { ...opts, replacements: { taxserial: i + 1, comname } });
            }
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await queryInterface.dropTable('still_photos', { transaction });
            await sequelize.query(
                `DELETE FROM species sp WHERE sp.species_list = 'Rugosity'
                    AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.species_id = sp.id)`,
                { transaction });
        });
    },
};
