'use strict';

/**
 * Every epoch is scored on the held-out dive-lines, and a worker can say a mid-run file
 * has landed (MARP_API#391).
 *
 * **Four nullable columns on `epochs`.** The worker now validates each epoch's weights on
 * the dataset's `test` split -- dive-lines no training run uses -- as well as the eval
 * split, and reports the results as `test/precision`, `test/recall`, `test/mAP50` and
 * `test/mAP50-95`. `db/epoch-metrics.js` maps them here. Named `test_` beside the
 * unprefixed eval columns, the way `train_` sits beside them for the losses.
 *
 * **One more event kind, `artifact`.** The worker hands every epoch's weights and its
 * resume point to MARP as it goes, and sends this event when one has landed, so MARP
 * records the `artifacts` row then rather than waiting for the end of the run. The check
 * constraint spells the vocabulary out, as `config/gpu-orchestration.js` says it must.
 *
 * Additive and reversible: nullable columns, and a constraint that accepts more than it
 * did. Nothing is backfilled -- no epoch before this was scored on the held-out split.
 *
 * @fileoverview Migration adding the held-out epoch columns and the artifact event kind.
 * @module migrations/every-epoch-is-scored-on-the-held-out-dives
 */

const { guardDataIntegrity } = require('../db/data-integrity');

/** Column to the comment that says what it holds and what null means. */
const COLUMNS = {
    test_precision: 'Precision on the held-out test split (dive-lines no training run uses), scored by the worker at the end of this epoch. Null when the dataset has no test split or the worker did not score it. Never used to choose an epoch, so the chosen epoch keeps an honest test.',
    test_recall: 'Recall on the held-out test split at the end of this epoch. Null when not scored.',
    test_map50: 'mAP at 0.5 IoU on the held-out test split at the end of this epoch. map50 beside it is the eval split. Null when not scored.',
    test_map5095: 'mAP averaged over IoU 0.5 to 0.95 on the held-out test split at the end of this epoch. Null when not scored.',
};

/** Event kinds before and after. */
const EVENT_KINDS = {
    before: ['metric', 'log', 'note', 'settings'],
    after: ['metric', 'log', 'note', 'settings', 'artifact'],
};

/**
 * Renders a list as a SQL `IN (...)` body. Every value is a constant in this file.
 *
 * @param {Array<string>} values - Allowed values.
 * @returns {string} Quoted, comma-separated values.
 */
function inList(values) {
    return values.map((value) => `'${value}'`).join(', ');
}

/**
 * Replace the event kind constraint with one allowing `kinds`.
 *
 * @async
 * @param {Object} sequelize - The connection.
 * @param {Object} transaction - The open transaction.
 * @param {Array<string>} kinds - Allowed kinds.
 * @returns {Promise<void>}
 */
async function setEventKinds(sequelize, transaction, kinds) {
    await sequelize.query(
        'ALTER TABLE gpu_job_events DROP CONSTRAINT gpu_job_events_kind_check',
        { transaction }
    );
    await sequelize.query(
        `ALTER TABLE gpu_job_events
           ADD CONSTRAINT gpu_job_events_kind_check
           CHECK (kind IN (${inList(kinds)}))`,
        { transaction }
    );
}

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            // Additive, so the guard should report that nothing moved; running it proves that.
            await guardDataIntegrity({
                sequelize,
                transaction,
                tables: ['epochs', 'gpu_job_events'],
                label: 'held-out-epochs',
                work: async () => {
                    await sequelize.query(
                        `ALTER TABLE epochs
                           ADD COLUMN IF NOT EXISTS test_precision DOUBLE PRECISION,
                           ADD COLUMN IF NOT EXISTS test_recall    DOUBLE PRECISION,
                           ADD COLUMN IF NOT EXISTS test_map50     DOUBLE PRECISION,
                           ADD COLUMN IF NOT EXISTS test_map5095   DOUBLE PRECISION`,
                        { transaction }
                    );

                    for (const [column, comment] of Object.entries(COLUMNS)) {
                        await sequelize.query(
                            `COMMENT ON COLUMN epochs.${column} IS '${comment}'`,
                            { transaction }
                        );
                    }

                    await setEventKinds(sequelize, transaction, EVENT_KINDS.after);
                },
            });

            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    /**
     * Drops the columns and narrows the event kinds back.
     *
     * The `artifact` events are deleted first, because the narrower constraint cannot be
     * added while they exist. The `artifacts` rows they recorded stay: those are ordinary
     * artifacts of their job. The held-out scores dropped with the columns are still in
     * the metric events they were read from.
     *
     * @async
     * @param {Object} queryInterface - Sequelize QueryInterface.
     * @returns {Promise<void>}
     */
    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            const [scored] = await sequelize.query(
                `SELECT count(*)::int AS n FROM epochs
                  WHERE test_precision IS NOT NULL OR test_recall IS NOT NULL
                     OR test_map50 IS NOT NULL OR test_map5095 IS NOT NULL`,
                { transaction }
            );
            console.log(
                `[held-out-epochs] down: ${scored?.[0]?.n ?? 0} epoch row(s) hold held-out scores that `
                + 'this will discard; they remain in gpu_job_events.'
            );

            const [, removed] = await sequelize.query(
                "DELETE FROM gpu_job_events WHERE kind = 'artifact'",
                { transaction }
            );
            console.log(`[held-out-epochs] down: removed ${removed?.rowCount ?? 0} artifact event(s)`);

            await setEventKinds(sequelize, transaction, EVENT_KINDS.before);

            await sequelize.query(
                `ALTER TABLE epochs
                   DROP COLUMN IF EXISTS test_precision,
                   DROP COLUMN IF EXISTS test_recall,
                   DROP COLUMN IF EXISTS test_map50,
                   DROP COLUMN IF EXISTS test_map5095`,
                { transaction }
            );

            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },
};
