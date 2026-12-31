/**
 * Screenshots of the video taken with 60 second substrate records (#418, biologists'
 * walkthrough 2026-12-30).
 *
 * The old program saved a picture of the video with every 60 second record, as a file on the
 * processor's own computer named after the record. MARP keeps it with the record: one per
 * observation, the picture itself in MARP's stored files (the file server where there is one),
 * and this row saying which file, how big, and where in the video it was taken. A new one for the
 * same record replaces the old.
 *
 * Reversible. `down` drops the table; the files are left where they are.
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(`
            CREATE TABLE observation_screenshots (
                id SERIAL PRIMARY KEY,
                observation_id INTEGER NOT NULL UNIQUE REFERENCES observations (observation_id) ON DELETE CASCADE,
                file_name TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                byte_size INTEGER NOT NULL,
                video_position_s DOUBLE PRECISION,
                user_id INTEGER REFERENCES users (user_id) ON DELETE SET NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )`);
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP TABLE IF EXISTS observation_screenshots');
    },
};
