'use strict';

const repository = require('../repository/worker_provisioning.repository');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const workerReleases = require('../config/worker-releases');
const workerFiles = require('./worker-files.service');
const { WORKER_LOG } = require('../config/gpu-orchestration');

const STATES = new Set(['current', 'update_available', 'update_requested', 'updating', 'succeeded', 'failed', 'rolled_back']);

/** What somebody at the computer can have chosen for it. */
const OPERATOR_ACTIONS = new Set(['running', 'pause', 'finish', 'stop']);
const SHA256 = /^[0-9a-f]{64}$/i;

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
     * The newest version MARP hosts, whether workers are being offered it, and how much of what
     * installing one downloads MARP has a copy of (#424, MARP#40).
     *
     * @returns {Promise<Object>} `{version, approved, copies}`; `version` is null when there is none.
     */
    async newestPublished() {
        const newest = await workerFiles.withPackage();
        return {
            version: newest ? newest.version : null,
            approved: newest ? await repository.isApproved(newest.version) : false,
            copies: await workerFiles.copies(),
        };
    }

    /**
     * Offers a version MARP hosts to every worker it suits (#424).
     *
     * Each takes it at its next check-in once its jobs are done. Approving one again leaves the
     * version as it is, and asks the workers that do not have it once more.
     *
     * @param {Object} body - `{version}`; without one, the newest there is.
     * @param {number|null} userId - Who approved it.
     * @returns {Promise<Object>} `{version, releases, asked}`: one release per runtime, and how many workers were asked.
     */
    async approvePublished(body, userId) {
        const wanted = body.version === undefined || body.version === null ? null : requiredString(body.version, 'version', 64);
        if (wanted !== null && !workerFiles.PLAIN_NAME.test(wanted)) {
            throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'version must be a version such as 0.1.40.');
        }
        const found = await workerFiles.withPackage(wanted);
        if (!found) {
            throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND,
                wanted ? `MARP does not have worker version ${wanted}.` : 'MARP has no worker version yet.');
        }
        const { version, platform, architecture, manifest } = found;
        const releases = await repository.approveForRuntimes({
            version,
            platform,
            architecture,
            download_url: workerFiles.addressOf(manifest.package),
            size_bytes: manifest.package.size_bytes,
            sha256: manifest.package.sha256,
            approved_at: new Date(),
            approved_by_user_id: userId || null,
        }, manifest.compute_runtimes);
        return { version, releases, asked: await repository.askWorkersToTake(version, releases) };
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

    /**
     * @param {string} [reachedAt] - The address the worker reached MARP at, such as
     *   `https://marp:3001`. A version MARP hosts is fetched from there, whatever it is.
     */
    async checkIn(workerId, tokenId, body, reachedAt = '') {
        if (!tokenId) throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'A worker service credential is required.');
        if (body.update_state && !STATES.has(body.update_state)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'update_state is invalid.');
        if (body.operator_action && !OPERATOR_ACTIONS.has(body.operator_action)) throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'operator_action is invalid.');
        const result = await repository.checkIn({
            workerId: Number(workerId),
            tokenId,
            version: requiredString(body.installed_version, 'installed_version', 64),
            platform: requiredString(body.platform, 'platform', 32),
            architecture: requiredString(body.architecture, 'architecture', 32),
            computeRuntime: requiredString(body.compute_runtime, 'compute_runtime', 32),
            updateState: body.update_state,
            updateMessage: body.update_message ? String(body.update_message).slice(0, 2000) : null,
            operatorAction: body.operator_action || null,
            answeredResume: body.answered_resume ? String(body.answered_resume) : null,
        });
        if (!result) throw new ApiError(403, ERROR_CODES.FORBIDDEN, 'This credential does not belong to that worker.');
        for (const release of [result.latest_release, result.desired_release]) {
            if (release && release.download_url.startsWith('/')) release.download_url = reachedAt + release.download_url;
        }
        return result;
    }
}

module.exports = new WorkerProvisioningService();
