/**
 * The shared dashboard's pinned reports (#408).
 *
 * A pin keeps a report's query and how it is drawn; what matters is that a bad query is refused
 * at pinning, as running it would refuse it, and that renaming, widening, ordering and unpinning
 * are what is stored. Runs against the app in-process and the dev database; the cruise and
 * every pin made here are removed afterwards.
 *
 * @module tests/report-pins
 */

const db = require('../model');

const { QueryTypes } = db.Sequelize;
const made = [];
let project;

beforeAll(async () => {
    // The pin only needs a cruise that exists. Its own, because a new database has none (#422).
    [{ id: project }] = await db.sequelize.query(
        `INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id AS id`,
        { replacements: { name: `jest-report-pins-${process.pid}-${Date.now()}` }, type: QueryTypes.SELECT });
});
afterAll(async () => {
    if (made.length) await db.sequelize.query('DELETE FROM report_pins WHERE id IN (:made)', { replacements: { made } });
    if (project) await db.sequelize.query('DELETE FROM projects WHERE project_id = :project', { replacements: { project } });
});

const pin = async (body) => {
    const res = await global.api.post('/api/v2/report-pins').send(body);
    if (res.body.id) made.push(res.body.id);
    return res;
};

describe('pinning a report', () => {
    test('keeps the query, the view and who pinned it', async () => {
        const res = await pin({ title: ' Effort by cruise ', report: 'effort', query: { projects: [project], groupBy: ['cruise'] }, view: { type: 'bar', x: 'g0' }, preset: 'A preset' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ title: 'Effort by cruise', report: 'effort', query: { projects: [project], groupBy: ['cruise'] }, view: { type: 'bar', x: 'g0' }, preset: 'A preset', wide: false });
        expect(res.body.pinned_by).toBeTruthy();
    });

    test('refuses a report that does not exist, a query with no cruise, and no title', async () => {
        expect((await pin({ title: 'x', report: 'nonsense', query: { projects: [project] } })).status).toBe(400);
        expect((await pin({ title: 'x', report: 'effort', query: { projects: [] } })).status).toBe(400);
        expect((await pin({ title: '  ', report: 'effort', query: { projects: [project] } })).status).toBe(400);
    });
});

describe('changing the dashboard', () => {
    test('renames, widens and redraws a pin, keeping what was left out', async () => {
        const { body: p } = await pin({ title: 'Before', report: 'counts', query: { projects: [project] } });
        const res = await global.api.patch(`/api/v2/report-pins/${p.id}`).send({ title: 'After', wide: true });
        expect(res.body).toMatchObject({ title: 'After', wide: true, report: 'counts', view: null });
        const again = await global.api.patch(`/api/v2/report-pins/${p.id}`).send({ view: { type: 'table' } });
        expect(again.body).toMatchObject({ title: 'After', wide: true, view: { type: 'table' } });
    });

    test('puts pins in the order given', async () => {
        const a = (await pin({ title: 'A', report: 'effort', query: { projects: [project] } })).body.id;
        const b = (await pin({ title: 'B', report: 'effort', query: { projects: [project] } })).body.id;
        const res = await global.api.put('/api/v2/report-pins/order').send({ ids: [b, a] });
        const ids = res.body.pins.map((x) => x.id);
        expect(ids.indexOf(b)).toBeLessThan(ids.indexOf(a));
        expect(ids.slice(0, 2)).toEqual([b, a]);
    });

    test('unpins, and a missing pin answers 404', async () => {
        const { body: p } = await pin({ title: 'Gone', report: 'effort', query: { projects: [project] } });
        expect((await global.api.delete(`/api/v2/report-pins/${p.id}`)).status).toBe(200);
        const list = await global.api.get('/api/v2/report-pins');
        expect(list.body.pins.some((x) => x.id === p.id)).toBe(false);
        expect((await global.api.patch(`/api/v2/report-pins/${p.id}`).send({ title: 'x' })).status).toBe(404);
    });
});
