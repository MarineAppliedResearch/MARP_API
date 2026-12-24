'use strict';
/**
 * Reading a dive's video line by line (#405, R19, 2026-12-22): a reading is now one line of one
 * dive -- its stretch of time -- so a line, a dive or a whole cruise can be read, with progress for
 * every line. Only the lines are read; the places to look are on the lines.
 *
 * @fileoverview Migration adding the line and stretch to positional_video_reads.
 * @module migrations/positional-video-reads-by-line
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.addColumn('positional_video_reads', 'line_label', { type: Sequelize.TEXT, allowNull: true }, { transaction });
            await queryInterface.addColumn('positional_video_reads', 'from_utc', { type: Sequelize.DATE, allowNull: true }, { transaction });
            await queryInterface.addColumn('positional_video_reads', 'to_utc', { type: Sequelize.DATE, allowNull: true }, { transaction });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            for (const c of ['line_label', 'from_utc', 'to_utc']) await queryInterface.removeColumn('positional_video_reads', c, { transaction });
        });
    },
};
