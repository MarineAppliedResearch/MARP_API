'use strict';

/**
 * Whole reports from a template (#408): line kinds handed to a query, and the template routes.
 *
 * Line kinds come with the query because every survey names its lines its own way: North Coast
 * used a plain number for an index site and S, R, T, C for other kinds, while Hawaii and NOAA
 * cruises use "T" for something else. Seeds its own cruise and lines.
 */

const db = require('../model');

const { QueryTypes } = db.Sequelize;

const marker = `templates-${Date.now()}`;
const made = {};
const KINDS = [['Index site', '^[0-9]+$'], ['Rocky reef', '^[RT][0-9]+$'], ['Soft bottom', '^S[0-9]+$']];

function query(sql, replacements = {}) {
    return db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

const effort = (body) => global.api.post('/api/v2/reports/effort').send({ projects: [made.project], groupBy: ['linekind'], kinds: KINDS, ...body });

beforeAll(async () => {
    [{ project_id: made.project }] = await query(
        'INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id', { name: marker });
    [{ id: made.dive }] = await query("INSERT INTO dives (project_id, dive_number) VALUES (:project, '1') RETURNING id", made);
    // Two index lines, a reef edge, a soft-bottom line, one no kind names, and two with a kind
    // stored on them: a canyon line no pattern knows, and "S7" stored as rocky reef, which the
    // stored kind wins over its label.
    for (const [i, [label, stored]] of [['3'], ['12'], ['T2'], ['S1'], ['X9'], ['Q4', 'canyon'], ['S7', 'rocky_reef']].entries()) {
        await query(`INSERT INTO transects (dive_id, label, kind, start_utc, end_utc, line_kind)
                     VALUES (:dive, :label, 'survey', :start, :end, :stored)`, {
            dive: made.dive, label, stored: stored || null,
            start: new Date(Date.UTC(2026, 5, 1, 10, i * 10)), end: new Date(Date.UTC(2026, 5, 1, 10, i * 10 + 5)),
        });
    }
});

afterAll(async () => {
    await query('DELETE FROM transects WHERE dive_id = :dive', made);
    await query('DELETE FROM dives WHERE id = :dive', made);
    await query('DELETE FROM projects WHERE project_id = :project', made);
});

describe('line kinds handed to a query', () => {
    test('each line takes the first kind its label matches; one no kind names is "(no kind)"', async () => {
        const response = await effort({});
        expect(response.status).toBe(200);
        const lines = Object.fromEntries(response.body.rows.map((r) => [r.g0, r.lines]));
        expect(lines).toEqual({ 'Index site': 2, 'Rocky reef': 2, 'Soft bottom': 1, Canyon: 1, '(no kind)': 1 });
    });

    test('with no kinds given, only the kinds stored on lines count', async () => {
        const response = await effort({ kinds: undefined });
        expect(response.status).toBe(200);
        const lines = Object.fromEntries(response.body.rows.map((r) => [r.g0, r.lines]));
        expect(lines).toEqual({ 'Rocky reef': 1, Canyon: 1, '(no kind)': 5 });
    });

    test('onlyKinds keeps the lines of those kinds', async () => {
        const response = await effort({ groupBy: [], onlyKinds: ['Index site', 'Rocky reef'] });
        expect(response.status).toBe(200);
        expect(response.body.rows[0].lines).toBe(4);
    });

    test('a pattern that is not a plain regular expression, or a kind nobody names, is a 400', async () => {
        expect((await effort({ kinds: [['Bad', "'; DROP TABLE x; --"]] })).status).toBe(400);
        expect((await effort({ onlyKinds: ['Lagoon'] })).status).toBe(400);
    });
});

describe('report templates', () => {
    test('the North Coast 2017 template is listed', async () => {
        const response = await global.api.get('/api/v2/reports/templates');
        expect(response.status).toBe(200);
        expect(response.body.map((t) => t.key)).toContain('north-coast-2017');
    });

    test('a template comes with every block resolved to a report query, and every section a prompt and inputs', async () => {
        const response = await global.api.get('/api/v2/reports/templates/north-coast-2017');
        expect(response.status).toBe(200);
        const t = response.body;
        expect(t.brief).toMatch(/Every number you write must come from the data you are given/);
        expect(t.kinds).toEqual(expect.arrayContaining([['Index site', '^[0-9]+$']]));
        for (const s of t.sections) {
            expect(s.prose.prompt.length).toBeGreaterThan(50);
            expect(Number.isInteger(s.prose.version)).toBe(true);
            expect(s.prose.inputs.length).toBeGreaterThan(0);
            for (const b of s.blocks) {
                expect(typeof b.report).toBe('string');
                expect(b.body).toBeTruthy();
            }
        }
        // Table 1 is the catalogue's preset, so the template and the test reports page agree.
        expect(t.sections[0].blocks[0]).toMatchObject({ id: 'T1', report: 'effort', body: expect.objectContaining({ groupBy: ['sitegroup', 'side'] }) });
    });

    test('an unknown template or section is a 404', async () => {
        expect((await global.api.get('/api/v2/reports/templates/nowhere')).status).toBe(404);
        expect((await global.api.get('/api/v2/reports/templates/north-coast-2017/sections/nowhere/prompt')).status).toBe(404);
    });
});
