/**
 * A session made in MARP -- Start work's (#418) -- finds its transect by its dive and line, as an
 * imported one does. Without it the Dive map cannot place a single record of a line annotated in
 * MARP (found filming the four-window walkthrough, 2026-12-30).
 *
 * Seeds its own project, dive and transect, and removes them afterwards.
 */

'use strict';

const db = require('../model');
const sessionService = require('../service/session.service');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `session-transect-link-${Date.now()}`;
let projectId, transectId;
const transectOf = async (id) => (await q('SELECT transect_id FROM sessions WHERE session_id = :id', { id }))[0].transect_id;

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

describe('a session made in MARP', () => {
    test('is on the transect its dive and line name', async () => {
        const s = await sessionService.createSession({ project_id: projectId, dive: '73', line: '880', lineId: '73_880', type: 'Fish' });
        expect(await transectOf(s.session_id)).toBe(transectId);
    });

    test('marine debris is never put on a transect', async () => {
        const s = await sessionService.createSession({ project_id: projectId, dive: '73', line: '880', lineId: '73_880', type: 'MarineDebris' });
        expect(await transectOf(s.session_id)).toBeNull();
    });

    test('a corrected line takes its transect with it', async () => {
        const s = await sessionService.createSession({ project_id: projectId, dive: '73', line: '881', lineId: '73_881', type: 'Fish' });
        expect(await transectOf(s.session_id)).toBeNull();
        await sessionService.updateSession({ session_id: s.session_id, line: '880', lineId: '73_880' });
        expect(await transectOf(s.session_id)).toBe(transectId);
        await sessionService.updateSession({ session_id: s.session_id, line: '882', lineId: '73_882' });
        expect(await transectOf(s.session_id)).toBeNull();
    });

    test('an edit that leaves the dive and line alone leaves the transect alone', async () => {
        const s = await sessionService.createSession({ project_id: projectId, dive: '73', line: '881', lineId: '73_881', type: 'Fish' });
        // Placed by hand, as an inference run places its own session.
        await q('UPDATE sessions SET transect_id = :x WHERE session_id = :id', { x: transectId, id: s.session_id });
        await sessionService.updateSession({ session_id: s.session_id, dive: '73', line: '881', timecode_rate: '30' });
        expect(await transectOf(s.session_id)).toBe(transectId);
    });
});
