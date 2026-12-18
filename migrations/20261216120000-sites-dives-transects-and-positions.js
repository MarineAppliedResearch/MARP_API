'use strict';

/**
 * Sites, dives, transects and the ROV's per-second position record (#393).
 *
 * CAMPA and the Gulf projects (SALT, MERCI) recorded the same things in two flat
 * layouts, with a site's region and MPA status copied onto every row -- which is how
 * they drifted apart. These tables hold each fact once, and both programs use them.
 *
 * Shape, each part tested against the source data in #393:
 *
 * - **A site sits in several groupings at once.** Gulf: site -> locality -> region.
 *   CAMPA: site -> location -> MPA group -> implementation region, and separately a
 *   long-term region. So areas are one table with a kind and a parent, and a site
 *   links to the lowest area of each chain; `site_areas_all` adds the ancestors.
 *   Implementation year depends on the implementation region, so it lives there.
 * - **Site belongs to the transect, not the dive.** A dive carries a site only when
 *   it has no transects (127 of 261 Gulf dives have none).
 * - **Position belongs to the dive.** Dives without transects still have it.
 * - **A transect is one pass, identified by dive + label.** Labels repeat across
 *   dives ("1960" is a line on two), never within one.
 * - Readings are stored as recorded. `suspect` marks a bad one; nothing is altered.
 *
 * Every loaded row names the import it came from, and the source row's id where
 * the source has one, so a value can be traced back to the file.
 *
 * Additive and reversible: new tables, a view, and three nullable columns, all
 * removed by `down`.
 *
 * @fileoverview Migration creating the position-data tables.
 * @module migrations/sites-dives-transects-and-positions
 */

/** The kinds of grouping a site can sit in, as both programs use them. */
const AREA_KINDS = [
    ['region', 'Region'],
    ['locality', 'Locality / location'],
    ['mpa_group', 'MPA group'],
    ['implementation_region', 'MPA implementation region'],
    ['long_term_region', 'Long-term monitoring region'],
];

/** Kinds of segment within a transect. A combined source type is one row per kind. */
const SEGMENT_TYPES = ['stop', 'pull', 'off', 'sample'];

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const now = { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') };
        const id = { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false };
        const fk = (model, key, onDelete, allowNull = true) => ({
            type: Sequelize.INTEGER, allowNull, references: { model, key }, onDelete,
        });
        // Where a row came from: the import, and the source row's own id when it has one.
        const provenance = {
            import_id: fk('imports', 'id', 'SET NULL'),
            source_id: { type: Sequelize.INTEGER, allowNull: true },
        };
        const utc = (allowNull = true) => ({ type: Sequelize.DATE, allowNull });

        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };

            // One row per source file loaded; the checksum is what makes a re-run find it.
            await queryInterface.createTable('imports', {
                id,
                source_file: { type: Sequelize.TEXT, allowNull: false },
                source_sha256: { type: Sequelize.STRING(64), allowNull: false, unique: true },
                layout: { type: Sequelize.STRING, allowNull: false },
                loaded_at: now,
                notes: { type: Sequelize.TEXT, allowNull: true },
            }, opts);

            await queryInterface.createTable('area_kinds', {
                id,
                key: { type: Sequelize.STRING, allowNull: false, unique: true },
                name: { type: Sequelize.STRING, allowNull: false },
            }, opts);
            await queryInterface.bulkInsert('area_kinds', AREA_KINDS.map(([key, name]) => ({ key, name })), opts);

            await queryInterface.createTable('areas', {
                id,
                area_kind_id: fk('area_kinds', 'id', 'RESTRICT', false),
                name: { type: Sequelize.STRING, allowNull: false },
                // The next area up its chain: a locality's region, an MPA group's implementation region.
                parent_area_id: fk('areas', 'id', 'RESTRICT'),
                // Only an implementation region has one: the year its MPAs took effect.
                implementation_year: { type: Sequelize.INTEGER, allowNull: true },
            }, opts);
            await queryInterface.addIndex('areas', ['area_kind_id', 'name'], { unique: true, name: 'areas_kind_name', ...opts });

            await queryInterface.createTable('sites', {
                id,
                code: { type: Sequelize.STRING, allowNull: false, unique: true },
                name: { type: Sequelize.STRING, allowNull: true },
                // CAMPA only: MPA or Reference, and the protection type (SMR, SMCA ...).
                designation: { type: Sequelize.STRING, allowNull: true },
                protection_type: { type: Sequelize.STRING, allowNull: true },
                created_at: now,
                updated_at: now,
            }, opts);

            // The lowest area of each chain a site is in; ancestors come from site_areas_all.
            await queryInterface.createTable('site_areas', {
                site_id: { ...fk('sites', 'id', 'CASCADE', false), primaryKey: true },
                area_id: { ...fk('areas', 'id', 'CASCADE', false), primaryKey: true },
            }, opts);

            await queryInterface.createTable('vehicles', {
                id,
                name: { type: Sequelize.STRING, allowNull: false, unique: true },
            }, opts);

            // The cruise a Gulf project is, and the ship it sailed on.
            await queryInterface.addColumn('projects', 'cruise_id', { type: Sequelize.STRING, allowNull: true }, opts);
            await queryInterface.addColumn('projects', 'vessel', { type: Sequelize.STRING, allowNull: true }, opts);

            await queryInterface.createTable('dives', {
                id,
                project_id: fk('projects', 'project_id', 'CASCADE', false),
                // Spelled as sessions.dive spells it, so the two compare as strings.
                dive_number: { type: Sequelize.STRING, allowNull: false },
                vehicle_id: fk('vehicles', 'id', 'RESTRICT'),
                // The vehicle's own running count; Mohawk keeps one, Beagle does not.
                vehicle_dive_number: { type: Sequelize.INTEGER, allowNull: true },
                // Only for a dive with no transects; otherwise each transect says.
                site_id: fk('sites', 'id', 'RESTRICT'),
                start_utc: utc(),
                end_utc: utc(),
                notes: { type: Sequelize.TEXT, allowNull: true },
                ...provenance,
            }, opts);
            await queryInterface.addIndex('dives', ['project_id', 'dive_number'], { unique: true, name: 'dives_project_dive', ...opts });

            await queryInterface.createTable('transects', {
                id,
                dive_id: fk('dives', 'id', 'CASCADE', false),
                // CAMPA's line ("1960", "4B"), the Gulf's transect number ("1", "9A", "Transit_1").
                label: { type: Sequelize.STRING, allowNull: false },
                kind: { type: Sequelize.STRING, allowNull: false, defaultValue: 'survey' },
                site_id: fk('sites', 'id', 'RESTRICT'),
                start_utc: utc(),
                end_utc: utc(),
                // A transect finished on a later pass ("25_4B is a continuation of 24_4").
                continues_transect_id: fk('transects', 'id', 'SET NULL'),
                do_not_process: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
                notes: { type: Sequelize.TEXT, allowNull: true },
                ...provenance,
            }, opts);
            await queryInterface.addIndex('transects', ['dive_id', 'label'], { unique: true, name: 'transects_dive_label', ...opts });
            await queryInterface.addIndex('transects', ['site_id'], { name: 'transects_site_id', ...opts });
            await sequelize.query(
                `ALTER TABLE transects ADD CONSTRAINT transects_kind CHECK (kind IN ('survey', 'transit'))`, opts);

            await queryInterface.createTable('transect_segments', {
                id,
                transect_id: fk('transects', 'id', 'CASCADE', false),
                type: { type: Sequelize.STRING, allowNull: false },
                start_utc: utc(false),
                end_utc: utc(),
                notes: { type: Sequelize.TEXT, allowNull: true },
                ...provenance,
            }, opts);
            await queryInterface.addIndex('transect_segments', ['transect_id', 'type', 'start_utc'],
                { unique: true, name: 'transect_segments_transect_type_start', ...opts });
            await sequelize.query(
                `ALTER TABLE transect_segments ADD CONSTRAINT transect_segments_type CHECK (type IN (${
                    SEGMENT_TYPES.map((t) => `'${t}'`).join(', ')}))`, opts);

            // One row per dive per second. Every reading as the source recorded it.
            await queryInterface.createTable('position_samples', {
                dive_id: { ...fk('dives', 'id', 'CASCADE', false), primaryKey: true },
                recorded_at: { type: Sequelize.DATE, allowNull: false, primaryKey: true },
                latitude: { type: Sequelize.DOUBLE, allowNull: true },
                longitude: { type: Sequelize.DOUBLE, allowNull: true },
                utm_zone: { type: Sequelize.SMALLINT, allowNull: true },
                easting: { type: Sequelize.DOUBLE, allowNull: true },
                northing: { type: Sequelize.DOUBLE, allowNull: true },
                // The Gulf keeps the unsmoothed position beside the processed one.
                easting_raw: { type: Sequelize.DOUBLE, allowNull: true },
                northing_raw: { type: Sequelize.DOUBLE, allowNull: true },
                depth_m: { type: Sequelize.DOUBLE, allowNull: true },
                heading: { type: Sequelize.DOUBLE, allowNull: true },
                pitch: { type: Sequelize.DOUBLE, allowNull: true },
                roll: { type: Sequelize.DOUBLE, allowNull: true },
                camera_tilt: { type: Sequelize.DOUBLE, allowNull: true },
                // CAMPA's Down_Range and the Gulf's Height Off Bottom: the altitude sensor.
                altitude_m: { type: Sequelize.DOUBLE, allowNull: true },
                forward_range_m: { type: Sequelize.DOUBLE, allowNull: true },
                temperature: { type: Sequelize.DOUBLE, allowNull: true },
                conductivity: { type: Sequelize.DOUBLE, allowNull: true },
                total_dissolved_solids: { type: Sequelize.DOUBLE, allowNull: true },
                salinity: { type: Sequelize.DOUBLE, allowNull: true },
                specific_gravity: { type: Sequelize.DOUBLE, allowNull: true },
                dissolved_oxygen: { type: Sequelize.DOUBLE, allowNull: true },
                o2_saturation: { type: Sequelize.DOUBLE, allowNull: true },
                // A bad reading is marked, never altered or deleted. The rule is not settled yet.
                suspect: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
                ...provenance,
            }, opts);

            await queryInterface.addColumn('sessions', 'transect_id', fk('transects', 'id', 'SET NULL'), opts);
            await queryInterface.addIndex('sessions', ['transect_id'], { name: 'sessions_transect_id', ...opts });

            // Every area a site is in, its ancestors included, so a query by region needs no recursion.
            await sequelize.query(`
                CREATE VIEW site_areas_all AS
                WITH RECURSIVE up AS (
                    SELECT sa.site_id, a.id AS area_id, a.parent_area_id
                      FROM site_areas sa JOIN areas a ON a.id = sa.area_id
                    UNION
                    SELECT up.site_id, p.id, p.parent_area_id
                      FROM up JOIN areas p ON p.id = up.parent_area_id
                )
                SELECT up.site_id, up.area_id, k.key AS kind, a.name, a.implementation_year
                  FROM up JOIN areas a ON a.id = up.area_id JOIN area_kinds k ON k.id = a.area_kind_id`, opts);

            const comments = {
                imports: 'One row per source file loaded into the position tables (#393).',
                area_kinds: 'The kinds of grouping a site can sit in: region, locality, MPA group ...',
                areas: 'A named grouping of sites, with the next grouping up its chain.',
                sites: 'A surveyed place, shared by every project that visits it.',
                site_areas: 'The lowest area of each chain a site is in. site_areas_all adds the ancestors.',
                vehicles: 'The ROV a dive used.',
                dives: 'One ROV dive. Position belongs to the dive; site only when it has no transects.',
                transects: 'One pass along a line within a dive (CAMPA "line", Gulf "transect"). One site.',
                transect_segments: 'A stop, pull, off or sample within a transect. One row per type.',
                position_samples: 'The ROV position and sensor record, one row per dive per second (UTC), as recorded.',
            };
            for (const [table, text] of Object.entries(comments)) {
                await sequelize.query(`COMMENT ON TABLE ${table} IS :text`, { ...opts, replacements: { text } });
            }
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await sequelize.query('DROP VIEW IF EXISTS site_areas_all', opts);
            await queryInterface.removeColumn('sessions', 'transect_id', opts);
            for (const table of ['position_samples', 'transect_segments', 'transects', 'dives']) {
                await queryInterface.dropTable(table, opts);
            }
            await queryInterface.removeColumn('projects', 'vessel', opts);
            await queryInterface.removeColumn('projects', 'cruise_id', opts);
            for (const table of ['vehicles', 'site_areas', 'sites', 'areas', 'area_kinds', 'imports']) {
                await queryInterface.dropTable(table, opts);
            }
        });
    },
};
