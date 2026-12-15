'use strict';

/**
 * The dive-lines no detection model is ever trained on (#268, Step 1).
 *
 * A build used to split its selection by connected frame groups, so validation and
 * test shared dives with training and the score said how well a model did on dives it
 * had seen. These lines go to `test` in every build and never to `train` or `eval`, so
 * every run is scored on the same unseen dives and two runs can be compared.
 *
 * **One row per dive-line, identified by project, year, dive and line** (A1, Isaac
 * 2026-12-09). Dive and line numbers repeat across years in `CAMPA 2025 ML
 * Annotations` -- dive 10 line 1220 is a 2024 video, dive 10 line 800 a 2025 one -- so
 * the year is part of the name. Sessions carry no survey date, so the year is read
 * from the video's own filename (`20240731_150901 Fwd.mp4`); see
 * `service/dataset-build-plan.js` `videoYear`.
 *
 * **A table, not a constant in code** (A2, Isaac 2026-12-09), so every build on every
 * machine uses the same lines, and changing the list is a new migration that says why.
 *
 * **The project is found by name, not by id.** Projects are survey data, not schema:
 * CI builds a database with none, and an id copied from one machine means nothing on
 * another. Where the project is absent this seeds nothing, and a build there says it has
 * no held-out lines rather than failing (R6).
 *
 * The first list (A3) holds every CAMPA group-1 species and about 16% of its promoted
 * tracks, from 2024 and 2025. Dive 11 lines 1270 and 2070 share one video, so both are
 * held out together.
 *
 * Additive and reversible: one new table, dropped by `down`.
 *
 * @fileoverview Migration creating and seeding the held-out dive-line list.
 * @module migrations/held-out-dive-lines
 */

/** The project the first list comes from. */
const PROJECT = 'CAMPA 2025 ML Annotations';

/** Why these lines were chosen, written on each row. */
const REASON = 'First held-out list (MARP_API#268): every CAMPA group-1 species present, '
    + 'about 16% of its promoted tracks, from 2024 and 2025.';

/** `[year, dive, line]`, as `sessions.dive` and `sessions.line` spell them. */
const LINES = [
    [2024, '11', '1270'],
    [2024, '11', '2070'],
    [2024, '13', '350'],
    [2024, '20', '430'],
    [2025, '10', '800'],
    [2025, '20', '4'],
];

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable('held_out_dive_lines', {
            id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },

            // A deleted project has no observations left to hold out.
            project_id: {
                type: Sequelize.INTEGER,
                allowNull: false,
                references: { model: 'projects', key: 'project_id' },
                onDelete: 'CASCADE',
            },

            // The year of the line's video, which is what tells two dive 10s apart.
            year: { type: Sequelize.INTEGER, allowNull: false },

            // Spelled as sessions.dive and sessions.line are, so a build compares strings.
            dive: { type: Sequelize.STRING, allowNull: false },
            line: { type: Sequelize.STRING, allowNull: false },

            reason: { type: Sequelize.TEXT, allowNull: true },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        });

        await queryInterface.addIndex('held_out_dive_lines', ['project_id', 'year', 'dive', 'line'], {
            unique: true,
            name: 'held_out_dive_lines_project_year_dive_line',
        });

        await queryInterface.sequelize.query(
            `COMMENT ON TABLE held_out_dive_lines IS 'Dive-lines no detection build puts in train or `
            + `eval: every observation of one goes to test. A line is project + year of its video `
            + `+ dive + line, because dive and line numbers repeat across years.'`
        );

        // By name, once per line; a database without the project gets no rows.
        for (const [year, dive, line] of LINES) {
            await queryInterface.sequelize.query(
                `INSERT INTO held_out_dive_lines (project_id, year, dive, line, reason)
                 SELECT project_id, :year, :dive, :line, :reason
                   FROM projects WHERE name = :project
                 ON CONFLICT DO NOTHING`,
                { replacements: { project: PROJECT, year, dive, line, reason: REASON } }
            );
        }
    },

    async down(queryInterface) {
        await queryInterface.dropTable('held_out_dive_lines');
    },
};
