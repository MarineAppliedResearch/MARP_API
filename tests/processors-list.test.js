/**
 * The processor list leaves out accounts that cannot sign in (#393).
 *
 * The annotation GUI fills its processor pickers from `GET /api/v2/processors`. The survey
 * import adds the archived surveys' processors as disabled accounts, so their observations
 * keep a name; on production that is 35 names an annotator should never be offered.
 * Disabled and deleted accounts are left out; active and pending ones stay.
 *
 * Seeds one account of each status and removes them afterwards.
 */

'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `processors-${Date.now()}`;
const STATUSES = ['active', 'pending', 'disabled', 'deleted'];
const ids = {};

beforeAll(async () => {
    for (const status of STATUSES) {
        const [u] = await q(`INSERT INTO users (name, status, "createdAt", "updatedAt") VALUES (:name, :status, NOW(), NOW())
                             RETURNING user_id`, { name: `${TAG} ${status}`, status });
        ids[status] = u.user_id;
    }
});

afterAll(async () => {
    await q('DELETE FROM users WHERE user_id IN (:ids)', { ids: Object.values(ids) });
});

it('offers active and pending accounts, and not disabled or deleted ones', async () => {
    const res = await global.api.get('/api/v2/processors');
    expect(res.status).toBe(200);
    const listed = new Set(res.body.map((u) => u.user_id));
    expect(listed.has(ids.active)).toBe(true);
    expect(listed.has(ids.pending)).toBe(true);
    expect(listed.has(ids.disabled)).toBe(false);
    expect(listed.has(ids.deleted)).toBe(false);
});

it('does not offer Legacy Review, the reviewer of record nobody signs in as', async () => {
    const [account] = await q("SELECT user_id FROM users WHERE username = 'legacy-review'");
    expect(account).toBeDefined();
    const res = await global.api.get('/api/v2/processors');
    expect(res.body.map((u) => u.user_id)).not.toContain(account.user_id);
});
