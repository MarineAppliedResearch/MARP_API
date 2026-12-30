/**
 * The species picker's default layouts (#418): GET/PUT /api/v2/species/list/:list/layout.
 */
const db = require('../model');

const { QueryTypes } = db.Sequelize;
const runId = Date.now();
const LIST = `JestLayout${runId}`;
const ROUTE = `/api/v2/species/list/${LIST}/layout`;
const q = (sql, replacements = {}) => db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const ids = [];
const pictures = [];

beforeAll(async () => {
    for (const [i, extra] of [[1, { tab: 'Rockfish', order: '1' }], [2, { tab: 'Rockfish', order: '2' }]].entries()) {
        const [row] = await q(
            `INSERT INTO species (taxserial, comname, species, species_list, is_active, gui_maintab, gui_subtab, gui_main_tab_order, gui_sub_tab_order, gui_item_order, created_at, updated_at)
             VALUES (:tax, :name, :name, :list, true, :tab, 'Home', '2', '1', :order, NOW(), NOW()) RETURNING id`,
            { tax: 993000000 + i, name: `Jest Layout Fish ${runId}-${i}`, list: LIST, tab: extra[1].tab, order: extra[1].order }
        );
        ids.push(row.id);
    }
    for (const n of [1, 2]) {
        const [p] = await q(
            `INSERT INTO species_pictures (species_id, filename, content_type, byte_size, is_default, created_at, updated_at)
             VALUES (:id, :f, 'image/png', 1, :d, NOW(), NOW()) RETURNING id`,
            { id: ids[0], f: `jest-layout-${runId}-${n}.png`, d: n === 1 }
        );
        pictures.push(p.id);
    }
});

afterAll(async () => {
    await db.sequelize.query('DELETE FROM species_pictures WHERE id IN (:pictures)', { replacements: { pictures } });
    await db.sequelize.query('DELETE FROM species WHERE id IN (:ids)', { replacements: { ids } });
    await db.sequelize.query('DELETE FROM species_layouts WHERE species_list = :list', { replacements: { list: LIST } });
});

describe('species picker layouts (#418)', () => {
    it('starts at version 0', async () => {
        const res = await global.api.get(ROUTE);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ species_list: LIST, version: 0 });
    });

    it("promotes a layout: the species' gui columns, name and picture change, and the version goes up", async () => {
        const tiles = {
            [ids[0]]: { places: [{ tab: 'Home', sub: 'North', order: 1 }, { tab: 'Rockfish', sub: 'Home', order: 2 }], name: 'Jest renamed', picture: pictures[1] },
            [ids[1]]: { places: [{ tab: 'Rockfish', sub: 'Home', order: 1 }] },
        };
        const res = await global.api.put(ROUTE).send({ tiles });
        expect(res.status).toBe(200);
        expect(res.body.version).toBe(1);
        const [a] = await q('SELECT gui_home_order, gui_maintab, gui_item_order, gui_display_name FROM species WHERE id = :id', { id: ids[0] });
        expect(a).toEqual({ gui_home_order: '1', gui_maintab: 'Rockfish', gui_item_order: '2', gui_display_name: 'Jest renamed' });
        const pics = await q('SELECT id, is_default FROM species_pictures WHERE species_id = :id ORDER BY id', { id: ids[0] });
        expect(pics.map((p) => p.is_default)).toEqual([false, true]);
        expect((await global.api.put(ROUTE).send({ tiles: {} })).body.version).toBe(2);
    });

    it('refuses a species from another list, a picture of another species, and a tab with an underscore', async () => {
        expect((await global.api.put(ROUTE).send({ tiles: { 2147483000: { places: [] } } })).status).toBe(400);
        expect((await global.api.put(ROUTE).send({ tiles: { [ids[1]]: { picture: pictures[0] } } })).status).toBe(400);
        expect((await global.api.put(ROUTE).send({ tiles: { [ids[1]]: { places: [{ tab: 'Rock_fish', sub: 'Home', order: 1 }] } } })).status).toBe(400);
    });
});
