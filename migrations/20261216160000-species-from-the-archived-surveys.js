'use strict';

/**
 * The species the archived surveys record that MARP had no entry for (#393).
 *
 * Added retired (`is_active = false`): they belong to their list so the old observations
 * have a species, but they are not offered for annotation -- no new button appears in the
 * GUI, and the lists in `seed-data/species/lists` stay what they are.
 *
 * - Invertebrate patches are kept in Habitat sessions, so squid eggs, hydrocoral and
 *   Lophelia join the Habitat list under the codes they already have on Inverts.
 * - Asphalt and net are habitat classes the files record with no code; they take the
 *   next codes after MARP's own habitat classes (666001-666012).
 * - UI jelly and UI nudibranch complex join Inverts under the files' codes.
 * - Ellisella, the genus, joins GULF_Inverts under the code whose branched and
 *   unbranched forms (5228501, 5228502) it already has.
 *
 * A code already taken on a list by another name stops the migration rather than
 * guessing. `down` removes only rows no observation uses.
 *
 * @fileoverview Migration adding the archived surveys' missing species.
 * @module migrations/species-from-the-archived-surveys
 */

const SPECIES = [
    { list: 'Habitat', taxserial: 106, comname: 'California market squid eggs', species: 'Loligo opalescens (eggs)', level: 'species', group: 'Cephalopods', type: 'invert patch' },
    { list: 'Habitat', taxserial: 50925, comname: 'California hydrocoral', species: 'Stylaster californicus', level: 'species', group: 'Corals', type: 'invert patch' },
    { list: 'Habitat', taxserial: 53705, comname: 'Lophelia complex', species: 'Lophelia pertusa or prolifera', level: 'complex', group: 'Corals', type: 'invert patch' },
    { list: 'Habitat', taxserial: 666013, comname: 'Old Asphalt' },
    { list: 'Habitat', taxserial: 666014, comname: 'Fresh Asphalt' },
    { list: 'Habitat', taxserial: 666015, comname: 'Active Asphalt' },
    { list: 'Habitat', taxserial: 666016, comname: 'Net' },
    { list: 'Inverts', taxserial: 226, comname: 'UI jelly', species: 'Unidentified jelly', group: 'Other Inverts', type: 'invert' },
    { list: 'Inverts', taxserial: 78129, comname: 'UI nudibranch complex', species: 'Unidentified Nudibranchia', level: 'complex', group: 'Nudibranchs & Seahares', type: 'invert' },
    { list: 'GULF_Inverts', taxserial: 52285, comname: 'Ellisella', species: 'Ellisella', level: 'Genus', group: 'Corals', region: 'Gulf' },
];

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            for (const s of SPECIES) {
                const [[had]] = await sequelize.query(
                    'SELECT comname FROM species WHERE species_list = :list AND taxserial = :taxserial',
                    { transaction, replacements: s });
                if (had) {
                    // Already there under this name (a re-run, or added by hand): nothing to do.
                    if (had.comname?.toLowerCase() === s.comname.toLowerCase()) continue;
                    throw new Error(`${s.list} ${s.taxserial} is already "${had.comname}", not "${s.comname}"`);
                }
                await sequelize.query(
                    `INSERT INTO species (taxserial, species_list, comname, gui_display_name, species, taxonomic_level,
                                          report_group, observation_type, region, is_active, created_at, updated_at)
                     VALUES (:taxserial, :list, :comname, :comname, :species, :level, :group, :type, :region, false, NOW(), NOW())`,
                    { transaction, replacements: { species: null, level: null, group: null, type: null, region: null, ...s } });
            }
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            for (const s of SPECIES) {
                await sequelize.query(
                    `DELETE FROM species sp WHERE sp.species_list = :list AND sp.taxserial = :taxserial AND sp.is_active = false
                        AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.species_id = sp.id)`,
                    { transaction, replacements: s });
            }
        });
    },
};
