'use strict';

const repository = require('../repository/worker_provisioning.repository');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const workerReleases = require('../config/worker-releases');
const { WORKER_LOG } = require('../config/gpu-orchestration');

const STATES = new Set(['current', 'update_available', 'update_requested', 'updating', 'succeeded', 'failed', 'rolled_back']);
const SHA256 = /^[0-9a-f]{64}$/i;

/** What a version, and a file in a release, may be called: both become part of an address. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** How long GitHub is given to answer, in milliseconds. */
const MANIFEST_TIMEOUT_MS = 15000;

function requiredString(value, name, max = 255) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${name} is required and must be at most ${max} characters.`);
    }
    return value.trim();
}

class WorkerProvisioningService {
    async authorizeWorker(workerId, principal) {
        if (principal && principal.type === 'user') return;
        if (!principal || principal.type !== 'service' || !principal.tokenId) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'A worker service credential is required.');
        }
        const bound = await repository.credentialWorker(principal.tokenId);
        if (!bound || Number(bound.id) !== Number(workerId)) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This credential belongs to a different worker.');
        }
    }

    async authorizeEnrol(localId, principal) {
        if (principal && principal.type === 'user') return;
        if (!principal || principal.type !== 'service' || !principal.tokenId) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'A worker service credential is required.');
        }
        const bound = await repository.credentialWorker(principal.tokenId);
        if (!bound || bound.local_id !== localId) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This credential belongs to a different worker identity.');
        }
    }

    async authorizeAttempt(attemptId, principal) {
        if (principal && principal.type === 'user') return;
        if (!principal || principal.type !== 'service' || !principal.tokenId) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'A worker service credential is required.');
        }
        const ownsAttempt = await repository.credentialOwnsAttempt(principal.tokenId, Number(attemptId));
        if (!ownsAttempt) {
            throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This attempt belongs to a different worker.');
        }
    }

    createActivationCode(body, userId) {
        const ttlMinutes = Number(body.ttl_minutes || 60);
        const maxUses = Number(body.max_uses || 1);
        if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 10080) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'ttl_minutes must be between 1 and 10080.');
        }
        if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10000) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'max_uses must be between 1 and 10000.');
        }
        return repository.createActivationCode({
            label: body.label,
            expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
            maxUses,
            createdByUserId: userId,
        });
    }

    async activate(body) {
        const result = await repository.activate({
            // Optional: a worker joins with no code at all, and an administrator removes one that should
            // not be there (2026-12-24). A code that is given must still be a valid one.
            activationCode: body.activation_code ? requiredString(body.activation_code, 'activation_code', 128) : null,
            localId: requiredString(body.local_id, 'local_id', 128),
            name: requiredString(body.name, 'name'),
            platform: requiredString(body.platform, 'platform', 32),
            architecture: requiredString(body.architecture, 'architecture', 32),
            compute_runtime: requiredString(body.compute_runtime, 'compute_runtime', 32),
            workerVersion: body.worker_version ? requiredString(body.worker_version, 'worker_version', 64) : null,
        });
        if (!result) throw new ApiError(401, ERROR_CODES.UNAUTHORIZED, 'Activation code is invalid, expired, or already used.');
        return result;
    }

    registerRelease(body, userId) {
        const size = Number(body.size_bytes);
        if (!Number.isSafeInteger(size) || size < 1) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'size_bytes must be a positive integer.');
        const sha256 = requiredString(body.sha256, 'sha256', 64).toLowerCase();
        if (!SHA256.test(sha256)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'sha256 must be 64 hexadecimal characters.');
        let url;
        try { url = new URL(requiredString(body.download_url, 'download_url', 4096)); } catch { throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'download_url must be an absolute HTTPS URL.'); }
        // An allowlist of places we publish from, rather than one hardcoded host (#253). The
        // size and SHA-256 below are unchanged and are what stop the file being swapped; this
        // answers the different question of whether the publisher is ours. An `http://` source
        // is refused unless an operator deliberately listed one, which is how a coordinator
        // with no trusted certificate serves its own updates.
        if (!workerReleases.isAllowedSource(url.toString())) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, workerReleases.sourceRefusal());
        }
        if (url.protocol !== 'https:' && !workerReleases.SOURCES.some((source) => source.startsWith('http://') && url.toString().startsWith(source))) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'download_url must use HTTPS.');
        }
        return repository.registerRelease({
            version: requiredString(body.version, 'version', 64),
            platform: requiredString(body.platform, 'platform', 32),
            architecture: requiredString(body.architecture, 'architecture', 32),
            compute_runtime: requiredString(body.compute_runtime, 'compute_runtime', 32),
            download_url: url.toString(),
            size_bytes: size,
            sha256,
            approved_at: new Date(),
            approved_by_user_id: userId || null,
        });
    }

    /**
     * Reads what a published version says about itself (#424).
     *
     * @param {string|null} version - A version, or null for the newest one published.
     * @returns {Promise<Object|null>} Its manifest, checked; null when there is no such release.
     */
    async publishedManifest(version) {
        if (version !== null && !PLAIN_NAME.test(version)) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'version must be a version such as 0.1.40.');
        }
        let answer;
        try {
            answer = await fetch(workerReleases.manifestUrl(version), { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
        } catch (error) {
            throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR, `GitHub could not be reached: ${error.message}`);
        }
        if (answer.status === 404) return null;
        if (!answer.ok) throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR, `GitHub answered ${answer.status} for the release.`);

        // A worker downloads and runs what this names, so nothing in it is taken on trust: the
        // file has to be one in our own release, and every field what it says it is.
        const manifest = await answer.json().catch(() => null);
        const sound = manifest
            && PLAIN_NAME.test(manifest.version) && (version === null || manifest.version === version)
            && PLAIN_NAME.test(manifest.file) && SHA256.test(manifest.sha256)
            && Number.isSafeInteger(manifest.size_bytes) && manifest.size_bytes > 0
            && PLAIN_NAME.test(manifest.platform) && PLAIN_NAME.test(manifest.architecture)
            && Array.isArray(manifest.compute_runtimes) && manifest.compute_runtimes.length > 0
            && manifest.compute_runtimes.every((runtime) => PLAIN_NAME.test(runtime) && runtime.length <= 32);
        if (!sound) throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR, 'The release does not describe itself properly.');
        return manifest;
    }

    /**
     * The newest version published, and whether workers are being offered it (#424).
     *
     * @returns {Promise<Object>} `{version, approved}`; `version` is null when there is none.
     */
    async newestPublished() {
        const manifest = await this.publishedManifest(null);
        if (!manifest) return { version: null, approved: false };
        return { version: manifest.version, approved: await repository.isApproved(manifest.version) };
    }

    /**
     * Offers a published version to every worker it suits (#424).
     *
     * Each takes it at its next check-in once its jobs are done. Approving one twice changes
     * nothing.
     *
     * @param {Object} body - `{version}`; without one, the newest published.
     * @param {number|null} userId - Who approved it.
     * @returns {Promise<Object>} `{version, releases}`, one release per runtime.
     */
    async approvePublished(body, userId) {
        const wanted = body.version === undefined || body.version === null ? null : requiredString(body.version, 'version', 64);
        const manifest = await this.publishedManifest(wanted);
        if (!manifest) {
            throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND,
                wanted ? `Version ${wanted} has not been published on GitHub.` : 'No version has been published on GitHub.');
        }
        const { version, platform, architecture, file, size_bytes: size, sha256 } = manifest;
        const releases = await repository.approveForRuntimes({
            version,
            platform,
            architecture,
            download_url: `${workerReleases.GITHUB_SOURCE}v${version}/${file}`,
            size_bytes: size,
            sha256: sha256.toLowerCase(),
            approved_at: new Date(),
            approved_by_user_id: userId || null,
        }, manifest.compute_runtimes);
        return { version, releases };
    }

    /**
     * Takes lines of a worker's own log (#424).
     *
     * @param {number|string} workerId - The machine, already matched to its credential.
     * @param {Object} body - `{worker_version, lines}`.
     * @returns {Promise<Object>} `{stored}`, how many of them were new.
     */
    async recordLogs(workerId, body) {
        const { lines } = body;
        if (!Array.isArray(lines) || lines.length > WORKER_LOG.MAX_BATCH) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `lines must be a list of at most ${WORKER_LOG.MAX_BATCH}.`);
        }
        const kept = lines.map((line, index) => {
            const at = new Date(line && line.at);
            const sound = line && typeof line.run === 'string' && /^[0-9A-Za-z_-]{1,40}$/.test(line.run)
                && Number.isSafeInteger(line.seq) && line.seq >= 0 && line.seq <= 2147483647
                && !Number.isNaN(at.getTime())
                && WORKER_LOG.LEVELS.includes(line.level) && typeof line.message === 'string';
            if (!sound) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `lines[${index}] is not a log line.`);
            // PostgreSQL cannot hold a NUL in text, and one would refuse the whole batch.
            return { run: line.run, seq: line.seq, at: at.toISOString(), level: line.level,
                message: line.message.replace(/\u0000/g, '').slice(0, WORKER_LOG.MAX_MESSAGE) };
        });
        const version = body.worker_version ? requiredString(body.worker_version, 'worker_version', 64) : null;
        return { stored: kept.length ? await repository.recordLogs(Number(workerId), version, kept) : 0 };
    }

    /**
     * Reads workers' logs, newest first (#424).
     *
     * @param {Object} query - `worker_id`, `problems`, `before` and `limit`, all optional.
     * @returns {Promise<Object>} `{lines, next_before}`; `next_before` is null at the end.
     */
    async readLogs(query) {
        const whole = (name) => {
            if (query[name] === undefined || query[name] === '') return null;
            const value = Number(query[name]);
            if (!Number.isSafeInteger(value) || value < 1) {
                throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${name} must be a positive integer.`);
            }
            return value;
        };
        const limit = Math.min(whole('limit') || 100, 500);
        const lines = await repository.readLogs({
            workerId: whole('worker_id'),
            levels: ['true', '1'].includes(String(query.problems)) ? WORKER_LOG.PROBLEM_LEVELS.slice() : null,
            before: whole('before'),
            limit,
        });
        return { lines, next_before: lines.length === limit ? lines[lines.length - 1].id : null };
    }

    listReleases() {
        return repository.listReleases();
    }

    async setDesiredRelease(workerId, body) {
        const parsedWorkerId = Number(workerId);
        if (!Number.isInteger(parsedWorkerId)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'worker id must be an integer.');
        const releaseId = Number(body.release_id);
        if (!Number.isInteger(releaseId)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'release_id must be an integer.');
        const result = await repository.setDesiredRelease(parsedWorkerId, releaseId);
        if (!result) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'Worker or release was not found.');
        if (result.incompatible) throw new ApiError(409, ERROR_CODES.CONFLICT, 'Release platform or architecture does not match the worker.');
        return result;
    }

    async getWorkerUpdate(workerId) {
        const parsedWorkerId = Number(workerId);
        if (!Number.isInteger(parsedWorkerId)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'worker id must be an integer.');
        const result = await repository.getWorkerUpdate(parsedWorkerId);
        if (!result) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, 'Worker was not found.');
        return result;
    }

    async checkIn(workerId, tokenId, body) {
        if (!tokenId) throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'A worker service credential is required.');
        if (body.update_state && !STATES.has(body.update_state)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'update_state is invalid.');
        const result = await repository.checkIn({
            workerId: Number(workerId),
            tokenId,
            version: requiredString(body.installed_version, 'installed_version', 64),
            platform: requiredString(body.platform, 'platform', 32),
            architecture: requiredString(body.architecture, 'architecture', 32),
            computeRuntime: requiredString(body.compute_runtime, 'compute_runtime', 32),
            updateState: body.update_state,
            updateMessage: body.update_message ? String(body.update_message).slice(0, 2000) : null,
        });
        if (!result) throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This credential does not belong to that worker.');
        return result;
    }
}

module.exports = new WorkerProvisioningService();
