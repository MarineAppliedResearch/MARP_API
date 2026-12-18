'use strict';

/**
 * Projects entered twice by accident become one (#393, decided 2026-12-15).
 *
 * `CAMPA-2025`, `CAMPA 2025` and `2025 CAMPA` are one survey; so are `SALT 4` and
 * `Salt 4`. Nothing stopped a second spelling being created, and a project's rows
 * ended up split across two names -- a position file for the cruise can only be
 * matched to one of them.
 *
 * **Nothing is lost.** Every row pointing at an absorbed project is re-pointed at the
 * survivor, and each move is written down in `project_merge_moves`. Every old name is
 * kept in `project_aliases`, so a lookup by a former name still finds the project --
 * the processing manual has people pull data by typing the project's name. `down`
 * puts every project, name and row back where it was.
 *
 * The survivor is the project holding the data; it takes the name the CAMPA files
 * themselves use (`CAMPA 2025`, matching `CAMPA 2024`).
 *
 * **Found by name, not by id.** Projects are survey data: CI builds a database with
 * none, and there this creates the two record tables and moves nothing.
 *
 * Every table referring to `projects` is found from the database rather than listed
 * here, so a reference added later is moved too. Wrapped in `db/data-integrity.js`:
 * only `projects` may lose rows.
 *
 * @fileoverview Data migration merging duplicate projects.
 * @module migrations/duplicate-projects-become-one
 */

const { guardDataIntegrity } = require('../db/data-integrity');

/** Survivor first; `name` is what it is called afterwards. */
const MERGES = [
    { keep: 'CAMPA-2025', name: 'CAMPA 2025', absorb: ['CAMPA 2025', '2025 CAMPA'] },
    { keep: 'SALT 4', name: 'SALT 4', absorb: ['Salt 4'] },
];

/**
 * Every foreign key column pointing at projects.project_id, with its table's own key.
 *
 * @param {Object} sequelize - Sequelize instance.
 * @param {Object} transaction - Transaction to run inside.
 * @returns {Promise<Array<{table: string, column: string, key: string}>>}
 */
async function referencesToProjects(sequelize, transaction) {
    return sequelize.query(
        `SELECT child.relname AS "table", col.attname AS "column", pk.attname AS "key"
           FROM pg_constraint c
           JOIN pg_class child  ON child.oid = c.conrelid
           JOIN pg_class parent ON parent.oid = c.confrelid
           JOIN pg_attribute col ON col.attrelid = c.conrelid AND col.attnum = c.conkey[1]
           JOIN pg_index i ON i.indrelid = c.conrelid AND i.indisprimary AND array_length(i.indkey::int2[], 1) = 1
           JOIN pg_attribute pk ON pk.attrelid = c.conrelid AND pk.attnum = i.indkey[0]
          WHERE c.contype = 'f' AND parent.relname = 'projects' AND child.relname NOT IN ('project_aliases')
          ORDER BY 1, 2`,
        { type: sequelize.constructor.QueryTypes.SELECT, transaction }
    );
}

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        const { QueryTypes } = Sequelize;

        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };

            // Every name a project has had. former_project_id is null for a rename of the survivor itself.
            await queryInterface.createTable('project_aliases', {
                alias: { type: Sequelize.STRING, primaryKey: true, allowNull: false },
                project_id: {
                    type: Sequelize.INTEGER, allowNull: false,
                    references: { model: 'projects', key: 'project_id' }, onDelete: 'CASCADE',
                },
                former_project_id: { type: Sequelize.INTEGER, allowNull: true },
                former_created_at: { type: Sequelize.DATE, allowNull: true },
                former_updated_at: { type: Sequelize.DATE, allowNull: true },
                merged_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
            }, opts);

            // Each row re-pointed, so down can put it back.
            await queryInterface.createTable('project_merge_moves', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
                table_name: { type: Sequelize.STRING, allowNull: false },
                column_name: { type: Sequelize.STRING, allowNull: false },
                key_column: { type: Sequelize.STRING, allowNull: false },
                key_value: { type: Sequelize.TEXT, allowNull: false },
                from_project_id: { type: Sequelize.INTEGER, allowNull: false },
                to_project_id: { type: Sequelize.INTEGER, allowNull: false },
            }, opts);

            const refs = await referencesToProjects(sequelize, transaction);
            const tables = ['projects', ...new Set(refs.map((r) => r.table))];

            await guardDataIntegrity({
                sequelize, transaction, tables, mayShrink: ['projects'], label: 'merge-projects',
                work: async () => {
                    for (const merge of MERGES) {
                        const [keep] = await sequelize.query(
                            'SELECT project_id FROM projects WHERE name = :name',
                            { ...opts, type: QueryTypes.SELECT, replacements: { name: merge.keep } });
                        if (!keep) continue;

                        for (const name of merge.absorb) {
                            const [gone] = await sequelize.query(
                                'SELECT project_id, "createdAt", "updatedAt" FROM projects WHERE name = :name',
                                { ...opts, type: QueryTypes.SELECT, replacements: { name } });
                            if (!gone || gone.project_id === keep.project_id) continue;

                            for (const ref of refs) {
                                const r = { from: gone.project_id, to: keep.project_id };
                                await sequelize.query(
                                    `INSERT INTO project_merge_moves (table_name, column_name, key_column, key_value, from_project_id, to_project_id)
                                     SELECT :table, :column, :key, "${ref.key}"::text, :from, :to
                                       FROM "${ref.table}" WHERE "${ref.column}" = :from`,
                                    { ...opts, replacements: { ...r, table: ref.table, column: ref.column, key: ref.key } });
                                await sequelize.query(
                                    `UPDATE "${ref.table}" SET "${ref.column}" = :to WHERE "${ref.column}" = :from`,
                                    { ...opts, replacements: r });
                            }
                            await sequelize.query(
                                `INSERT INTO project_aliases (alias, project_id, former_project_id, former_created_at, former_updated_at)
                                 VALUES (:name, :keep, :gone, :created, :updated)`,
                                { ...opts, replacements: {
                                    name, keep: keep.project_id, gone: gone.project_id,
                                    created: gone.createdAt, updated: gone.updatedAt,
                                } });
                            await sequelize.query('DELETE FROM projects WHERE project_id = :gone',
                                { ...opts, replacements: { gone: gone.project_id } });
                        }

                        if (merge.name !== merge.keep) {
                            await sequelize.query(
                                'INSERT INTO project_aliases (alias, project_id) VALUES (:old, :keep)',
                                { ...opts, replacements: { old: merge.keep, keep: keep.project_id } });
                            await sequelize.query(
                                'UPDATE projects SET name = :name, "updatedAt" = NOW() WHERE project_id = :keep',
                                { ...opts, replacements: { name: merge.name, keep: keep.project_id } });
                        }
                    }
                },
            });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const { QueryTypes } = sequelize.constructor;

        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const aliases = await sequelize.query('SELECT * FROM project_aliases ORDER BY former_project_id NULLS FIRST',
                { ...opts, type: QueryTypes.SELECT });

            // Renames first, so a survivor gives back a name an absorbed project needs.
            for (const a of aliases.filter((x) => x.former_project_id === null)) {
                await sequelize.query('UPDATE projects SET name = :alias WHERE project_id = :id',
                    { ...opts, replacements: { alias: a.alias, id: a.project_id } });
            }
            for (const a of aliases.filter((x) => x.former_project_id !== null)) {
                await sequelize.query(
                    `INSERT INTO projects (project_id, name, "createdAt", "updatedAt")
                     VALUES (:id, :alias, COALESCE(:created, NOW()), COALESCE(:updated, NOW()))`,
                    { ...opts, replacements: {
                        id: a.former_project_id, alias: a.alias, created: a.former_created_at, updated: a.former_updated_at,
                    } });
            }
            const moves = await sequelize.query('SELECT * FROM project_merge_moves ORDER BY id',
                { ...opts, type: QueryTypes.SELECT });
            for (const m of moves) {
                await sequelize.query(
                    `UPDATE "${m.table_name}" SET "${m.column_name}" = :from WHERE "${m.key_column}"::text = :key`,
                    { ...opts, replacements: { from: m.from_project_id, key: m.key_value } });
            }
            await queryInterface.dropTable('project_merge_moves', opts);
            await queryInterface.dropTable('project_aliases', opts);
        });
    },
};
