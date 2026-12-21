'use strict';
/**
 * Positional processing inside MARP (#405).
 *
 * A biologist uploads a cruise's raw ROV files, MARP reads the values it needs out of them,
 * and processing turns those readings into the per-second track in `position_samples`.
 * Every human input is a row of its own, so a later step can be redone from it:
 *
 * - **Setup.** A vehicle has versions, each with the screen-width constants it was measured
 *   with; a project names its vehicle and UTM zone once.
 * - **Raw data.** Each uploaded file is recorded with its checksum. The file itself lives in
 *   rotating storage, not here; `raw_readings` keeps only the values read out of it, each
 *   pointing at its file and line, so a value can be traced to the line it came from.
 * - **Human decisions.** Corrections to raw data and cleaning decisions are withdrawn, never
 *   deleted, so the record of what was done survives.
 * - **Runs.** Each processing of a dive records its source, settings, code version and the
 *   corrections and cleaning it applied. The runs are the change record: they are kept,
 *   while the output in `position_samples` is replaced.
 *
 * Additive and reversible: new tables, two nullable columns on `position_samples`, and the
 * Beagle's two known vehicle versions. No existing row is changed; `down` removes it all.
 *
 * @fileoverview Migration creating the positional processing tables.
 * @module migrations/positional-processing
 */

/** File kinds the Beagle produces. */
const FILE_KINDS = ['osd', 'sm', 'hypack'];
/** Where a dive's readings came from: SM and OSD normally, Hypack raw when either is missing. */
const SOURCES = ['sm_osd', 'hypack'];
/** What one processed second is: as measured, filled in by interpolation, or filled after cleaning. */
const ORIGINS = ['measured', 'filled', 'cleaned'];

/**
 * Beagle's screen-width constants (forward range x constant = screen width). The altimeter
 * moved in July 2024; the manual gives the month, not the day.
 */
const BEAGLE_VERSIONS = [
    { name: 'Altimeter before July 2024', from: null, mid: 0.85, bottom: 0.51 },
    { name: 'Altimeter moved, July 2024', from: '2024-07-01', mid: 1.18, bottom: 0.71 },
];

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const now = { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') };
        const id = { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false };
        const fk = (model, key, onDelete, allowNull = true) => ({
            type: Sequelize.INTEGER, allowNull, references: { model, key }, onDelete,
        });
        const user = (allowNull = true) => fk('users', 'user_id', 'SET NULL', allowNull);
        const list = (values) => values.map((v) => `'${v}'`).join(', ');
        // A decision is withdrawn, not deleted: who, when and why it stopped applying.
        const withdrawable = {
            withdrawn_by_user_id: user(),
            withdrawn_at: { type: Sequelize.DATE, allowNull: true },
            withdrawn_reason: { type: Sequelize.TEXT, allowNull: true },
        };

        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const check = (sql) => sequelize.query(sql, opts);

            // ---- setup -------------------------------------------------------------------
            await queryInterface.createTable('vehicle_versions', {
                id,
                vehicle_id: fk('vehicles', 'id', 'CASCADE', false),
                name: { type: Sequelize.STRING, allowNull: false },
                // NULL: from the vehicle's first dive. Otherwise the first day it applies.
                effective_from: { type: Sequelize.DATEONLY, allowNull: true },
                width_midscreen: { type: Sequelize.DOUBLE, allowNull: false },
                width_bottomscreen: { type: Sequelize.DOUBLE, allowNull: false },
                notes: { type: Sequelize.TEXT, allowNull: true },
                created_at: now,
            }, opts);
            await check(`CREATE UNIQUE INDEX vehicle_versions_vehicle_from
                         ON vehicle_versions (vehicle_id, COALESCE(effective_from, DATE '0001-01-01'))`);
            await check(`ALTER TABLE vehicle_versions ADD CONSTRAINT vehicle_versions_widths_positive
                         CHECK (width_midscreen > 0 AND width_bottomscreen > 0)`);

            await queryInterface.createTable('positional_setups', {
                project_id: { ...fk('projects', 'project_id', 'CASCADE', false), primaryKey: true },
                vehicle_id: fk('vehicles', 'id', 'RESTRICT', false),
                utm_zone: { type: Sequelize.SMALLINT, allowNull: false },
                changed_by_user_id: user(),
                changed_at: now,
            }, opts);
            await check(`ALTER TABLE positional_setups ADD CONSTRAINT positional_setups_utm_zone
                         CHECK (utm_zone BETWEEN 1 AND 60)`);

            // One row, set from the admin dashboard, as map_tile_settings is.
            await queryInterface.createTable('positional_storage_settings', {
                id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true, defaultValue: 1 },
                keep_cruises: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 3 },
                changed_by_user_id: user(),
                changed_at: now,
            }, opts);
            await check('ALTER TABLE positional_storage_settings ADD CONSTRAINT positional_storage_settings_one_row CHECK (id = 1)');
            await check('ALTER TABLE positional_storage_settings ADD CONSTRAINT positional_storage_settings_keep_positive CHECK (keep_cruises > 0)');
            await check('INSERT INTO positional_storage_settings (id) VALUES (1)');

            // ---- raw data ----------------------------------------------------------------
            // Which field of a file is which. Layouts differ between cruises and even dives.
            await queryInterface.createTable('column_layouts', {
                id,
                vehicle_id: fk('vehicles', 'id', 'CASCADE', false),
                kind: { type: Sequelize.STRING, allowNull: false },
                name: { type: Sequelize.STRING, allowNull: false },
                // {"time": 3, "x": 5, "y": 6, ...}: reading name -> 1-based field position.
                fields: { type: Sequelize.JSONB, allowNull: false },
                notes: { type: Sequelize.TEXT, allowNull: true },
                created_by_user_id: user(),
                created_at: now,
            }, opts);
            await check(`ALTER TABLE column_layouts ADD CONSTRAINT column_layouts_kind CHECK (kind IN (${list(FILE_KINDS)}))`);

            await queryInterface.createTable('raw_files', {
                id,
                project_id: fk('projects', 'project_id', 'CASCADE', false),
                kind: { type: Sequelize.STRING, allowNull: false },
                file_name: { type: Sequelize.TEXT, allowNull: false },
                sha256: { type: Sequelize.STRING(64), allowNull: false },
                size_bytes: { type: Sequelize.BIGINT, allowNull: false },
                // NULL until mapped; the layout it was last read with.
                column_layout_id: fk('column_layouts', 'id', 'RESTRICT'),
                // Where rotating storage keeps it; NULL once it has rotated out.
                storage_key: { type: Sequelize.TEXT, allowNull: true },
                uploaded_by_user_id: user(),
                uploaded_at: now,
                read_at: { type: Sequelize.DATE, allowNull: true },
            }, opts);
            await check(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list(FILE_KINDS)}))`);
            await queryInterface.addIndex('raw_files', ['project_id', 'sha256'], { unique: true, name: 'raw_files_project_sha256', ...opts });

            // The values read out of a file, one row per line used. A position line carries
            // x/y; a sensor line carries the OSD readings. Hypack raw gives both kinds.
            await queryInterface.createTable('raw_readings', {
                raw_file_id: { ...fk('raw_files', 'id', 'CASCADE', false), primaryKey: true },
                line_number: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true },
                reading_kind: { type: Sequelize.STRING, allowNull: false },
                // The time as the file stamped it, before any correction.
                stamped_at: { type: Sequelize.DATE, allowNull: false },
                dive: { type: Sequelize.STRING, allowNull: true },
                x: { type: Sequelize.DOUBLE, allowNull: true },
                y: { type: Sequelize.DOUBLE, allowNull: true },
                depth_m: { type: Sequelize.DOUBLE, allowNull: true },
                heading: { type: Sequelize.DOUBLE, allowNull: true },
                pitch: { type: Sequelize.DOUBLE, allowNull: true },
                roll: { type: Sequelize.DOUBLE, allowNull: true },
                camera_tilt: { type: Sequelize.DOUBLE, allowNull: true },
                forward_range_m: { type: Sequelize.DOUBLE, allowNull: true },
                altitude_m: { type: Sequelize.DOUBLE, allowNull: true },
                temperature: { type: Sequelize.DOUBLE, allowNull: true },
                conductivity: { type: Sequelize.DOUBLE, allowNull: true },
                total_dissolved_solids: { type: Sequelize.DOUBLE, allowNull: true },
                salinity: { type: Sequelize.DOUBLE, allowNull: true },
                specific_gravity: { type: Sequelize.DOUBLE, allowNull: true },
                dissolved_oxygen: { type: Sequelize.DOUBLE, allowNull: true },
                o2_saturation: { type: Sequelize.DOUBLE, allowNull: true },
            }, opts);
            await check(`ALTER TABLE raw_readings ADD CONSTRAINT raw_readings_kind CHECK (reading_kind IN ('position', 'sensors'))`);
            await queryInterface.addIndex('raw_readings', ['raw_file_id', 'stamped_at'], { name: 'raw_readings_file_time', ...opts });

            // ---- human decisions ---------------------------------------------------------
            // A fix to raw data, applied when processing runs; the readings stay as recorded.
            await queryInterface.createTable('corrections', {
                id,
                project_id: fk('projects', 'project_id', 'CASCADE', false),
                raw_file_id: fk('raw_files', 'id', 'CASCADE'),
                dive_id: fk('dives', 'id', 'CASCADE'),
                kind: { type: Sequelize.STRING, allowNull: false },
                time_offset_seconds: { type: Sequelize.DOUBLE, allowNull: true },
                reason: { type: Sequelize.TEXT, allowNull: false },
                created_by_user_id: user(),
                created_at: now,
                ...withdrawable,
            }, opts);
            await check(`ALTER TABLE corrections ADD CONSTRAINT corrections_kind CHECK (kind IN ('time_offset'))`);
            await check(`ALTER TABLE corrections ADD CONSTRAINT corrections_target
                         CHECK (raw_file_id IS NOT NULL OR dive_id IS NOT NULL)`);
            await check(`ALTER TABLE corrections ADD CONSTRAINT corrections_time_offset
                         CHECK (kind <> 'time_offset' OR time_offset_seconds IS NOT NULL)`);

            // A stretch of a dive marked as a tracking error, filled with a straight line on every run.
            await queryInterface.createTable('cleaning_decisions', {
                id,
                dive_id: fk('dives', 'id', 'CASCADE', false),
                start_utc: { type: Sequelize.DATE, allowNull: false },
                end_utc: { type: Sequelize.DATE, allowNull: false },
                reason: { type: Sequelize.TEXT, allowNull: true },
                created_by_user_id: user(),
                created_at: now,
                ...withdrawable,
            }, opts);
            await check('ALTER TABLE cleaning_decisions ADD CONSTRAINT cleaning_decisions_order CHECK (start_utc <= end_utc)');
            await queryInterface.addIndex('cleaning_decisions', ['dive_id'], { name: 'cleaning_decisions_dive_id', ...opts });

            // ---- runs ----------------------------------------------------------------------
            await queryInterface.createTable('positional_runs', {
                id,
                dive_id: fk('dives', 'id', 'CASCADE', false),
                source: { type: Sequelize.STRING, allowNull: false },
                vehicle_version_id: fk('vehicle_versions', 'id', 'RESTRICT'),
                // Every setting the run used: outlier limit, smoothing window, UTM zone...
                settings: { type: Sequelize.JSONB, allowNull: false },
                code_version: { type: Sequelize.STRING, allowNull: false },
                // Ids of the corrections and cleaning decisions in force when it ran.
                corrections_applied: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
                cleaning_applied: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
                reason: { type: Sequelize.TEXT, allowNull: true },
                status: { type: Sequelize.STRING, allowNull: false, defaultValue: 'running' },
                error: { type: Sequelize.TEXT, allowNull: true },
                started_by_user_id: user(),
                started_at: now,
                finished_at: { type: Sequelize.DATE, allowNull: true },
            }, opts);
            await check(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_source CHECK (source IN (${list(SOURCES)}))`);
            await check(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_status
                         CHECK (status IN ('running', 'succeeded', 'failed'))`);
            await queryInterface.addIndex('positional_runs', ['dive_id', 'started_at'], { name: 'positional_runs_dive_started', ...opts });

            // ---- the output ----------------------------------------------------------------
            // NULL on imported rows: they were not produced by a MARP run.
            await queryInterface.addColumn('position_samples', 'run_id', fk('positional_runs', 'id', 'SET NULL'), opts);
            await queryInterface.addColumn('position_samples', 'origin', { type: Sequelize.STRING, allowNull: true }, opts);
            await check(`ALTER TABLE position_samples ADD CONSTRAINT position_samples_origin
                         CHECK (origin IS NULL OR origin IN (${list(ORIGINS)}))`);

            // ---- Beagle's known versions ---------------------------------------------------
            await check(`INSERT INTO vehicles (name) VALUES ('Beagle') ON CONFLICT (name) DO NOTHING`);
            for (const v of BEAGLE_VERSIONS) {
                await sequelize.query(
                    `INSERT INTO vehicle_versions (vehicle_id, name, effective_from, width_midscreen, width_bottomscreen)
                     SELECT id, :name, :from, :mid, :bottom FROM vehicles WHERE name = 'Beagle'`,
                    { replacements: v, transaction });
            }
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await sequelize.query('ALTER TABLE position_samples DROP CONSTRAINT IF EXISTS position_samples_origin', opts);
            await queryInterface.removeColumn('position_samples', 'origin', opts);
            await queryInterface.removeColumn('position_samples', 'run_id', opts);
            for (const t of ['positional_runs', 'cleaning_decisions', 'corrections', 'raw_readings', 'raw_files',
                'column_layouts', 'positional_storage_settings', 'positional_setups', 'vehicle_versions']) {
                await queryInterface.dropTable(t, opts);
            }
            // The Beagle row stays: the position import uses it too.
        });
    },
};
