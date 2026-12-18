/**
 * The one setting of the Dive map's tile cache (#393): how much disk the kept map tiles may
 * use before the oldest are removed. Set from the admin panel.
 *
 * A new table of one row, as `review_imagery_settings` is. No existing row is touched.
 */

'use strict';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

module.exports = {
    async up(queryInterface, Sequelize) {
        const transaction = await queryInterface.sequelize.transaction();
        try {
            await queryInterface.createTable('map_tile_settings', {
                id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true, defaultValue: 1 },
                max_bytes: { type: Sequelize.BIGINT, allowNull: false, defaultValue: DEFAULT_MAX_BYTES },
                changed_by_user_id: {
                    type: Sequelize.INTEGER,
                    allowNull: true,
                    references: { model: 'users', key: 'user_id' },
                    onDelete: 'SET NULL',
                    onUpdate: 'CASCADE',
                },
                changed_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
            }, { transaction });
            await queryInterface.sequelize.query(
                'ALTER TABLE map_tile_settings ADD CONSTRAINT map_tile_settings_one_row CHECK (id = 1)',
                { transaction });
            await queryInterface.sequelize.query(
                'ALTER TABLE map_tile_settings ADD CONSTRAINT map_tile_settings_max_bytes_positive CHECK (max_bytes > 0)',
                { transaction });
            await queryInterface.sequelize.query('INSERT INTO map_tile_settings (id) VALUES (1)', { transaction });
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        await queryInterface.dropTable('map_tile_settings');
    },
};
