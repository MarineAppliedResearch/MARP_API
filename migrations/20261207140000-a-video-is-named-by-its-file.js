/**
 * Where `scripts/name-videos-by-file.js` keeps what it replaced (#381).
 *
 * Older annotation GUI builds saved a video played from Jellyfin as its item id
 * (`video_source` the id, `videoLocation` `jellyfin:item:<id>`). Jellyfin item ids change
 * when items change on the server, so nothing can find those videos by name, and a dataset
 * build stops at the first one. The script renames them to the video's file name, the
 * same as current GUI builds and the GPU ingest write.
 *
 * It cannot be a migration: the item id is turned into a name by asking Jellyfin, and
 * older GUI builds are still writing ids, so it has to be re-runnable. This table is what
 * makes it undoable -- one row per observation renamed, with both old values.
 *
 * Refs MarineAppliedResearch/MARP_API#381
 *
 * @fileoverview Migration creating video_source_renames.
 * @module migrations/a-video-is-named-by-its-file
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(
            `CREATE TABLE video_source_renames (
                 id                 serial PRIMARY KEY,
                 observation_id     integer NOT NULL,
                 old_video_source   varchar(255),
                 old_video_location varchar(255),
                 new_name           varchar(255) NOT NULL,
                 how                text NOT NULL,
                 renamed_at         timestamptz NOT NULL DEFAULT NOW()
             );
             CREATE INDEX video_source_renames_observation ON video_source_renames (observation_id);`
        );
    },

    async down(queryInterface) {
        const [[{ n }]] = await queryInterface.sequelize.query('SELECT COUNT(*)::int AS n FROM video_source_renames');

        // The old names live only here; dropping the table with renames in it loses them.
        if (n > 0) {
            throw new Error(`video_source_renames holds ${n} renames; run scripts/name-videos-by-file.js --undo first`);
        }

        await queryInterface.sequelize.query('DROP TABLE video_source_renames');
    },
};
