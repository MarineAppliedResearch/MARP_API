/** The latest released version of each MARP client application (#261). */

const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
    class ApplicationVersions extends Model {}

    ApplicationVersions.init({
        app_id: { type: DataTypes.STRING(100), allowNull: false, primaryKey: true },
        latest_version: { type: DataTypes.STRING(32), allowNull: false },
        release_notes: { type: DataTypes.TEXT, allowNull: true },
        download_url: { type: DataTypes.TEXT, allowNull: true },
        published_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
        published_at: { type: DataTypes.DATE, allowNull: false },
    }, {
        sequelize,
        modelName: 'application_versions',
        tableName: 'application_versions',
        schema: 'public',
        timestamps: false,
    });

    return ApplicationVersions;
};
