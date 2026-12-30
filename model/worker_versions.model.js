'use strict';

const { Model } = require('sequelize');

/** A worker version MARP hosts itself, and what it is made of (MARP#40). */
module.exports = (sequelize, DataTypes) => {
    class WorkerVersions extends Model {
        static associate(models) {
            this.belongsTo(models.users, { as: 'addedBy', foreignKey: 'added_by_user_id' });
        }
    }

    WorkerVersions.init({
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        version: { type: DataTypes.STRING(64), allowNull: false },
        platform: { type: DataTypes.STRING(32), allowNull: false },
        architecture: { type: DataTypes.STRING(32), allowNull: false },
        manifest: { type: DataTypes.JSONB, allowNull: false },
        added_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
        added_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
    }, {
        sequelize,
        modelName: 'worker_versions',
        tableName: 'worker_versions',
        schema: 'public',
        timestamps: false,
    });
    return WorkerVersions;
};
