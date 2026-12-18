'use strict';

/**
 * The species the second delivery's California surveys record that MARP had no entry for (#393).
 *
 * Added retired (`is_active = false`), as the archived surveys' were
 * (20261216160000-species-from-the-archived-surveys): the old observations get a species, and
 * nothing new is offered for annotation.
 *
 * - DSC A 2018 records sponges by shape and colour (700-708) and gorgonian zoanthid by cover
 *   (710, 711), under its own codes; they join Inverts.
 * - PRNS 2009's boot sponge (47511, not MARP's UI boot sponge) and blood star join Inverts;
 *   NOAA SK 2014 and PRNS's UR fish (999997) joins Fish.
 * - NOAA SK 2014 records white-plumed anemone and UI Structure Forming as patches, which are
 *   kept in Habitat sessions: they join Habitat under the file's codes.
 * - Backside (Church Rock 2011) and Shell (Dudek 2022) are habitat classes with no code; they
 *   take the next codes after the archived surveys' (666017, 666018).
 *
 * A code already taken on a list by another name stops the migration rather than guessing.
 * `down` removes only rows no observation uses.
 *
 * @fileoverview Migration adding the second delivery's missing species.
 * @module migrations/species-from-the-second-delivery
 */

const SPECIES = [
    { list: 'Inverts', taxserial: 700, comname: 'UI lobed sponge (white)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 701, comname: 'UI lobed sponge (yellow)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 702, comname: 'UI branched sponge (white)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 703, comname: 'UI branched sponge (yellow)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 704, comname: 'UI branched sponge (orange)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 705, comname: 'UI vase sponge (white)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 706, comname: 'UI vase sponge (yellow)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 707, comname: 'UI lobed sponge (orange)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 708, comname: 'UI vase sponge (orange)', species: 'Porifera', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 710, comname: 'Gorgonian zoanthid (<50% cover)', species: 'Parazoanthus lucificum', group: 'Corals', type: 'invert' },
    { list: 'Inverts', taxserial: 711, comname: 'Gorgonian zoanthid (>50% cover)', species: 'Parazoanthus lucificum', group: 'Corals', type: 'invert' },
    { list: 'Inverts', taxserial: 47511, comname: 'Boot sponge', group: 'Sponges', type: 'invert' },
    { list: 'Inverts', taxserial: 157158, comname: 'Blood star', group: 'Sea Stars', type: 'invert' },
    { list: 'Fish', taxserial: 999997, comname: 'UR fish' },
    { list: 'Habitat', taxserial: 611773, comname: 'White-plumed anemone', species: 'Metridium farcimen', group: 'Anemones', type: 'invert patch' },
    { list: 'Habitat', taxserial: 228, comname: 'UI Structure Forming', type: 'invert patch' },
    { list: 'Habitat', taxserial: 666017, comname: 'Backside' },
    { list: 'Habitat', taxserial: 666018, comname: 'Shell' },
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
