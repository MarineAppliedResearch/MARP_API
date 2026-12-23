'use strict';
/**
 * The video's fit measured per 1/25 s, not per frame (#405, R19, 2026-12-22). The "video can be
 * trusted" limit (0.8 px) was set by the feasibility study at 25 frames a second; MARP reads at
 * 10, where each frame's leftover motion is 2.5 times larger, so most seconds failed it. Values
 * already stored were all read at 10 frames a second and are rescaled to match.
 *
 * @fileoverview Migration rescaling positional_video_motion.fit_px.
 * @module migrations/video-fit-per-25th
 */

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query('UPDATE positional_video_motion SET fit_px = fit_px * 10 / 25 WHERE fit_px IS NOT NULL');
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query('UPDATE positional_video_motion SET fit_px = fit_px * 25 / 10 WHERE fit_px IS NOT NULL');
    },
};
