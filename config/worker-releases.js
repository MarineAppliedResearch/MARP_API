/**
 * Where a worker release registered by hand may be downloaded from (#253).
 *
 * The versions MARP hosts itself, which is how workers are normally updated, are in
 * `service/worker-files.service.js` and do not go through here.
 *
 * A worker downloads whatever a release's `download_url` names and runs it, so the host is
 * the one part of the row that says *who published this*. The size and the SHA-256 are
 * checked before anything is staged, which is what stops a file being swapped underneath us
 * -- but both come from the same row as the URL, so integrity alone cannot answer "is this
 * ours". The allowlist answers that, and it is a **list of places we publish from** rather
 * than the single hardcoded host it used to be (Isaac, 2026-10-14: *"can't we just have them
 * download directly from us or github if we want?"*).
 *
 * **Prefixes, not hosts.** `https://github.com/` would accept any repository's assets;
 * matching the whole prefix keeps it to ours.
 *
 * **HTTPS unless an operator says otherwise.** A download over plain HTTP is still verified
 * by hash, so tampering is caught and the staged copy thrown away, but it is readable and
 * redirectable on the way. An `http://` source is therefore only ever allowed because
 * somebody put one in `WORKER_RELEASE_SOURCES` deliberately -- today that is how a
 * coordinator without a trusted certificate serves its own updates.
 *
 * @fileoverview Allowed sources for worker release archives.
 * @module config/worker-releases
 */

'use strict';

/** The GitHub releases of this project, which is where the rule started and still applies. */
const GITHUB_SOURCE = 'https://github.com/MarineAppliedResearch/marp-inference-worker/releases/download/';

/**
 * The URL prefixes a release may be downloaded from.
 *
 * `WORKER_RELEASE_SOURCES` is a comma-separated list and **adds to** the GitHub one rather
 * than replacing it, so a deployment that configures its own server does not quietly stop
 * accepting the releases we publish. Unset, this is exactly the rule that was hardcoded.
 *
 * @constant
 * @type {Array<string>}
 */
const SOURCES = [
    GITHUB_SOURCE,
    ...String(process.env.WORKER_RELEASE_SOURCES || '')
        .split(',')
        .map((source) => source.trim())
        .filter(Boolean),
];

/** The first worker that can take a version MARP offers. One before it needs the installer run once. */
const UPDATES_ITSELF_FROM = '0.1.40';

const numbers = (version) => (String(version || '').split('+')[0].match(/\d+/g) || []).map(Number);

/**
 * Whether one worker version comes before another, by its numbers: 0.1.9 is before 0.1.10.
 *
 * @param {string|null} version
 * @param {string} other
 * @returns {boolean} False when `version` has no numbers in it.
 */
function isBefore(version, other) {
    const [a, b] = [numbers(version), numbers(other)];
    if (!a.length) return false;
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
    }
    return false;
}

/**
 * Whether a worker can update itself. Only the Windows one does so far.
 *
 * @param {Object} worker - Its `worker_version` and `platform`.
 * @returns {boolean}
 */
function updatesItself({ worker_version: version, platform }) {
    return numbers(version).length > 0 && !isBefore(version, UPDATES_ITSELF_FROM) && platform !== 'linux';
}

/**
 * Whether a download URL is one MARP will let a worker fetch from.
 *
 * @param {string} downloadUrl - The absolute URL from the release row.
 * @returns {boolean} True when it begins with an allowed prefix.
 */
function isAllowedSource(downloadUrl) {
    return SOURCES.some((source) => String(downloadUrl).startsWith(source));
}

/**
 * What to tell somebody whose URL was refused. It names the sources rather than saying
 * "not allowed", because the fix is to publish somewhere on this list or to add one.
 *
 * @returns {string}
 */
function sourceRefusal() {
    return 'download_url must begin with one of the release sources MARP publishes from: '
        + `${SOURCES.join(', ')}. Add another with WORKER_RELEASE_SOURCES.`;
}

module.exports = {
    isBefore,
    updatesItself,
    GITHUB_SOURCE,
    SOURCES,
    isAllowedSource,
    sourceRefusal,
};
