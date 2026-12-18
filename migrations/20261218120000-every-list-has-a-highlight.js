/**
 * Puts a Highlight item on every species list the annotation GUI records against.
 *
 * A highlight is a stretch of video somebody wants to keep as a clip: the GUI's
 * Start HL and Stop HL buttons record it as an ordinary observation of this item,
 * with a TC, an ETC and a note, and the session's highlights are exported as one
 * video. Recorded as a species, by decision on #396, rather than a new column.
 *
 * **No tab and no home order, deliberately.** The GUI draws a button only for an
 * item with one or the other, and a highlight is started and stopped from the
 * keyboard, never picked like a species -- a button would make one with no end.
 *
 * One taxserial on every list, so the GUI and the export can tell a highlight
 * apart without knowing the list. Each list gets the item only when it has neither
 * the taxserial nor the name, so running twice adds nothing; a list that already
 * uses the number for something else stops the migration rather than share it.
 * A list with no rows here is skipped rather than invented.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Migration adding the Highlight item to the GUI's species lists.
 * @author Isaac Travers
 * @module migrations/every-list-has-a-highlight
 */

'use strict';

const { QueryTypes } = require('sequelize');
const { guardDataIntegrity } = require('../db/data-integrity');

// The lists the GUI's session types read. A copy rather than db/species-lists.js:
// a migration records what was run, and a later edit there must not change it.
const LISTS = ['Fish', 'Inverts', 'GULF_Fish', 'GULF_Inverts', 'Habitat', 'Substrate_60Seconds', 'MarineDebris'];

const NAME = 'Highlight';

// A local code beside the other invented ones (UI fish is 999999, YOY 999996).
const TAXSERIAL = 999990;

/** @type {Object} */
module.exports = {
    /**
     * Inserts the Highlight item on each list that has rows and lacks it.
     *
     * @async
     * @param {Object} queryInterface - Sequelize QueryInterface.
     * @returns {Promise<void>} Resolves once every list has it.
     * @throws {Error} If a list already uses the taxserial for another item.
     */
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            await guardDataIntegrity({
                sequelize,
                transaction,
                label: 'highlight item',
                tables: ['species'],
                work: async () => {
                    for (const list of LISTS) {
                        const [present] = await sequelize.query(
                            'SELECT count(*)::int AS n FROM species WHERE species_list = :list',
                            { replacements: { list }, type: QueryTypes.SELECT, transaction }
                        );

                        if (present.n === 0) {
                            console.log(`[highlight item] ${list}: no such list here, skipped`);
                            continue;
                        }

                        const existing = await sequelize.query(
                            `SELECT id, taxserial, comname FROM species
                              WHERE species_list = :list
                                AND (taxserial = :taxserial OR lower(comname) = lower(:name))`,
                            { replacements: { list, taxserial: TAXSERIAL, name: NAME }, type: QueryTypes.SELECT, transaction }
                        );

                        const clash = existing.find(
                            (r) => Number(r.taxserial) === TAXSERIAL && r.comname.toLowerCase() !== NAME.toLowerCase()
                        );

                        // The same number under another name is a different item.
                        if (clash) {
                            throw new Error(`${list} taxserial ${TAXSERIAL} is already '${clash.comname}' (id ${clash.id})`);
                        }

                        if (existing.length > 0) {
                            console.log(`[highlight item] ${list}: already present (id ${existing[0].id})`);
                            continue;
                        }

                        await sequelize.query(
                            `INSERT INTO species (taxserial, comname, gui_display_name, species_list,
                                                  is_active, created_at, updated_at)
                             VALUES (:taxserial, :name, :name, :list, true, NOW(), NOW())`,
                            { replacements: { list, taxserial: TAXSERIAL, name: NAME }, transaction }
                        );

                        console.log(`[highlight item] ${list}: added`);
                    }
                },
            });

            await transaction.commit();
        } catch (err) {
            await transaction.rollback();
            throw err;
        }
    },

    /**
     * Removes the Highlight items, unless an observation already records one.
     *
     * @async
     * @param {Object} queryInterface - Sequelize QueryInterface.
     * @returns {Promise<void>} Resolves once they are gone.
     * @throws {Error} If any observation is a highlight.
     */
    async down(queryInterface) {
        const { sequelize } = queryInterface;

        // An observation names its item by taxserial and comname with no foreign
        // key, so the integrity guard cannot see this loss; refuse it here.
        const [used] = await sequelize.query(
            'SELECT count(*)::int AS n FROM observations WHERE taxserial = :taxserial AND lower(comname) = lower(:name)',
            { replacements: { taxserial: TAXSERIAL, name: NAME }, type: QueryTypes.SELECT }
        );

        if (used.n > 0) {
            throw new Error(`${used.n} observation(s) are highlights; not removing the Highlight item`);
        }

        await sequelize.query(
            'DELETE FROM species WHERE species_list IN (:lists) AND taxserial = :taxserial AND comname = :name',
            { replacements: { lists: LISTS, taxserial: TAXSERIAL, name: NAME } }
        );
    },
};
