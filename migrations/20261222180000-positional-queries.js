'use strict';
/**
 * Saved queries for a cruise (#405, R8a, 2026-12-22).
 *
 * - positional_queries: look-ups (change nothing) and checks (expect no rows), each a definition
 *   MARP runs itself -- never SQL. Editing makes a new version and supersedes the old; withdrawing
 *   keeps it, with who and why, as fix steps do.
 * - positional_fix_steps.name: a fix built in the designer has a name, like any saved query.
 * - Two more kinds of fix: `formula` (set a column) and `delete` (take readings out).
 *
 * @fileoverview Migration for saved queries.
 * @module migrations/positional-queries
 */

const KINDS = (list) => `CHECK (kind IN (${list.map((k) => `'${k}'`).join(', ')}))`;

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            const user = () => ({ type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'user_id' }, onDelete: 'SET NULL' });
            await queryInterface.addColumn('positional_fix_steps', 'name', { type: Sequelize.TEXT, allowNull: true }, opts);
            await sequelize.query('ALTER TABLE positional_fix_steps DROP CONSTRAINT positional_fix_steps_kind', opts);
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_kind ${KINDS(['time_offset', 'mark_bad', 'formula', 'delete'])}`, opts);

            await queryInterface.createTable('positional_queries', {
                id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
                project_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'projects', key: 'project_id' }, onDelete: 'CASCADE' },
                kind: { type: Sequelize.STRING, allowNull: false },
                name: { type: Sequelize.TEXT, allowNull: false },
                scope: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
                definition: { type: Sequelize.JSONB, allowNull: false },
                reason: { type: Sequelize.TEXT, allowNull: true },
                replaces_query_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'positional_queries', key: 'id' }, onDelete: 'SET NULL' },
                created_by_user_id: user(),
                created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
                superseded_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_at: { type: Sequelize.DATE, allowNull: true },
                withdrawn_by_user_id: user(),
                withdrawn_reason: { type: Sequelize.TEXT, allowNull: true },
            }, opts);
            await sequelize.query(`ALTER TABLE positional_queries ADD CONSTRAINT positional_queries_kind CHECK (kind IN ('lookup', 'check'))`, opts);
            await queryInterface.addIndex('positional_queries', ['project_id'], { name: 'positional_queries_project', ...opts });
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            await queryInterface.dropTable('positional_queries', { transaction });
            await sequelize.query(`DELETE FROM positional_fix_steps WHERE kind IN ('formula', 'delete')`, { transaction });
            await sequelize.query('ALTER TABLE positional_fix_steps DROP CONSTRAINT positional_fix_steps_kind', { transaction });
            await sequelize.query(`ALTER TABLE positional_fix_steps ADD CONSTRAINT positional_fix_steps_kind ${KINDS(['time_offset', 'mark_bad'])}`, { transaction });
            await queryInterface.removeColumn('positional_fix_steps', 'name', { transaction });
        });
    },
};
