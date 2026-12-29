'use strict';

/**
 * Stereo sizes: fish lengths measured from the stereo cameras (#393).
 *
 * The biologists' MPA survey database keeps them in their own table (`stereosize`): a fish on a
 * line at a second, its species, count and sex, and its length in centimetres. MARP had nowhere
 * for them -- the reports page lists "Laser vs stereo lengths" as not possible for that reason.
 *
 * One row per measurement, kept apart from the observation it measures, because a measurement is
 * its own record (made by its own processor, from the stereo pair rather than the forward video)
 * and some match no counted fish. `observation_id` is the fish observation it measures when one
 * matches: the same project and dive, the same second (or one either side) and the same species.
 *
 * Every row names its import and source row, as an imported observation does, so a length can be
 * traced back to the file it came from; (import_id, source_id) keeps a second load from adding it twice.
 */
module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
            await run(`CREATE TABLE stereo_sizes (
                id serial PRIMARY KEY,
                project_id integer NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
                observation_id integer REFERENCES observations (observation_id) ON DELETE SET NULL,
                transect_id integer REFERENCES transects (id) ON DELETE SET NULL,
                dive varchar(255),
                line varchar(255),
                observed_at timestamptz,
                species_id integer REFERENCES species (id) ON DELETE SET NULL,
                taxserial integer,
                comname varchar(255),
                count integer,
                sex varchar(32),
                length_cm numeric,
                processor varchar(255),
                note text,
                import_id integer REFERENCES imports (id) ON DELETE SET NULL,
                source_id varchar(255),
                extra jsonb,
                created_at timestamptz NOT NULL DEFAULT now(),
                UNIQUE (import_id, source_id)
            )`);
            await run('CREATE INDEX stereo_sizes_project ON stereo_sizes (project_id)');
            await run('CREATE INDEX stereo_sizes_observation ON stereo_sizes (observation_id)');
            await run(`COMMENT ON TABLE stereo_sizes IS
                'Fish lengths measured from the stereo cameras, one row per measurement, with the fish observation it measures when one matches.'`);
            await run(`COMMENT ON COLUMN stereo_sizes.length_cm IS 'The measured length, cm. Null when the source gave a value that is not a number (kept in extra.file_stereosize).'`);
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP TABLE IF EXISTS stereo_sizes');
    },
};
