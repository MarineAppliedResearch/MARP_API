'use strict';

/**
 * Two more held-out dive-lines, so a starfish model has an honest test (MARP_API#388).
 *
 * The first list was chosen for the CAMPA group-1 species. It held only 48 of the 1,025
 * promoted starfish tracks, with no bat star or leather star at all, so a starfish model
 * could not be scored per species on it.
 *
 * These two lines take the share to about 15%, with every starfish species that has
 * more than a handful of promoted tracks represented. Neither line carries a promoted
 * group-1 track, so the group-1 test split, and every score already taken on it, is
 * unchanged.
 *
 * Same shape as the first list: found by project name, one row per line, and a
 * database without the project seeds nothing.
 *
 * @fileoverview Migration adding the starfish held-out dive-lines.
 * @module migrations/held-out-starfish-lines
 */

/** The project these lines come from. */
const PROJECT = 'CAMPA 2025 ML Annotations';

/** Why these lines were chosen, written on each row. */
const REASON = 'Starfish held-out lines (MARP_API#388): with the first list, about 15% of the '
    + 'promoted starfish tracks and every common starfish species; no group-1 tracks.';

/** `[year, dive, line]`, as `sessions.dive` and `sessions.line` spell them. */
const LINES = [
    [2024, '16', '390'],
    [2024, '1', '1750'],
];

module.exports = {
    async up(queryInterface) {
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
        // Only these two lines; the first list stays.
        for (const [year, dive, line] of LINES) {
            await queryInterface.sequelize.query(
                `DELETE FROM held_out_dive_lines
                  WHERE year = :year AND dive = :dive AND line = :line
                    AND project_id IN (SELECT project_id FROM projects WHERE name = :project)`,
                { replacements: { project: PROJECT, year, dive, line } }
            );
        }
    },
};
