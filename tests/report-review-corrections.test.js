'use strict';

/**
 * The review report's "Corrected" column (#408). A species correction is kept only in the
 * review history: the current-review projection never holds one, by design (a correction
 * clears the record's review until somebody approves the new name). The report used to look
 * for corrections in the projection, so its Corrected column always read 0.
 *
 * Seeds its own cruise, line, model records and reviews, and removes them afterwards.
 */

const db = require('../model');
const reports = require('../service/reports.service');

const { QueryTypes } = db.Sequelize;

const marker = `review-corr-${Date.now()}`;
const made = {};

function query(sql, replacements = {}) {
    return db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

/** A model record on the seeded line. */
async function record(n) {
    const [row] = await query(
        `INSERT INTO observations (session_id, project_id, "obsID", comname, ml_model_id, "createdAt", "updatedAt")
         VALUES (:session, :project, :n, 'Jest fish', :model, NOW(), NOW()) RETURNING observation_id`,
        { session: made.session, project: made.project, n: 970000 + n, model: made.model }
    );
    return row.observation_id;
}

/** One review row in the history, optionally made the record's current decision. */
async function review(observationId, decision, current) {
    const [row] = await query(
        `INSERT INTO observation_reviews (observation_id, purpose, decision, reviewer_id, observation_version, corrected_species_id)
         VALUES (:o, 'scientific', :decision, :user, 1, :species) RETURNING review_id, decided_at`,
        { o: observationId, decision, user: made.user, species: decision === 'corrected' ? made.species : null }
    );
    if (current) {
        await query(
            `INSERT INTO observation_review_current (observation_id, purpose, review_id, decision, reviewer_id, decided_at, observation_version)
             VALUES (:o, 'scientific', :review, :decision, :user, :at, 1)
             ON CONFLICT (observation_id, purpose) DO UPDATE SET review_id = EXCLUDED.review_id, decision = EXCLUDED.decision`,
            { o: observationId, review: row.review_id, decision, user: made.user, at: row.decided_at }
        );
    }
}

beforeAll(async () => {
    [{ project_id: made.project }] = await query(
        `INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`, { name: marker });
    [{ user_id: made.user }] = await query(
        `INSERT INTO users (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING user_id`, { name: marker });
    [{ id: made.species }] = await query(
        `INSERT INTO species (taxserial, comname, created_at, updated_at) VALUES (-970001, :name, NOW(), NOW()) RETURNING id`, { name: marker });
    [{ id: made.model }] = await query(
        `INSERT INTO ml_models (name, model_type, created_at, updated_at) VALUES (:name, 'detection', NOW(), NOW()) RETURNING id`, { name: marker });
    [{ id: made.dive }] = await query(
        `INSERT INTO dives (project_id, dive_number) VALUES (:project, '1') RETURNING id`, { project: made.project });
    [{ id: made.line }] = await query(
        `INSERT INTO transects (dive_id, label, kind, start_utc, end_utc)
         VALUES (:dive, '1', 'survey', '2026-06-01 10:00Z', '2026-06-01 10:10Z') RETURNING id`, { dive: made.dive });
    [{ session_id: made.session }] = await query(
        `INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, "createdAt", "updatedAt")
         VALUES (:project, '1', '1', '1', 'Fish', :line, NOW(), NOW()) RETURNING session_id`,
        { project: made.project, line: made.line });

    // Kept as found; corrected and then approved under its new name; corrected and not yet
    // approved again; flagged wrong.
    const [kept, correctedThenApproved, correctedOnly, flagged] = [await record(1), await record(2), await record(3), await record(4)];
    await review(kept, 'reviewed', true);
    await review(correctedThenApproved, 'corrected', false);
    await review(correctedThenApproved, 'reviewed', true);
    await review(correctedOnly, 'corrected', false);
    await review(flagged, 'flagged', true);
});

afterAll(async () => {
    // Observations cascade to their reviews; the session goes with the project.
    await query('DELETE FROM observations WHERE project_id = :project', made);
    await query('DELETE FROM sessions WHERE project_id = :project', made);
    await query('DELETE FROM transects WHERE id = :line', made);
    await query('DELETE FROM dives WHERE id = :dive', made);
    await query('DELETE FROM projects WHERE project_id = :project', made);
    await query('DELETE FROM ml_models WHERE id = :model', made);
    await query('DELETE FROM species WHERE id = :species', made);
    await query('DELETE FROM users WHERE user_id = :user', made);
});

test('a record the reviewer renamed counts as corrected, approved again or not', async () => {
    const out = await reports.run('review', { projects: [made.project], groupBy: [] });
    expect(out.rows).toHaveLength(1);
    const [row] = out.rows;
    expect(row).toMatchObject({ model: 4, reviewed: 1, corrected: 2, flagged: 1, checked_pct: 100, right_pct: 25 });
});

test('the reviewed-only counts take a corrected record once its new name is approved, not before', async () => {
    const out = await reports.run('species', { projects: [made.project], groupBy: [], type: 'Fish' });
    const records = out.rows.reduce((sum, r) => sum + (r.records ?? 0), 0);
    // The kept record and the corrected-then-approved one; not the unapproved correction or the flagged one.
    expect(records).toBe(2);
});
