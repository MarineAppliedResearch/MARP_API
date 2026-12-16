'use strict';

/**
 * Where an imported observation came from (#393, R19-R22).
 *
 * The archived surveys' observations come from Access files, not from the annotation GUI,
 * so each one records the import (file + checksum) and the table and row it was read
 * from. That makes a re-run add nothing, and lets any value be traced back to its file.
 *
 * `extra` holds what the file records that MARP's observation has no column for -- a
 * gorgonian's condition, the file's own species code where MARP's differs -- so nothing
 * the file says is lost.
 *
 * Also: CCMPA 2007 records times the ROV was snagged, a deviation like a stop or a pull,
 * so `transect_segments` accepts `snag`.
 *
 * Reversible. `down` drops the table (the observations stay) and removes snag segments.
 *
 * @fileoverview Migration adding observation_imports.
 * @module migrations/observation-imports
 */

const OLD_TYPES = ['stop', 'pull', 'off', 'sample'];

const typeCheck = (types) => `ALTER TABLE transect_segments ADD CONSTRAINT transect_segments_type CHECK (type IN (${
    types.map((t) => `'${t}'`).join(', ')}))`;

module.exports = {
    async up(queryInterface, Sequelize) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.createTable('observation_imports', {
                observation_id: {
                    type: Sequelize.INTEGER, allowNull: false, primaryKey: true,
                    references: { model: 'observations', key: 'observation_id' }, onDelete: 'CASCADE',
                },
                import_id: {
                    type: Sequelize.INTEGER, allowNull: false,
                    references: { model: 'imports', key: 'id' }, onDelete: 'CASCADE',
                },
                source_table: { type: Sequelize.STRING(64), allowNull: false },
                source_id: { type: Sequelize.STRING(64), allowNull: false },
                extra: { type: Sequelize.JSONB, allowNull: true },
            }, opts);
            await queryInterface.addIndex('observation_imports', ['import_id', 'source_table', 'source_id'],
                { unique: true, name: 'observation_imports_source', ...opts });
            await sequelize.query(
                "COMMENT ON TABLE observation_imports IS 'For an observation read from a file rather than recorded in MARP: the import, and the table and row it came from. extra holds what the file records that observations has no column for.'",
                opts);

            await sequelize.query('ALTER TABLE transect_segments DROP CONSTRAINT transect_segments_type', opts);
            await sequelize.query(typeCheck([...OLD_TYPES, 'snag']), opts);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const opts = { transaction };
            await queryInterface.dropTable('observation_imports', opts);
            await sequelize.query("DELETE FROM transect_segments WHERE type = 'snag'", opts);
            await sequelize.query('ALTER TABLE transect_segments DROP CONSTRAINT transect_segments_type', opts);
            await sequelize.query(typeCheck(OLD_TYPES), opts);
        });
    },
};
