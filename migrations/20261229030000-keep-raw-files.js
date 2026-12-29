/**
 * Raw ROV files are kept for good (#405), so the setting for how many cruises to keep goes.
 *
 * It held that one number and nothing else. No file and no other row is touched.
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.dropTable('positional_storage_settings');
    },

    async down(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.createTable('positional_storage_settings', {
                id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true, defaultValue: 1 },
                keep_cruises: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 3 },
                changed_by_user_id: {
                    type: Sequelize.INTEGER,
                    allowNull: true,
                    references: { model: 'users', key: 'user_id' },
                    onDelete: 'SET NULL',
                    onUpdate: 'CASCADE',
                },
                changed_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
            }, { transaction });
            for (const sql of [
                'ALTER TABLE positional_storage_settings ADD CONSTRAINT positional_storage_settings_one_row CHECK (id = 1)',
                'ALTER TABLE positional_storage_settings ADD CONSTRAINT positional_storage_settings_keep_positive CHECK (keep_cruises > 0)',
                // The code that reads this removes files, so it comes back set to remove none.
                'INSERT INTO positional_storage_settings (id, keep_cruises) VALUES (1, 1000)',
            ]) await queryInterface.sequelize.query(sql, { transaction });
        });
    },
};
