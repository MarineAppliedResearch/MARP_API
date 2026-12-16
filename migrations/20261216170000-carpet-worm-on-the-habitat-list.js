'use strict';

/**
 * UI carpet worm joins the Habitat list (#393).
 *
 * CIMPA 2014 and 2015 record it as an invertebrate patch, and patches are kept in Habitat
 * sessions; MARP has it only on Inverts. It joins Habitat under the code it has there (36),
 * retired like the other archived species (see 20261216160000-species-from-the-archived-surveys).
 * A code already taken on Habitat by another name stops the migration; `down` removes the
 * row only while no observation uses it.
 *
 * @fileoverview Migration adding UI carpet worm to the Habitat species list.
 * @module migrations/carpet-worm-on-the-habitat-list
 */

const S = {
    list: 'Habitat', taxserial: 36, comname: 'UI carpet worm', species: 'Unidentified worm (carpet)',
    group: 'Worms', type: 'invert patch',
};

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const [[had]] = await sequelize.query(
                'SELECT comname FROM species WHERE species_list = :list AND taxserial = :taxserial',
                { transaction, replacements: S });
            if (had) {
                if (had.comname?.toLowerCase() === S.comname.toLowerCase()) return;
                throw new Error(`${S.list} ${S.taxserial} is already "${had.comname}", not "${S.comname}"`);
            }
            await sequelize.query(
                `INSERT INTO species (taxserial, species_list, comname, gui_display_name, species, report_group,
                                      observation_type, is_active, created_at, updated_at)
                 VALUES (:taxserial, :list, :comname, :comname, :species, :group, :type, false, NOW(), NOW())`,
                { transaction, replacements: S });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query(
            `DELETE FROM species sp WHERE sp.species_list = :list AND sp.taxserial = :taxserial AND sp.is_active = false
                AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.species_id = sp.id)`,
            { replacements: S });
    },
};
