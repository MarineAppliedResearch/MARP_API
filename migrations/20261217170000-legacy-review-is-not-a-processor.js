/**
 * The Legacy Review account is disabled, so the annotation GUI does not offer it (#393).
 *
 * `20261207130000-r-notes-are-promoted-as-legacy-review` made `Legacy Review` the reviewer of
 * record for production's R-noted training decisions: an account nobody signs in as. It was
 * created `active`, and the GUI's processor picker lists every account that is not disabled
 * or deleted (Isaac, 2026-12-17: the list "should hide accounts that can't sign in"), so it
 * would have appeared there for every annotator. Disabled, it keeps its decisions and its
 * name on them; only the picker loses it.
 *
 * Reversible: `down` makes it active again, only if this left it disabled.
 *
 * Refs MarineAppliedResearch/MARP_API#393
 *
 * @fileoverview Migration disabling the Legacy Review account.
 * @module migrations/legacy-review-is-not-a-processor
 */

'use strict';

const USERNAME = 'legacy-review';

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.query(
            `UPDATE users SET status = 'disabled', "updatedAt" = NOW() WHERE username = :username AND status = 'active'`,
            { replacements: { username: USERNAME } });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query(
            `UPDATE users SET status = 'active', "updatedAt" = NOW() WHERE username = :username AND status = 'disabled'`,
            { replacements: { username: USERNAME } });
    },
};
