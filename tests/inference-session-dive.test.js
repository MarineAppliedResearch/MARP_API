/**
 * A run queued from the ML dashboard names its dive by the video folder ("Dive73"). Its session must
 * still be the project's dive 73 and find its transect, or the Dive map's live view and the line's
 * reports cannot see what it found (found filming the 2026-12-28 demo).
 *
 * Seeds its own project, dive and transect, and removes them afterwards.
 */

'use strict';

const db = require('../model');
const inferenceSessionService = require('../service/inference-session.service');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `inf-session-dive-${Date.now()}`;
let projectId, transectId;

beforeAll(async () => {
    const [p] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`, { name: TAG });
    projectId = p.project_id;
    const [d] = await q("INSERT INTO dives (project_id, dive_number) VALUES (:p, '73') RETURNING id", { p: projectId });
    const [x] = await q("INSERT INTO transects (dive_id, label, kind) VALUES (:d, '880', 'survey') RETURNING id", { d: d.id });
    transectId = x.id;
});

afterAll(async () => {
    await q('DELETE FROM sessions WHERE project_id = :p', { p: projectId });
    await q('DELETE FROM projects WHERE project_id = :p', { p: projectId }); // dives and transects cascade
});

describe("a run's session, named by the video folder", () => {
    test.each(['Dive73', 'Dive 73', 'dive_073', '73'])('"%s" is dive 73, on its transect', async (given) => {
        const s = await inferenceSessionService.createForRun({ projectId, dive: given, line: '880', type: 'Fish' });
        expect(s.dive).toBe('73');
        expect(s.lineId).toBe('73_880');
        expect(s.transect_id).toBe(transectId);
    });

    test('a dive name that is not a dive number is kept as given', async () => {
        const s = await inferenceSessionService.createForRun({ projectId, dive: 'Transit', line: '880', type: 'Fish' });
        expect(s.dive).toBe('Transit');
        expect(s.transect_id).toBeNull();
    });
});
