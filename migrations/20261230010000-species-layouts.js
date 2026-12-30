'use strict';

/**
 * The species picker's default layouts (#418): one row per species list, its version bumped each
 * time somebody promotes their own layout to be everybody's default.
 *
 * The layout itself stays where the old program kept it -- the species' gui_* columns and their
 * default picture -- so this table only answers "has the default changed since I made my own?",
 * which is what the picker's change notice asks. A list with no row is at version 0.
 */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
            await run(`CREATE TABLE species_layouts (
                species_list varchar(100) PRIMARY KEY,
                version integer NOT NULL DEFAULT 0,
                updated_at timestamptz NOT NULL DEFAULT now(),
                updated_by integer REFERENCES users (user_id) ON DELETE SET NULL
            )`);
            await run(`COMMENT ON TABLE species_layouts IS
                'The species picker''s default layout per list: its version, bumped when a layout is promoted to default.'`);
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP TABLE IF EXISTS species_layouts');
    },
};
