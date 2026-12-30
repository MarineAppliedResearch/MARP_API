/**
 * Which version each file server runs, and how changing to a newer one went (MARP#40).
 *
 * `program_release` is when that version was made, in seconds, so a larger one is newer. A file
 * server reports all four itself. Nothing else in the table changes.
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(`ALTER TABLE file_servers
            ADD COLUMN program_commit TEXT,
            ADD COLUMN program_release BIGINT,
            ADD COLUMN update_state TEXT,
            ADD COLUMN update_reason TEXT`);
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query('ALTER TABLE file_servers DROP COLUMN program_commit, DROP COLUMN program_release, DROP COLUMN update_state, DROP COLUMN update_reason');
    },
};
