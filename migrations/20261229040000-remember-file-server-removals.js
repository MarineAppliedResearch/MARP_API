/**
 * How far MARP has read the file server's record of what it removed (MARP#40).
 *
 * The file server removes pictures to stay within their limit, and MARP asks which. These two
 * say where it got to, and with which file server. Two empty columns; no row is changed.
 */

'use strict';

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.addColumn('file_server_settings', 'removals_server', { type: Sequelize.TEXT, allowNull: true }, { transaction });
            await queryInterface.addColumn('file_server_settings', 'removals_after', { type: Sequelize.BIGINT, allowNull: true }, { transaction });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.removeColumn('file_server_settings', 'removals_after', { transaction });
            await queryInterface.removeColumn('file_server_settings', 'removals_server', { transaction });
        });
    },
};
