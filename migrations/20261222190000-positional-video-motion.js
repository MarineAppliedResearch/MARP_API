'use strict';
/**
 * The dive video's motion, read by MARP (#405, R19, A18-A22 and A24-A25, 2026-12-22).
 *
 * - positional_video_reads: one row per reading of a dive's video -- queued, reading, done or
 *   failed -- with its progress, the recordings read and each one's clock offset (found by
 *   matching the video's turning to the compass). Processing a dive starts one when the dive's
 *   video has not been read; later processing reuses what was read.
 * - positional_video_motion: per second of a dive (on the OSD clock), what the video showed: its
 *   turning rate, forward, sideways and up/down speed divided by the height above the floor, how
 *   many points it followed and how well they fitted. Worked out again by reading the video
 *   again; the places to look are worked out from it on every processing, never stored.
 *
 * @fileoverview Migration for the dive video's motion.
 * @module migrations/positional-video-motion
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.createTable('positional_video_reads', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                dive_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dives', key: 'id' }, onDelete: 'CASCADE' },
                status: { type: Sequelize.STRING, allowNull: false, defaultValue: 'queued' },
                progress: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
                recordings: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
                error: { type: Sequelize.TEXT, allowNull: true },
                code_version: { type: Sequelize.STRING, allowNull: true },
                queued_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
                started_at: { type: Sequelize.DATE, allowNull: true },
                finished_at: { type: Sequelize.DATE, allowNull: true },
            }, opts);
            await sequelize.query(`ALTER TABLE positional_video_reads ADD CONSTRAINT positional_video_reads_status CHECK (status IN ('queued', 'reading', 'done', 'failed', 'none'))`, opts);
            await queryInterface.addIndex('positional_video_reads', ['dive_id'], { name: 'positional_video_reads_dive', ...opts });

            await queryInterface.createTable('positional_video_motion', {
                dive_id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true, references: { model: 'dives', key: 'id' }, onDelete: 'CASCADE' },
                second: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true },
                read_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_video_reads', key: 'id' }, onDelete: 'SET NULL' },
                yaw_dps: { type: Sequelize.DOUBLE, allowNull: true },
                fwd_h: { type: Sequelize.DOUBLE, allowNull: true },
                side_h: { type: Sequelize.DOUBLE, allowNull: true },
                down_h: { type: Sequelize.DOUBLE, allowNull: true },
                points: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
                fit_px: { type: Sequelize.DOUBLE, allowNull: true },
            }, opts);
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('positional_video_motion');
        await queryInterface.dropTable('positional_video_reads');
    },
};
