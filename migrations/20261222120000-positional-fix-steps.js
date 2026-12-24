'use strict';
/**
 * Fix steps: fixing a cruise's data as an ordered list of recorded steps (#405, R8).
 *
 * One list per cruise (project). Each step says what it applies to -- the whole cruise, some dives
 * or one file -- what it does (`kind` and `definition`), and why. Every time a dive is processed
 * the steps in force are applied to its stored readings in order; the readings themselves are
 * never changed.
 *
 * Editing a step never overwrites it: the edit is a new row with `replaces_step_id` pointing at
 * the old one, which gets `superseded_at`. A step in force is neither superseded nor withdrawn.
 * `position` orders the list; an edit keeps its step's position.
 *
 * Each run records the steps it used in `positional_runs.fixes_applied`: per step its id, how many
 * readings it caught and when. The full before and after is worked out again on request, which is
 * exact because the stored readings never change (decided 2026-12-22).
 *
 * The clock corrections already recorded become the first steps, keeping their reasons, people
 * and times, and the runs that used them are given the matching `fixes_applied`, so a cleaning
 * decision made on an earlier run is not flagged as if a fix had changed. The corrections table is
 * left in place, no longer read; `down` drops what this adds.
 *
 * @fileoverview Migration adding positional fix steps.
 * @module migrations/positional-fix-steps
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const user = { type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL' };
            await queryInterface.createTable('positional_fix_steps', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
                project_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'projects', key: 'project_id' }, onDelete: 'CASCADE' },
                position: { type: Sequelize.INTEGER, allowNull: false },
                kind: { type: Sequelize.STRING(64), allowNull: false },
                // What it applies to: {} the whole cruise, {"diveIds": [..]}, or {"fileId": n}.
                scope: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
                // What it does, by kind: time_offset {"seconds": -3600}.
                definition: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
                reason: { type: Sequelize.TEXT, allowNull: false },
                replaces_step_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_fix_steps', key: 'id' }, onDelete: 'SET NULL' },
                created_by_user_id: user,
                created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
                superseded_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_by_user_id: user,
                withdrawn_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_reason: { type: Sequelize.TEXT, allowNull: true },
                // Where it came from when it was moved in from the corrections table.
                from_correction_id: { type: Sequelize.INTEGER, allowNull: true },
            }, opts);
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_kind CHECK (kind IN ('time_offset'))`, opts);
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_reason CHECK (length(trim(reason)) > 0)`, opts);
            await queryInterface.addIndex('positional_fix_steps', ['project_id', 'position'], { name: 'positional_fix_steps_project_position', ...opts });

            await queryInterface.addColumn('positional_runs', 'fixes_applied',
                { type: Sequelize.JSONB, allowNull: false, defaultValue: [] }, opts);

            // The corrections already recorded, in the order they were made.
            await sequelize.query(`
                INSERT INTO positional_fix_steps (project_id, position, kind, scope, definition, reason, created_by_user_id, created_at,
                                                  withdrawn_by_user_id, withdrawn_at, withdrawn_reason, from_correction_id)
                SELECT c.project_id,
                       ROW_NUMBER() OVER (PARTITION BY c.project_id ORDER BY c.created_at, c.id),
                       c.kind,
                       CASE WHEN c.raw_file_id IS NOT NULL THEN jsonb_build_object('fileId', c.raw_file_id)
                            ELSE jsonb_build_object('diveIds', jsonb_build_array(c.dive_id)) END,
                       jsonb_build_object('seconds', c.time_offset_seconds),
                       c.reason, c.created_by_user_id, c.created_at, c.withdrawn_by_user_id, c.withdrawn_at, c.withdrawn_reason, c.id
                  FROM corrections c`, opts);
            // Runs that used them get the steps they became.
            await sequelize.query(`
                UPDATE positional_runs r SET fixes_applied = sub.steps
                  FROM (SELECT r2.id, COALESCE(jsonb_agg(jsonb_build_object('stepId', s.id, 'kind', s.kind) ORDER BY s.position)
                                       FILTER (WHERE s.id IS NOT NULL), '[]'::jsonb) AS steps
                          FROM positional_runs r2
                          LEFT JOIN LATERAL jsonb_array_elements_text(r2.corrections_applied) AS c(id) ON TRUE
                          LEFT JOIN positional_fix_steps s ON s.from_correction_id = c.id::int
                         GROUP BY r2.id) sub
                 WHERE r.id = sub.id`, opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await queryInterface.removeColumn('positional_runs', 'fixes_applied', { transaction });
            await queryInterface.dropTable('positional_fix_steps', { transaction });
        });
    },
};
