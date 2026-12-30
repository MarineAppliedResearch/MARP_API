/**
 * The Session Viewer's table (#418): every session grouped into lines, a page at a time, under
 * filters in the column headers -- POST /api/v2/sessions/lines and .../lines/options.
 *
 * Seeds its own project, people, sessions and observations, and asserts only about them, so it
 * passes on an empty database and on one full of real sessions alike.
 */
'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `session-lines-${Date.now()}`;
let projectId;
let other;
const people = {};

async function session(dive, line, type, userId, updatedAt) {
    const [s] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, user_id, "createdAt", "updatedAt")
                          VALUES (:projectId, :dive, :line, :lineId, :type, :userId, :at, :at) RETURNING session_id`,
        { projectId, dive, line, lineId: `${dive}_${line}`, type, userId, at: updatedAt });
    return s.session_id;
}

beforeAll(async () => {
    [{ project_id: projectId }] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:n, NOW(), NOW()) RETURNING project_id`, { n: `${TAG} A` });
    [{ project_id: other }] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:n, NOW(), NOW()) RETURNING project_id`, { n: `${TAG} B` });
    for (const name of ['Maddy', 'Edith']) {
        [{ user_id: people[name] }] = await q(`INSERT INTO users (name, "createdAt", "updatedAt") VALUES (:n, NOW(), NOW()) RETURNING user_id`, { n: `${TAG} ${name}` });
    }
    // Dive 24: line 800 with Maddy's Fish and Edith's Habitat, line 1180 with Edith's Fish.
    // Dive 3: line 10 with Maddy's Invert, last worked in another year.
    const fish = await session('24', '800', 'Fish', people.Maddy, '2026-12-24T10:00:00Z');
    await session('24', '800', 'Habitat', people.Edith, '2026-10-29T10:00:00Z');
    await session('24', '1180', 'Fish', people.Edith, '2026-11-06T10:00:00Z');
    await session('3', '10', 'Invert', people.Maddy, '2025-01-02T10:00:00Z');
    await q(`INSERT INTO observations (project_id, session_id, comname, video_source, "obsID", "createdAt", "updatedAt")
             VALUES (:p, :s, 'Blacksmith', 'a.mp4', 0, NOW(), NOW()), (:p, :s, 'Blacksmith', 'a.mp4', 1, NOW(), NOW())`, { p: projectId, s: fish });
    // Another project, so a filter on this one has something to leave out.
    const keep = projectId;
    projectId = other;
    await session('24', '800', 'Fish', people.Maddy, '2026-12-24T10:00:00Z');
    projectId = keep;
});

afterAll(async () => {
    await q('DELETE FROM observations WHERE project_id IN (:p)', { p: [projectId, other] });
    await q('DELETE FROM sessions WHERE project_id IN (:p)', { p: [projectId, other] });
    await q('DELETE FROM projects WHERE project_id IN (:p)', { p: [projectId, other] });
    await q('DELETE FROM users WHERE user_id IN (:u)', { u: Object.values(people) });
});

const lines = (body) => global.api.post('/api/v2/sessions/lines').send(body);
const mine = (extra = {}) => ({ projects: [String(projectId)], ...extra });

describe('the Session Viewer table, a page at a time', () => {
    test('groups one project\'s sessions into its lines, sorted, with totals', async () => {
        const res = await lines({ filters: mine(), includeTotal: true });
        expect(res.status).toBe(200);
        expect(res.body.total).toMatchObject({ lines: 3, sessions: 4 });
        expect(res.body.pages[1].map((r) => [r.dive, r.line, r.sessions.length])).toEqual([['3', '10', 1], ['24', '800', 2], ['24', '1180', 1]]);
        const line800 = res.body.pages[1][1];
        expect(line800.project).toBe(`${TAG} A`);
        expect(line800.people.sort()).toEqual([`${TAG} Edith`, `${TAG} Maddy`]);
        expect(line800.sessions.find((s) => s.type === 'Fish')).toMatchObject({ observationCount: 2, video_sources: ['a.mp4'] });
    });

    test('reads pages ahead without totals, and an empty list is no lines', async () => {
        const res = await lines({ filters: mine(), pages: [1, 2], pageSize: 2 });
        expect(res.body.total).toBeUndefined();
        expect(res.body.pages[1]).toHaveLength(2);
        expect(res.body.pages[2]).toHaveLength(1);
        expect((await lines({ filters: { projects: [] }, includeTotal: true })).body.total).toMatchObject({ lines: 0, sessions: 0 });
    });

    test('narrows the sessions on a line by processor and day, and the lines by dive', async () => {
        const byMaddy = await lines({ filters: mine({ people: [`${TAG} Maddy`] }), includeTotal: true });
        expect(byMaddy.body.total).toMatchObject({ lines: 2, sessions: 2 });
        expect(byMaddy.body.pages[1].find((r) => r.line === '800').sessions.map((s) => s.type)).toEqual(['Fish']);
        const byDay = await lines({ filters: mine({ dates: ['2026-10-29'] }), includeTotal: true });
        expect(byDay.body.pages[1].map((r) => [r.line, r.sessions[0].type])).toEqual([['800', 'Habitat']]);
        expect((await lines({ filters: mine({ dives: ['24'] }), includeTotal: true })).body.total.lines).toBe(2);
    });

    test('opens one line by itself', async () => {
        const res = await lines({ line: { projectId, dive: '24', line: '800' } });
        expect(res.body.pages[1]).toHaveLength(1);
        expect(res.body.pages[1][0].sessions).toHaveLength(2);
    });

    test('lists a column\'s values with counts, under the other columns\' filters', async () => {
        const res = await global.api.post('/api/v2/sessions/lines/options').send({ column: 'people', filters: mine() });
        expect(res.status).toBe(200);
        expect(res.body).toEqual([{ value: `${TAG} Edith`, label: `${TAG} Edith`, count: 2 }, { value: `${TAG} Maddy`, label: `${TAG} Maddy`, count: 2 }]);
        const projects = (await global.api.post('/api/v2/sessions/lines/options').send({ column: 'projects', filters: { people: [`${TAG} Edith`] } })).body;
        expect(projects.find((o) => o.value === String(projectId))).toMatchObject({ label: `${TAG} A`, count: 2 });
        expect(projects.find((o) => o.value === String(other))).toBeUndefined();
        expect((await global.api.post('/api/v2/sessions/lines/options').send({ column: 'nope' })).status).toBe(400);
    });
});
