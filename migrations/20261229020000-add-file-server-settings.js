/**
 * What the admin page may change about the file server (MARP#40).
 *
 * `public_url` is where browsers can reach it. Null means MARP passes files on itself.
 * Where MARP reaches it, and the key the two share, are in .env.
 *
 * A new table of one row, as `map_tile_settings` is. No existing row is touched.
 */

'use strict';

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.createTable('file_server_settings', {
                id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true, defaultValue: 1 },
                public_url: { type: Sequelize.TEXT, allowNull: true },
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
                'ALTER TABLE file_server_settings ADD CONSTRAINT file_server_settings_one_row CHECK (id = 1)',
                { transaction });
            await queryInterface.sequelize.query('INSERT INTO file_server_settings (id) VALUES (1)', { transaction });
        });
    },

    async down(queryInterface) {
        await queryInterface.dropTable('file_server_settings');
    },
};
