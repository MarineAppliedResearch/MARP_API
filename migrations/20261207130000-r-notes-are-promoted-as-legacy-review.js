/**
 * The R-reviewed training data is promoted, with `Legacy Review` as its reviewer (#381).
 *
 * Production marks biologist-reviewed training data with a note of `R`. The earlier
 * migration (`20261021140000-an-r-in-the-note-meant-promoted`) made those promotions with
 * the annotator as the reviewer, and skipped any observation with no annotator. On the
 * 2026-12-07 production backup every one of the 4,274 R observations has none, so it
 * promoted nothing and no dataset could be built from them.
 *
 * Isaac, 2026-12-07: "the R notes are already decided, just put them in as Legacy Review."
 * So a `Legacy Review` account owns those decisions: a reviewer of record, with no login.
 *
 * As the earlier migration did: training only; the note is kept; a lowercase `r` is not an
 * approval; a decision anybody has made since -- promoted or excluded -- is left alone, so
 * it is safe to run twice. `down` removes exactly the decisions this wrote, found by its
 * reason, and the account if nothing else refers to it.
 *
 * Refs MarineAppliedResearch/MARP_API#381
 *
 * @fileoverview Migration promoting R-noted observations as Legacy Review.
 * @module migrations/r-notes-are-promoted-as-legacy-review
 */

'use strict';

/** The account that owns the decisions. No auth identity, so nobody can sign in as it. */
const ACCOUNT = { name: 'Legacy Review', username: 'legacy-review' };

/** How these decisions are told apart from any other, for `down`. */
const REASON = 'Legacy note "R": biologist-reviewed, approved for training';

const MARK = "btrim(o.note) = 'R'";

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            await sequelize.query(
                `INSERT INTO users (name, username, status, "createdAt", "updatedAt")
                 SELECT :name, :username, 'active', NOW(), NOW()
                  WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = :username)`,
                { replacements: ACCOUNT, transaction }
            );
            const [[account]] = await sequelize.query(
                'SELECT user_id FROM users WHERE username = :username',
                { replacements: ACCOUNT, transaction }
            );

            // The log first, then the current decision from it, as the commit route writes.
            const [written] = await sequelize.query(
                `INSERT INTO observation_reviews
                     (observation_id, purpose, decision, reason, reviewer_id,
                      observation_version, decided_at, created_at, updated_at)
                 SELECT o.observation_id, 'training', 'promoted', :reason, :reviewer,
                        o.version, NOW(), NOW(), NOW()
                   FROM observations o
                   LEFT JOIN observation_review_current rt
                          ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
                  WHERE ${MARK} AND rt.decision IS NULL
                 RETURNING review_id`,
                { replacements: { reason: REASON, reviewer: account.user_id }, transaction }
            );

            await sequelize.query(
                `INSERT INTO observation_review_current
                     (review_id, observation_id, purpose, decision, reason,
                      reviewer_id, decided_at, observation_version)
                 SELECT r.review_id, r.observation_id, r.purpose, r.decision, r.reason,
                        r.reviewer_id, r.decided_at, r.observation_version
                   FROM observation_reviews r
                  WHERE r.reason = :reason
                    AND NOT EXISTS (SELECT 1 FROM observation_review_current c
                                     WHERE c.observation_id = r.observation_id AND c.purpose = 'training')`,
                { replacements: { reason: REASON }, transaction }
            );

            console.log(`[legacy review] ${written.length} R observations promoted as ${ACCOUNT.name}; the notes are untouched`);
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            await sequelize.query(
                `DELETE FROM observation_review_current c
                  USING observation_reviews r
                  WHERE c.review_id = r.review_id AND r.reason = :reason`,
                { replacements: { reason: REASON }, transaction }
            );
            await sequelize.query('DELETE FROM observation_reviews WHERE reason = :reason',
                { replacements: { reason: REASON }, transaction });
            await sequelize.query(
                `DELETE FROM users u WHERE u.username = :username
                    AND NOT EXISTS (SELECT 1 FROM observation_reviews r WHERE r.reviewer_id = u.user_id)`,
                { replacements: ACCOUNT, transaction }
            );
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },
};
