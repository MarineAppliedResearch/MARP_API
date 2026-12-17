/**
 * The latest released version of each application, and whether a client is behind it
 * (#261).
 *
 * Versions are dotted whole numbers, one to four parts: `7`, `7.4`, `7.4.1`. A missing
 * part counts as zero, so `7.4` and `7.4.0` are the same release. Anything else is
 * refused rather than compared, so a malformed version can never report an update.
 *
 * @fileoverview Application version registry rules.
 * @module service/application-version.service
 */

'use strict';

const repository = require('../repository/application-version.repository');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');

/** One to four dotted whole numbers. */
const VERSION_PATTERN = /^\d+(\.\d+){0,3}$/;

/** What an application id may contain; the GUI's is `Video_Processing_GUI`. */
const APP_ID_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * The version's parts as numbers, or null when it is not a version.
 *
 * @param {*} version
 * @returns {Array<number>|null}
 */
function parseVersion(version) {
    if (typeof version !== 'string' || !VERSION_PATTERN.test(version.trim())) {
        return null;
    }
    return version.trim().split('.').map(Number);
}

/**
 * Negative when a is older, zero when equal, positive when a is newer. Both must
 * already be parsed; a missing part counts as zero.
 *
 * @param {Array<number>} a
 * @param {Array<number>} b
 * @returns {number}
 */
function compareVersions(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        const diff = (a[i] || 0) - (b[i] || 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/** Refuses an id that could not have been published. */
function checkAppId(appId) {
    if (typeof appId !== 'string' || !APP_ID_PATTERN.test(appId)) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR,
            'The application id may contain only letters, digits, "_", "." and "-", up to 100 characters.');
    }
}

/** A version the caller sent, refused by name when it is not one. */
function requireVersion(field, value) {
    if (parseVersion(value) === null) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR,
            `"${field}" must be dotted whole numbers, one to four parts, such as 7.4.1.`);
    }
    return value.trim();
}

/** The record as both routes return it. */
function describe(row, currentVersion) {
    return {
        app_id: row.app_id,
        latest_version: row.latest_version,
        published_at: row.published_at,
        release_notes: row.release_notes,
        download_url: row.download_url,
        current_version: currentVersion === undefined ? null : currentVersion,
        // Null rather than false when no current version was given: nothing was asked.
        update_available: currentVersion === undefined
            ? null
            : compareVersions(parseVersion(row.latest_version), parseVersion(currentVersion)) > 0,
    };
}

/**
 * The application's latest version, and whether `currentVersion` is behind it.
 *
 * @param {string} appId
 * @param {string|undefined} currentVersion - Absent means "just tell me the latest".
 * @returns {Promise<Object>}
 */
async function check(appId, currentVersion) {
    checkAppId(appId);
    const current = currentVersion === undefined || currentVersion === ''
        ? undefined
        : requireVersion('current_version', currentVersion);

    const row = await repository.find(appId);
    if (!row) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND,
            `No version has been published for "${appId}".`);
    }
    return describe(row, current);
}

/**
 * Records a release as the application's latest. Replaces what was there, including
 * with an older number -- a release can be withdrawn by publishing the previous one.
 *
 * @param {Object} input
 * @returns {Promise<Object>}
 */
async function publish({ appId, latestVersion, releaseNotes, downloadUrl, userId }) {
    checkAppId(appId);
    const row = await repository.publish({
        appId,
        latestVersion: requireVersion('latest_version', latestVersion),
        releaseNotes: releaseNotes == null || releaseNotes === '' ? null : String(releaseNotes),
        downloadUrl: downloadUrl == null || downloadUrl === '' ? null : String(downloadUrl),
        userId: userId || null,
    });
    return describe(row, undefined);
}

module.exports = { check, publish, parseVersion, compareVersions };
