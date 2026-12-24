'use strict';

/**
 * Test reports (#408).
 *
 * report_lines / report_seconds: each survey line's seconds worked out once for the reports --
 * distance, swath width and area, habitat class, whether the second is usable, and which
 * sampling unit it falls in (25 m² subunits, 100 m² fish transects, 30 m² invertebrate
 * transects). Derived from position_samples, transect_segments and the Habitat sessions, so it
 * can be thrown away and rebuilt at any time; nothing else depends on it.
 *
 * species_traits: reference values the reports need per taxon -- length at 50% maturity and the
 * length-weight constants for biomass -- each with where it came from. Seeded with the maturity
 * lengths the North Coast 2017 report prints with its size-frequency figures.
 */

const L50 = [
    // [common name as MARP records it, L50 in cm, source as the North Coast 2017 report cites it]
    ['Black Rockfish', 41, 'Love et al. 2002'],
    ['Blue Rockfish', 29, 'CDFW 2016'],
    ['Blue/Deacon Rockfish', 29, 'CDFW 2016 (Blue Rockfish)'],
    ['Canary Rockfish', 44.5, 'Thorson and Wetzel 2016'],
    ['Copper Rockfish', 31.4, 'Love et al. 2002'],
    ['Quillback Rockfish', 28, 'Love et al. 2002'],
    ['Vermilion Rockfish', 38.2, 'MacCall 2005'],
    ['Yelloweye Rockfish', 39.6, 'Stewart et al. 2009'],
    ['Lingcod', 57.1, 'Hamel et al. 2009'],
    ['Kelp Greenling', 29.5, 'CDFW 2016'],
];

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql, replacements) => queryInterface.sequelize.query(sql, { transaction, replacements });
            await run(`CREATE TABLE report_lines (
                line_id integer PRIMARY KEY REFERENCES transects(id) ON DELETE CASCADE,
                project_id integer NOT NULL,
                built_at timestamptz NOT NULL DEFAULT now(),
                lat double precision, lon double precision,
                start_lat double precision, start_lon double precision, end_lat double precision, end_lon double precision,
                mpa_name text, mpa_type text, mpa_region text, mpa_year integer,
                k_mid double precision, k_bottom double precision, constants_assumed boolean NOT NULL DEFAULT false)`);
            await run('CREATE INDEX report_lines_project ON report_lines (project_id)');
            await run(`CREATE TABLE report_seconds (
                line_id integer NOT NULL REFERENCES report_lines(line_id) ON DELETE CASCADE,
                t timestamptz NOT NULL,
                dist real, dm real, depth real, altitude real, fr real,
                area_mid real, area_bottom real,
                hab smallint NOT NULL DEFAULT 0,
                subs smallint NOT NULL DEFAULT 0,
                usable boolean NOT NULL,
                sub25 integer, fish100 integer, inv30 integer,
                PRIMARY KEY (line_id, t))`);
            await run(`COMMENT ON COLUMN report_seconds.hab IS '0 no habitat logged, 1 hard, 2 mixed, 3 soft, 4 marked off the line'`);
            await run(`COMMENT ON COLUMN report_seconds.subs IS 'Substrates logged at this second: 1 rock, 2 boulder, 4 cobble, 8 gravel, 16 sand, 32 mud'`);
            await run(`CREATE TABLE species_traits (
                comname text PRIMARY KEY,
                l50_cm double precision,
                lw_a double precision,
                lw_b double precision,
                fished boolean,
                source text,
                updated_at timestamptz NOT NULL DEFAULT now())`);
            for (const [name, l50, source] of L50) {
                await run(`INSERT INTO species_traits (comname, l50_cm, source) VALUES (:name, :l50, :source)
                           ON CONFLICT (comname) DO NOTHING`,
                { name, l50, source: `L50 for females: ${source}, as cited by the North Coast 2017 MPA baseline report` });
            }
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('DROP TABLE IF EXISTS report_seconds; DROP TABLE IF EXISTS report_lines; DROP TABLE IF EXISTS species_traits;');
    },
};
