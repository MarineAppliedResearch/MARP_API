/**
 * Reads and writes the latest released version of each application (#261).
 *
 * @fileoverview Database access for application_versions.
 * @module repository/application-version.repository
 */

'use strict';

const db = require('../model');
const { QueryTypes } = db.Sequelize;

/** The columns every read returns, in the shape the service passes on. */
const COLUMNS = 'app_id, latest_version, release_notes, download_url, published_by_user_id, published_at';

/**
 * One application's record, or undefined when it has never been published.
 *
 * @param {string} appId
 * @returns {Promise<Object|undefined>}
 */
async function find(appId) {
    const [row] = await db.sequelize.query(
        `SELECT ${COLUMNS} FROM application_versions WHERE app_id = :appId`,
        { replacements: { appId }, type: QueryTypes.SELECT }
    );
    return row;
}

/**
 * Creates the application's record or replaces it. Publishing again is how a new
 * release is recorded, so the latest write wins.
 *
 * @param {Object} record
 * @returns {Promise<Object>} The stored record.
 */
async function publish({ appId, latestVersion, releaseNotes, downloadUrl, userId }) {
    const [row] = await db.sequelize.query(
        `INSERT INTO application_versions
                (app_id, latest_version, release_notes, download_url, published_by_user_id, published_at)
         VALUES (:appId, :latestVersion, :releaseNotes, :downloadUrl, :userId, NOW())
         ON CONFLICT (app_id) DO UPDATE
            SET latest_version = EXCLUDED.latest_version,
                release_notes = EXCLUDED.release_notes,
                download_url = EXCLUDED.download_url,
                published_by_user_id = EXCLUDED.published_by_user_id,
                published_at = EXCLUDED.published_at
         RETURNING ${COLUMNS}`,
        { replacements: { appId, latestVersion, releaseNotes, downloadUrl, userId }, type: QueryTypes.SELECT }
    );
    return row;
}

module.exports = { find, publish };
