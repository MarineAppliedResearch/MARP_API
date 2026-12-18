/**
 * Every species list the annotation GUI records against carries a Highlight item (#396).
 *
 * The migrations have already run against this database, so these read the result
 * through the API the GUI loads its lists from, then run `up` again to show a database
 * that already has the item is left exactly as it was.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Tests for the Highlight item migration.
 * @module tests/highlight-species
 */

const { QueryTypes } = require('sequelize');

const db = require('../model');
const migration = require('../migrations/20261218120000-every-list-has-a-highlight');

/** The lists the GUI's session types read. */
const LISTS = ['Fish', 'Inverts', 'GULF_Fish', 'GULF_Inverts', 'Habitat', 'Substrate_60Seconds', 'MarineDebris'];

/** The Highlight rows as they stand, in list order. */
const currentRows = () => db.sequelize.query(
    `SELECT id, species_list, taxserial, comname, updated_at FROM species
      WHERE lower(comname) = 'highlight' ORDER BY species_list`,
    { type: QueryTypes.SELECT }
);

describe('The Highlight item', () => {
    test.each(LISTS)('is on the %s list the GUI loads, once, with no button', async (list) => {
        const res = await global.api.get(`/api/v2/species/list/${list}`);

        expect(res.status).toBe(200);

        const highlights = res.body.filter((r) => String(r.comname).toLowerCase() === 'highlight');

        expect(highlights).toHaveLength(1);
        expect(Number(highlights[0].taxserial)).toBe(999990);
        // No tab and no home order is what keeps the GUI from drawing a button for it.
        expect(highlights[0].gui_maintab).toBeNull();
        expect(highlights[0].gui_home_order).toBeNull();
    });

    test('running it again on a database that has it changes nothing', async () => {
        const before = await currentRows();

        await migration.up(db.sequelize.getQueryInterface());

        expect(await currentRows()).toEqual(before);
    });
});
