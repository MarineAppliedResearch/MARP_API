'use strict';
/**
 * MARE Bridge project files (MarineAppliedResearch/MARP#39).
 *
 * Bridge writes one SQLite file per project. MARP reads it as one more kind of raw file:
 *
 * - raw_files: the kind `bridge`, and `details` -- what the file says about itself (its project, its
 *   channels with their units, the files that go with it).
 * - raw_readings: `other`, the channels MARP has no column for, by name, as recorded.
 * - positional_runs: the source `bridge`.
 * - bridge_records: which dive, line or off-transect stretch each of Bridge's permanent ids is here,
 *   and what was last imported for it, so importing a later copy updates rather than duplicates,
 *   and never overwrites something changed in MARP since.
 * - project_sensors: what each sensor is, as it describes itself, so a new one needs no new column.
 *   position_samples gets the same `other` for the processed seconds.
 * - positional_settings: a range for any of a cruise's own sensors (`sensor:<key>:Min`), and the depth
 *   jump limit, which the page has offered since 2026-12-24 and this rule refused.
 * - dive_sensor_counts: how many readings really arrived. The file keeps one a second.
 * - bridge_dives and dive_crew: a dive's cameras, ROV settings, videos' timing, full-rate logs and crew.
 * - dive_events: what the crew and Bridge logged, cancelled entries included. dive_event_edits: what
 *   was corrected in MARP, the original untouched. dive_event_observations: what an entry is about.
 * - video_gaps: when a camera's video was lost, and whether the crew confirmed it.
 *
 * @fileoverview Migration for importing MARE Bridge project files.
 * @module migrations/bridge-project-files
 */

const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
const FILE_BEFORE = ['osd', 'sm', 'hypack', 'power', 'errors', 'ctd'];
// bridge_log: a full-rate log that goes with a project file, kept and not read.
const FILE_NEW = ['bridge', 'bridge_log'];
const SOURCE_BEFORE = ['sm_osd', 'hypack'];
const RANGED = ['temperature', 'conductivity', 'total_dissolved_solids', 'salinity', 'specific_gravity', 'dissolved_oxygen', 'o2_saturation'];
const SETTINGS_BEFORE = ['outlierLimitM', 'smoothWindow', 'maxDistanceM', 'maxDepthM', ...RANGED.flatMap((c) => [`${c}Min`, `${c}Max`])];

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const id = { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false };
        const fk = (model, key, allowNull = false, onDelete = 'CASCADE') => ({ type: Sequelize.INTEGER, allowNull, references: { model, key }, onDelete });
        const text = (allowNull = true) => ({ type: Sequelize.TEXT, allowNull });
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const sql = (s) => sequelize.query(s, opts);
            await sql('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind');
            await sql(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list([...FILE_BEFORE, ...FILE_NEW])}))`);
            await sql('ALTER TABLE positional_runs DROP CONSTRAINT positional_runs_source');
            await sql(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_source CHECK (source IN (${list([...SOURCE_BEFORE, 'bridge'])}))`);
            await queryInterface.addColumn('raw_files', 'details', { type: Sequelize.JSONB, allowNull: true }, opts);
            await queryInterface.addColumn('raw_readings', 'other', { type: Sequelize.JSONB, allowNull: true }, opts);

            // Only the marks that say something is wrong, by channel.
            await queryInterface.addColumn('raw_readings', 'quality', { type: Sequelize.JSONB, allowNull: true }, opts);
            await queryInterface.addColumn('position_samples', 'other', { type: Sequelize.JSONB, allowNull: true }, opts);

            await queryInterface.createTable('project_sensors', {
                id,
                project_id: fk('projects', 'project_id'),
                key: text(false),
                // False for a sensor whose file said no more than its unit.
                described: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
                name: text(),
                measures: text(),
                unit: text(),
                positive: text(),
                value_kind: { ...text(false), defaultValue: 'number' },
                sensor_min: { type: Sequelize.DOUBLE, allowNull: true },
                sensor_max: { type: Sequelize.DOUBLE, allowNull: true },
                expected_min: { type: Sequelize.DOUBLE, allowNull: true },
                expected_max: { type: Sequelize.DOUBLE, allowNull: true },
                expected_rate_hz: { type: Sequelize.DOUBLE, allowNull: true },
                max_gap_s: { type: Sequelize.DOUBLE, allowNull: true },
                blank_means: text(),
                instrument: text(),
                make: text(),
                model: text(),
                serial: text(),
                calibrated_on: { type: Sequelize.DATEONLY, allowNull: true },
                // The raw_readings column its values are in; NULL for one kept in `other`.
                marp_reading: text(),
                // NULL: from the start. A sensor swapped or recalibrated mid-project has a row for each.
                effective_from: { type: Sequelize.DATE, allowNull: true },
            }, opts);
            await sql("CREATE UNIQUE INDEX project_sensors_key ON project_sensors (project_id, key, COALESCE(effective_from, '-infinity'))");
            await sql("ALTER TABLE project_sensors ADD CONSTRAINT project_sensors_kind CHECK (value_kind IN ('number', 'angle', 'switch', 'text'))");

            await sql('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key');
            await sql(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key CHECK (key IN (${list([...SETTINGS_BEFORE, 'maxDepthJumpM'])}) OR key LIKE 'sensor:%')`);

            await queryInterface.createTable('dive_sensor_counts', {
                dive_id: { ...fk('dives', 'id'), primaryKey: true },
                key: { ...text(false), primaryKey: true },
                received: { type: Sequelize.INTEGER, allowNull: false },
                longest_gap_s: { type: Sequelize.DOUBLE, allowNull: true },
            }, opts);

            await queryInterface.createTable('bridge_dives', {
                dive_id: { ...fk('dives', 'id'), primaryKey: true },
                rov: { type: Sequelize.JSONB, allowNull: false },
                cameras: { type: Sequelize.JSONB, allowNull: false },
                videos: { type: Sequelize.JSONB, allowNull: false },
                logs: { type: Sequelize.JSONB, allowNull: false },
            }, opts);

            await queryInterface.createTable('dive_crew', {
                dive_id: { ...fk('dives', 'id'), primaryKey: true },
                name: { ...text(false), primaryKey: true },
                role: { ...text(false), primaryKey: true, defaultValue: '' },
            }, opts);

            await queryInterface.createTable('bridge_records', {
                project_id: { ...fk('projects', 'project_id'), primaryKey: true },
                kind: { type: Sequelize.STRING, allowNull: false, primaryKey: true },
                uid: { ...text(false), primaryKey: true },
                // The dives, transects or transect_segments row, by kind.
                record_id: { type: Sequelize.INTEGER, allowNull: false },
                imported: { type: Sequelize.JSONB, allowNull: false },
            }, opts);
            await sql("ALTER TABLE bridge_records ADD CONSTRAINT bridge_records_kind CHECK (kind IN ('dive', 'line', 'segment'))");

            await queryInterface.createTable('dive_events', {
                id,
                dive_id: fk('dives', 'id'),
                // Bridge's id for it; NULL for an entry written in MARP.
                uid: text(),
                recorded_at: { type: Sequelize.DATE, allowNull: false },
                kind: text(false),
                note: text(),
                transect_id: fk('transects', 'id', true, 'SET NULL'),
                camera: text(),
                actor: text(),
                // The event that took this one back; the entry itself is kept.
                cancelled_by_uid: text(),
                raw_file_id: fk('raw_files', 'id', true, 'SET NULL'),
                created_by_user_id: fk('users', 'user_id', true, 'SET NULL'),
            }, opts);
            await queryInterface.addIndex('dive_events', ['dive_id', 'uid'], { unique: true, name: 'dive_events_dive_uid', ...opts });

            await queryInterface.createTable('dive_event_edits', {
                id,
                event_id: fk('dive_events', 'id'),
                action: text(false),
                recorded_at: { type: Sequelize.DATE, allowNull: true },
                kind: text(),
                note: text(),
                edited_by_user_id: fk('users', 'user_id', true, 'SET NULL'),
                edited_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
            }, opts);
            await sql("ALTER TABLE dive_event_edits ADD CONSTRAINT dive_event_edits_action CHECK (action IN ('edit', 'remove', 'restore'))");
            await queryInterface.addIndex('dive_event_edits', ['event_id'], { name: 'dive_event_edits_event', ...opts });

            await queryInterface.createTable('dive_event_observations', {
                event_id: { ...fk('dive_events', 'id'), primaryKey: true },
                observation_id: { ...fk('observations', 'observation_id'), primaryKey: true },
                linked_by_user_id: fk('users', 'user_id', true, 'SET NULL'),
                linked_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
            }, opts);
            await queryInterface.addIndex('dive_event_observations', ['observation_id'], { name: 'dive_event_observations_observation', ...opts });

            await queryInterface.createTable('video_gaps', {
                id,
                dive_id: fk('dives', 'id'),
                uid: text(false),
                camera: text(false),
                // Only the main survey camera's gaps bear on survey effort.
                main_camera: { type: Sequelize.BOOLEAN, allowNull: false },
                start_utc: { type: Sequelize.DATE, allowNull: false },
                end_utc: { type: Sequelize.DATE, allowNull: true },
                confirmed: { type: Sequelize.BOOLEAN, allowNull: false },
                raw_file_id: fk('raw_files', 'id', true, 'SET NULL'),
            }, opts);
            await queryInterface.addIndex('video_gaps', ['dive_id', 'uid'], { unique: true, name: 'video_gaps_dive_uid', ...opts });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const sql = (s) => sequelize.query(s, opts);
            for (const t of ['video_gaps', 'dive_event_observations', 'dive_event_edits', 'dive_events', 'bridge_records', 'dive_crew', 'bridge_dives', 'dive_sensor_counts', 'project_sensors']) await queryInterface.dropTable(t, opts);
            await queryInterface.removeColumn('position_samples', 'other', opts);
            await queryInterface.removeColumn('raw_readings', 'quality', opts);
            await queryInterface.removeColumn('raw_readings', 'other', opts);
            await queryInterface.removeColumn('raw_files', 'details', opts);
            await sql(`DELETE FROM positional_settings WHERE key NOT IN (${list(SETTINGS_BEFORE)})`);
            await sql('ALTER TABLE positional_settings DROP CONSTRAINT positional_settings_key');
            await sql(`ALTER TABLE positional_settings ADD CONSTRAINT positional_settings_key CHECK (key IN (${list(SETTINGS_BEFORE)}))`);
            await sql("DELETE FROM positional_runs WHERE source = 'bridge'");
            await sql('ALTER TABLE positional_runs DROP CONSTRAINT positional_runs_source');
            await sql(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_source CHECK (source IN (${list(SOURCE_BEFORE)}))`);
            await sql("DELETE FROM raw_files WHERE kind IN ('bridge', 'bridge_log')");
            await sql('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind');
            await sql(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list(FILE_BEFORE)}))`);
        });
    },
};
