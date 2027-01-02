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
 * - dive_events: what the crew and Bridge logged, cancelled entries included.
 * - video_gaps: when a camera's video was lost, and whether the crew confirmed it.
 *
 * @fileoverview Migration for importing MARE Bridge project files.
 * @module migrations/bridge-project-files
 */

const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
const FILE_BEFORE = ['osd', 'sm', 'hypack', 'power', 'errors', 'ctd'];
const SOURCE_BEFORE = ['sm_osd', 'hypack'];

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
            await sql(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list([...FILE_BEFORE, 'bridge'])}))`);
            await sql('ALTER TABLE positional_runs DROP CONSTRAINT positional_runs_source');
            await sql(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_source CHECK (source IN (${list([...SOURCE_BEFORE, 'bridge'])}))`);
            await queryInterface.addColumn('raw_files', 'details', { type: Sequelize.JSONB, allowNull: true }, opts);
            await queryInterface.addColumn('raw_readings', 'other', { type: Sequelize.JSONB, allowNull: true }, opts);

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
                uid: text(false),
                recorded_at: { type: Sequelize.DATE, allowNull: false },
                kind: text(false),
                note: text(),
                transect_id: fk('transects', 'id', true, 'SET NULL'),
                camera: text(),
                actor: text(),
                // The event that took this one back; the entry itself is kept.
                cancelled_by_uid: text(),
                raw_file_id: fk('raw_files', 'id', true, 'SET NULL'),
            }, opts);
            await queryInterface.addIndex('dive_events', ['dive_id', 'uid'], { unique: true, name: 'dive_events_dive_uid', ...opts });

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
            for (const t of ['video_gaps', 'dive_events', 'bridge_records']) await queryInterface.dropTable(t, opts);
            await queryInterface.removeColumn('raw_readings', 'other', opts);
            await queryInterface.removeColumn('raw_files', 'details', opts);
            await sql("DELETE FROM positional_runs WHERE source = 'bridge'");
            await sql('ALTER TABLE positional_runs DROP CONSTRAINT positional_runs_source');
            await sql(`ALTER TABLE positional_runs ADD CONSTRAINT positional_runs_source CHECK (source IN (${list(SOURCE_BEFORE)}))`);
            await sql("DELETE FROM raw_files WHERE kind = 'bridge'");
            await sql('ALTER TABLE raw_files DROP CONSTRAINT raw_files_kind');
            await sql(`ALTER TABLE raw_files ADD CONSTRAINT raw_files_kind CHECK (kind IN (${list(FILE_BEFORE)}))`);
        });
    },
};
