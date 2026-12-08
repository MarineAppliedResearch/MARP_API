'use strict';

/**
 * Each epoch's score for each species, not only the run's at the end.
 *
 * `metrics_summary` holds per-class numbers once, for the best checkpoint after
 * training. A run whose rare species collapse at epoch 8 and whose overall mAP
 * only sags looks unremarkable on every chart MARP draws, and the collapse is
 * visible only after the run is over -- which is how the CAMPA group-1 run was
 * misread (#268).
 *
 * **A table of its own rather than an epoch column on `metrics_summary`.**
 * Every reader of that table takes it to mean "what the run measured when it
 * finished"; rows for every epoch beside them would change what it answers.
 *
 * **Class name, no species id.** The chart is keyed by the model's own class
 * names, which is how the worker reports them. Resolving to a species is
 * `metrics_summary`'s job at the end of the run, where it matters for
 * crediting a model; doing it for every epoch is cost for no reader.
 *
 * Additive and reversible: one new table, dropped by `down`.
 *
 * @fileoverview Migration adding the per-epoch per-class metrics table.
 * @module migrations/every-epoch-keeps-each-species-score
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable('epoch_class_metrics', {
            id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },

            // Deleting an epoch takes its per-class rows with it: they mean nothing alone.
            epoch_id: {
                type: Sequelize.INTEGER,
                allowNull: false,
                references: { model: 'epochs', key: 'id' },
                onDelete: 'CASCADE',
            },

            // box or seg, as on metrics_summary: a segmentation run scores each class twice.
            metric_family: { type: Sequelize.STRING, allowNull: false },
            class_name: { type: Sequelize.STRING, allowNull: false },

            precision: { type: Sequelize.DOUBLE, allowNull: true },
            recall: { type: Sequelize.DOUBLE, allowNull: true },
            f1_score: { type: Sequelize.DOUBLE, allowNull: true },
            map50: { type: Sequelize.DOUBLE, allowNull: true },
            map5095: { type: Sequelize.DOUBLE, allowNull: true },

            // How much the numbers rest on: instances and frames of this class scored.
            support: { type: Sequelize.INTEGER, allowNull: true },
            image_count: { type: Sequelize.INTEGER, allowNull: true },

            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        });

        // One row per class per family per epoch; a replayed event inserts nothing.
        await queryInterface.addIndex('epoch_class_metrics', ['epoch_id', 'metric_family', 'class_name'], {
            unique: true,
            name: 'epoch_class_metrics_epoch_family_class',
        });

        await queryInterface.sequelize.query(
            `COMMENT ON TABLE epoch_class_metrics IS 'Each species'' validation score at each epoch `
            + `of a training run, as the worker reported it. The end-of-run figures stay in `
            + `metrics_summary; a class the validator did not evaluate that epoch has no row.'`
        );
    },

    async down(queryInterface) {
        await queryInterface.dropTable('epoch_class_metrics');
    },
};
