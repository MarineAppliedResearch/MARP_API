/**
 * A species added to a list from the species picker's Edit layout (#418):
 * POST /api/v2/species/list/:list/entries. One MARP has on another list is copied onto this one;
 * one MARP does not have is made here, with a negative taxserial when it has no ITIS number.
 *
 * Seeds its own two lists, so it says nothing about the real ones.
 */
'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `species-entries-${Date.now()}`;
const FROM = `${TAG}-from`;
const TO = `${TAG}-to`;
let source;

beforeAll(async () => {
    [source] = await q(`INSERT INTO species (taxserial, itis_tsn, comname, species, species_list, gui_maintab, gui_display_name, created_at, updated_at)
                         VALUES (157133, 157133, 'Bat star', 'Patiria miniata', :list, 'Echinoderms', 'Bat Star', NOW(), NOW()) RETURNING *`, { list: FROM });
});

afterAll(async () => {
    await q('DELETE FROM species WHERE species_list IN (:lists)', { lists: [FROM, TO] });
});

const add = (body) => global.api.post(`/api/v2/species/list/${encodeURIComponent(TO)}/entries`).send(body);

describe('adding a species to a list', () => {
    test('copies one from another list onto this one, on the tab it was added from', async () => {
        const res = await add({ from: source.id, tab: 'Other', sub: 'Other' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ species_list: TO, comname: 'Bat star', species: 'Patiria miniata', taxserial: 157133, gui_maintab: 'Other', gui_display_name: 'Bat Star' });
        expect(res.body.id).not.toBe(source.id);
    });

    test('will not copy the same one twice', async () => {
        const res = await add({ from: source.id, tab: 'Other' });
        expect(res.status).toBe(409);
    });

    test('makes a new one, numbered below zero when it has no ITIS number', async () => {
        const first = await add({ comname: 'New critter', species: 'Novus one', tab: 'Other' });
        const second = await add({ comname: 'Newer critter', tab: 'Other' });
        expect(first.body).toMatchObject({ species_list: TO, comname: 'New critter', taxserial: -1, itis_tsn: null });
        expect(second.body.taxserial).toBe(-2);
        const withItis = await add({ comname: 'Known critter', itisTsn: 999001, tab: 'Other' });
        expect(withItis.body).toMatchObject({ taxserial: 999001, itis_tsn: 999001 });
    });

    test('refuses a new one with no name, and one copied from nowhere', async () => {
        expect((await add({ comname: '  ' })).status).toBe(400);
        expect((await add({ from: 999999999 })).status).toBe(404);
    });
});
