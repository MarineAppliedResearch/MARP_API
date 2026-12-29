'use strict';

/**
 * A person's own settings, kept on their account so they follow them to any machine (#415).
 *
 * The first is the video page's ShuttleXpress button set-up: what each of its five buttons
 * does. One row per person per named setting, the value as JSON, so the next setting a page
 * needs is a new name rather than a new table.
 */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
            await run(`CREATE TABLE user_preferences (
                user_id integer NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
                name varchar(100) NOT NULL,
                value jsonb NOT NULL,
                updated_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (user_id, name)
            )`);
            await run(`COMMENT ON TABLE user_preferences IS
                'A person''s own settings, one row per named setting, so they follow the person between machines.'`);
            await run(`COMMENT ON COLUMN user_preferences.name IS 'Which setting, for example video.shuttle.'`);
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP TABLE IF EXISTS user_preferences');
    },
};
