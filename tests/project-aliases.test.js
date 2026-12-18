/**
 * A project's former name still finds it (#393).
 *
 * The duplicate-projects migration renames `CAMPA-2025` to `CAMPA 2025` and folds two
 * duplicates into it, recording every old name in `project_aliases`. The annotation GUI
 * creates a session by project *name*, and one left open across the rollout still sends the
 * old name. Session creation looked names up exactly, found nothing, and created a new
 * project under the old name -- the duplicate the merge had just removed. Seen on a
 * rehearsal of the rollout against production's 2026-12-07 backup.
 *
 * Seeds its own project, alias and processor, and removes them afterwards.
 */

'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `alias-${Date.now()}`;
const current = `${TAG} current`;
const former = `${TAG} former`;
const processor = `${TAG} processor`;
let projectId;
const sessions = [];

beforeAll(async () => {
    [{ project_id: projectId }] = await q(
        `INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:current, NOW(), NOW()) RETURNING project_id`, { current });
    await q('INSERT INTO project_aliases (alias, project_id) VALUES (:former, :projectId)', { former, projectId });
});

afterAll(async () => {
    if (sessions.length) await q('DELETE FROM sessions WHERE session_id IN (:sessions)', { sessions });
    await q('DELETE FROM project_aliases WHERE project_id = :projectId', { projectId });
    await q('DELETE FROM projects WHERE name IN (:names) OR project_id = :projectId', { names: [current, former], projectId });
    await q('DELETE FROM users WHERE name = :processor', { processor });
});

/** Create a session the way the GUI does, by names in the path. */
async function createByName(projectName) {
    const res = await global.api.post(`/api/v2/session/createNewSession/${encodeURIComponent(processor)}/${encodeURIComponent(projectName)}/1/1/1_1/Fish`);
    expect(res.status).toBe(200);
    sessions.push(res.body.session_id);
    return res.body;
}

it('files a session named by a former project name under the project that holds that name now', async () => {
    const session = await createByName(former);
    expect(session.project_id).toBe(projectId);
    const made = await q('SELECT project_id FROM projects WHERE name = :former', { former });
    expect(made).toEqual([]);
});

it('still files a session named by the current name under that project', async () => {
    const session = await createByName(current);
    expect(session.project_id).toBe(projectId);
});
