/**
 * An observation with no box gets the whole frame as its picture (#393).
 *
 * Until now an observation with no keyframes -- most often one a person recorded without
 * drawing a box -- was failed for good: "The observation has no keyframes, so it has no
 * bounding box and can never have a cropped picture". The extractor now cuts the whole frame
 * at its moment instead, so the Dive map and the Mosaic can show where it was seen. Two
 * changes follow here:
 *
 * 1. Every thumbnail failed for that reason is queued again, at the background priority, so
 *    the extractor gives it its whole frame. A page somebody opens is still cut first, as
 *    every queued picture is. An observation whose video is not in the media server then
 *    fails as having no video, as any other does.
 * 2. The keyframe trigger also queues again a **whole-frame** picture -- a ready row with no
 *    subset, which a cropped picture always has -- when a keyframe is written to it, so the
 *    observation is then cropped to its box like any other.
 *
 * Thumbnail rows are re-creatable working state; no observation, keyframe or review is
 * touched. `down` restores the trigger; the queued rows are not failed again.
 *
 * Refs #393, #347.
 *
 * @fileoverview Queue no-box thumbnails for a whole frame; recut one when a box arrives.
 * @module migrations/a-whole-frame-for-an-observation-with-no-box
 */

'use strict';

const FUNCTION_NAME = 'thumbnails_enqueue_for_keyframe';

/** The failure being lifted, as the extractor recorded it. */
const NO_KEYFRAMES_ERROR = 'The observation has no keyframes, so it has no bounding box and can never have a cropped picture.';

const ENQUEUE = `
                     INSERT INTO observation_thumbnails
                         (observation_id, status, permanent, generation, attempts,
                          requested_at, created_at, updated_at)
                     SELECT DISTINCT i.observation_id, 'queued', false, 1, 0,
                            NOW(), NOW(), NOW()
                       FROM inserted i
                     ON CONFLICT (observation_id) DO NOTHING;`;

/** The trigger as 20261110130000 left it, with `alsoWholeFrame` adding the whole-frame case. */
function trigger(alsoWholeFrame) {
    return `CREATE OR REPLACE FUNCTION ${FUNCTION_NAME}() RETURNS trigger AS $$
             BEGIN
                 ${ENQUEUE}

                 -- #347: the failure a keyframe answers${alsoWholeFrame ? `; and #393: a whole-frame picture,
                 -- a ready row with no subset, which a box now lets be cropped` : ''}.
                 UPDATE observation_thumbnails t
                    SET status = 'queued',
                        permanent = false,
                        request_priority = 1,
                        candidate_index = 0,
                        claimed_at = NULL,
                        completed_at = NULL,
                        requested_at = NOW(),
                        updated_at = NOW()
                   FROM (SELECT DISTINCT observation_id FROM inserted) i
                  WHERE t.observation_id = i.observation_id
                    AND ((t.status = 'failed' AND t.permanent AND t.last_error = '${NO_KEYFRAMES_ERROR}')${alsoWholeFrame ? `
                         OR (t.status = 'ready' AND t.subset IS NULL)` : ''});

                 RETURN NULL;
             END;
             $$ LANGUAGE plpgsql`;
}

module.exports = {
    async up(queryInterface) {
        const transaction = await queryInterface.sequelize.transaction();
        try {
            await queryInterface.sequelize.query(trigger(true), { transaction });
            await queryInterface.sequelize.query(
                `UPDATE observation_thumbnails
                    SET status = 'queued',
                        permanent = false,
                        request_priority = 0,
                        candidate_index = 0,
                        attempts = 0,
                        claimed_at = NULL,
                        completed_at = NULL,
                        requested_at = NOW(),
                        updated_at = NOW()
                  WHERE status = 'failed' AND permanent AND last_error = :error`,
                { replacements: { error: NO_KEYFRAMES_ERROR }, transaction });
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query(trigger(false));
    },
};
