/**
 * A model row with no weights is removed, and kept in an archive (#379).
 *
 * Production's `ml_models` holds rows the old desktop training script wrote: 63 of them on the
 * 2026-12-07 backup, with no `artifact_sha256` and a `storage_path` naming a folder on the
 * machine that trained them. MARP cannot run them, no observation points at them, and re-runs
 * under one name made duplicates. Isaac, 2026-12-07: a model with no weights should not be in
 * the database.
 *
 * **Removed, not lost.** Every row that goes -- the model, its species rows, its training runs
 * and everything hanging off them, the training curves included -- is first copied as JSON into
 * `legacy_model_archive`, and `down` puts it all back exactly.
 *
 * **Not wrapped in `db/data-integrity.js`**, deliberately: that guard is for migrations that may
 * lose nothing, and counts every reference that goes with a deleted row as a loss. This one
 * checks its own work instead, in the same transaction: every row deleted was archived, table
 * by table, and no observation pointed at a model it removed -- if one did, nothing is done.
 *
 * Refs MarineAppliedResearch/MARP_API#379
 *
 * @fileoverview Migration removing model rows without weights into an archive.
 * @module migrations/a-model-without-weights-is-not-a-model
 */

'use strict';

/** The models that go: no weights recorded in MARP. */
const WEIGHTLESS = 'SELECT id FROM ml_models WHERE artifact_sha256 IS NULL';

/** Their training runs, and those runs' summaries. */
const RUNS = `SELECT id FROM training_runs WHERE model_id IN (${WEIGHTLESS})`;
const SUMMARIES = `SELECT id FROM metrics_summary WHERE training_run_id IN (${RUNS})`;

/**
 * What goes, child before parent, and how each table's rows are chosen. Deleted in this order;
 * `down` restores in the reverse order, parent before child.
 */
const TABLES = [
    ['metrics_curves', `metrics_summary_id IN (${SUMMARIES})`],
    ['training_run_confusion_matrices', `training_run_id IN (${RUNS})`],
    ['artifacts', `training_run_id IN (${RUNS})`],
    ['metrics_summary', `training_run_id IN (${RUNS})`],
    ['hyperparameters', `training_run_id IN (${RUNS})`],
    ['epochs', `training_run_id IN (${RUNS})`],
    ['model_species', `model_id IN (${WEIGHTLESS})`],
    ['training_runs', `model_id IN (${WEIGHTLESS})`],
    ['ml_models', `id IN (${WEIGHTLESS})`],
];

const count = async (sequelize, sql, transaction) => {
    const [[row]] = await sequelize.query(`SELECT count(*)::int AS n FROM (${sql}) x`, { transaction });

    return row.n;
};

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS legacy_model_archive (
                     id           SERIAL PRIMARY KEY,
                     source_table VARCHAR(64) NOT NULL,
                     row          JSONB NOT NULL,
                     archived_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
                 )`,
                { transaction }
            );
            await sequelize.query(
                `COMMENT ON TABLE legacy_model_archive IS
                   'Model rows with no weights, and what hung off them, removed by migration 20261207120000 (#379). Its down migration puts them back.'`,
                { transaction }
            );

            // Never take a model an observation points at: its provenance would go with it.
            const pointedAt = await count(sequelize,
                `SELECT 1 FROM observations WHERE ml_model_id IN (${WEIGHTLESS})`, transaction);

            if (pointedAt) {
                throw new Error(`${pointedAt} observation(s) point at a model with no weights; nothing was removed.`);
            }

            for (const [table, where] of TABLES) {
                const wanted = await count(sequelize, `SELECT 1 FROM ${table} WHERE ${where}`, transaction);

                await sequelize.query(
                    `INSERT INTO legacy_model_archive (source_table, row)
                     SELECT '${table}', to_jsonb(t) FROM ${table} t WHERE ${where}`,
                    { transaction }
                );

                const archived = await count(sequelize,
                    `SELECT 1 FROM legacy_model_archive WHERE source_table = '${table}'`, transaction);

                await sequelize.query(`DELETE FROM ${table} WHERE ${where}`, { transaction });

                const left = await count(sequelize, `SELECT 1 FROM ${table} WHERE ${where}`, transaction);

                if (archived < wanted || left) {
                    throw new Error(`${table}: ${wanted} to remove, ${archived} archived, ${left} left behind; nothing was removed.`);
                }
                console.log(`[weightless models] ${table}: ${wanted} removed and archived`);
            }

            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const transaction = await sequelize.transaction();

        try {
            for (const [table] of [...TABLES].reverse()) {
                await sequelize.query(
                    `INSERT INTO ${table}
                     SELECT (jsonb_populate_record(NULL::${table}, row)).* FROM legacy_model_archive
                      WHERE source_table = '${table}' ORDER BY id`,
                    { transaction }
                );
                await sequelize.query(
                    `SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST((SELECT max(id) FROM ${table}), 1))`,
                    { transaction }
                );
            }
            await sequelize.query('DROP TABLE legacy_model_archive', { transaction });
            await transaction.commit();
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    },
};
