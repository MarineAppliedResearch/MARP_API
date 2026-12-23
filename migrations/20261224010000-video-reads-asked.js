'use strict';
/**
 * Video reads someone asked for go first (#405, 2026-12-23). Processing a dive queues its lines on
 * its own, so a whole cruise can be waiting; `asked_at` marks the lines a person asked for with a
 * button, which are read before the rest, in the order they were asked for.
 *
 * @fileoverview Migration for asked-for video reads.
 * @module migrations/video-reads-asked
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn('positional_video_reads', 'asked_at', { type: Sequelize.DATE, allowNull: true });
    },

    async down(queryInterface) {
        await queryInterface.removeColumn('positional_video_reads', 'asked_at');
    },
};
