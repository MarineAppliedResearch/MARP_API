/**
 * Observations found by their video however its name was typed (#408).
 *
 * A video's clock times every observation naming it, matched by `sameName` in
 * `service/video-clock.service.js`: case, a space for an underscore and a video extension
 * do not count. Finding a dive's recordings now asks that of every recording it holds, so
 * the match needs an index rather than a pass over every observation. The expression here
 * is the same text as `sameName`, which is what lets the planner use it.
 *
 * Refs MarineAppliedResearch/MARP_API#408
 *
 * @fileoverview Migration indexing observations by their video's matched name.
 * @module migrations/observations-found-by-video-name
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(
            `CREATE INDEX IF NOT EXISTS observations_video_name ON observations
                 ((regexp_replace(lower(replace(video_source, ' ', '_')), '\\.(mp4|mov|m4v|mkv|avi|mts)$', '')))`
        );
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS observations_video_name');
    },
};
