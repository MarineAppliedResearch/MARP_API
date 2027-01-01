/**
 * What was chosen at a worker's own computer, and a resume MARP has asked of it.
 *
 * A worker stopped from its own window, tray or Start menu never said so, and MARP drew it as
 * idle while it took no work: VP2 sat that way for two days. `operator_action` is the choice as
 * the worker last reported it: `running`, `pause`, `finish` or `stop`, and null from a worker too
 * old to say. `resume_requested_at` is when somebody pressed Resume in MARP, kept until the
 * worker answers it.
 *
 * Reversible. `down` drops both, and nothing else reads them.
 */

'use strict';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(`
            ALTER TABLE gpu_workers
                ADD COLUMN operator_action VARCHAR(16)
                    CHECK (operator_action IN ('running', 'pause', 'finish', 'stop')),
                ADD COLUMN resume_requested_at TIMESTAMPTZ`);
    },
    async down(queryInterface) {
        await queryInterface.sequelize.query(
            'ALTER TABLE gpu_workers DROP COLUMN IF EXISTS operator_action, DROP COLUMN IF EXISTS resume_requested_at');
    },
};
