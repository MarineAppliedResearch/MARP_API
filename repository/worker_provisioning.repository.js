'use strict';

const crypto = require('crypto');
const db = require('../model');
const { WORKER_LOG } = require('../config/gpu-orchestration');
const { isBefore, updatesItself } = require('../config/worker-releases');

const WORKER_APP_NAME = 'MARP Inference Workers';
const WORKER_PERMISSIONS = ['workers:enrol', 'jobs:execute', 'jobs:write'];

function hashSecret(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function rawSecret(prefix) {
    return `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
}

class WorkerProvisioningRepository {
    async credentialWorker(tokenId) {
        return db.gpu_workers.findOne({ where: { service_token_id: tokenId } });
    }

    async credentialOwnsAttempt(tokenId, attemptId) {
        const [row] = await db.sequelize.query(
            `SELECT 1
               FROM gpu_job_attempts AS attempt
               JOIN gpu_workers AS worker ON worker.id = attempt.worker_id
              WHERE attempt.id = :attemptId
                AND worker.service_token_id = :tokenId`,
            {
                replacements: { tokenId, attemptId },
                type: db.Sequelize.QueryTypes.SELECT,
            }
        );
        return Boolean(row);
    }

    async createActivationCode({ label, expiresAt, maxUses, createdByUserId }) {
        const code = rawSecret('activate');
        const row = await db.worker_activation_codes.create({
            code_prefix: code.slice(0, 16),
            code_hash: hashSecret(code),
            label: label || null,
            expires_at: expiresAt,
            max_uses: maxUses,
            created_by_user_id: createdByUserId || null,
        });
        return { ...row.get({ plain: true }), code_hash: undefined, activation_code: code };
    }

    async activate({ activationCode, localId, name, platform, architecture, compute_runtime, workerVersion }) {
        return db.sequelize.transaction(async (transaction) => {
            // No code is an open join (2026-12-24); a code, when given, is checked and spent as before.
            const code = activationCode === null ? null : await db.worker_activation_codes.findOne({
                where: { code_hash: hashSecret(activationCode) },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            // `max_uses` null means no limit (#208): the code in the volunteer installer must
            // not stop working at a number nobody is watching. Revoking is the control.
            const spent = code && code.max_uses != null && code.use_count >= code.max_uses;
            if (activationCode !== null && (!code || code.revoked_at || spent || new Date(code.expires_at) <= new Date())) return null;

            let client = await db.service_clients.findOne({
                where: { name: WORKER_APP_NAME },
                transaction,
            });
            if (!client) {
                client = await db.service_clients.create({
                    name: WORKER_APP_NAME,
                    description: 'Individually revocable credentials for activated inference workers.',
                    status: 'active',
                }, { transaction });
            }

            let worker = await db.gpu_workers.findOne({
                where: { local_id: localId },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });
            // A machine that already activated is issued a fresh credential and its old one is
            // revoked, rather than being refused (#217). Activation spends the code before the
            // worker writes what it was given, so any failure in that window -- a bad write, a
            // full disk, a process killed -- used to leave a machine the coordinator believed
            // was enrolled and that could authenticate as nobody, with no way back without an
            // administrator. Unattended volunteer enrolment has no administrator.
            const previousTokenId = worker ? worker.service_token_id : null;
            if (!worker) {
                worker = await db.gpu_workers.create({
                    local_id: localId,
                    name,
                    state: 'offline',
                    slot_count: 1,
                    worker_version: workerVersion || null,
                    platform,
                    architecture,
                    compute_runtime,
                }, { transaction });
            }

            const credential = rawSecret('svc');
            const token = await db.service_tokens.create({
                service_client_id: client.service_client_id,
                token_prefix: credential.slice(0, 12),
                token_hash: hashSecret(credential),
            }, { transaction });
            const permissions = await db.permissions.findAll({
                where: { key: WORKER_PERMISSIONS },
                transaction,
            });
            if (permissions.length !== WORKER_PERMISSIONS.length) {
                throw new Error('Worker permission catalog is incomplete.');
            }
            await db.service_token_permissions.bulkCreate(permissions.map((permission) => ({
                service_token_id: token.service_token_id,
                permission_id: permission.permission_id,
            })), { transaction });

            await worker.update({
                service_token_id: token.service_token_id,
                platform,
                architecture,
                compute_runtime,
                worker_version: workerVersion || worker.worker_version,
            }, { transaction });
            // The credential this machine held before is revoked as the new one is issued, so a
            // re-enrolment never leaves two live credentials for one machine (#217).
            if (previousTokenId) {
                await db.service_tokens.update(
                    { revoked_at: new Date() },
                    { where: { service_token_id: previousTokenId }, transaction }
                );
            }
            if (code) await code.update({
                use_count: code.use_count + 1,
                consumed_at: new Date(),
                consumed_by_worker_id: worker.id,
            }, { transaction });

            return {
                worker_id: String(worker.id),
                credential,
                token_prefix: token.token_prefix,
            };
        });
    }

    async registerRelease(fields) {
        return db.worker_releases.create(fields);
    }

    /**
     * Approves one published version for each runtime it serves (#424).
     *
     * One row per runtime, because that is how a worker's check-in finds its release. A
     * version already approved is left exactly as it was: a release is never replaced.
     *
     * @param {Object} shared - What every row has in common, from the release's own manifest.
     * @param {Array<string>} runtimes - The runtimes the package serves.
     * @returns {Promise<Array<Object>>} The rows, whether made now or before.
     */
    async approveForRuntimes(shared, runtimes) {
        return db.sequelize.transaction(async (transaction) => {
            const rows = [];
            for (const compute_runtime of runtimes) {
                const { version, platform, architecture } = shared;
                const [row] = await db.worker_releases.findOrCreate({
                    where: { version, platform, architecture, compute_runtime },
                    defaults: { ...shared, compute_runtime },
                    transaction,
                });
                rows.push(row.get({ plain: true }));
            }
            return rows;
        });
    }

    /**
     * Asks every worker behind a version, and able to update itself, to take it now (#424).
     *
     * Being offered it is enough for one that has not tried it. This is for one that tried and
     * failed, which leaves it alone until it is asked by name. Those that cannot are not asked:
     * a worker from before 0.1.40 would stop its jobs, and fail.
     *
     * @param {string} version - The version.
     * @param {Array<Object>} releases - Its releases, one per runtime.
     * @returns {Promise<number>} How many were asked.
     */
    async askWorkersToTake(version, releases) {
        const workers = await db.gpu_workers.findAll({
            where: { state: { [db.Sequelize.Op.ne]: 'retired' } },
            attributes: ['id', 'worker_version', 'platform', 'architecture', 'compute_runtime'],
        });
        let asked = 0;
        for (const worker of workers) {
            if (!updatesItself(worker) || !isBefore(worker.worker_version, version)) continue;
            const release = releases.find((one) => one.platform === worker.platform
                && one.architecture === worker.architecture && one.compute_runtime === worker.compute_runtime);
            if (!release) continue;
            await worker.update({ desired_release_id: release.id, update_state: 'update_requested', update_message: null });
            asked += 1;
        }
        return asked;
    }

    /**
     * Whether any runtime of a version has been approved.
     *
     * @param {string} version - The version.
     * @returns {Promise<boolean>} True when it has.
     */
    async isApproved(version) {
        return (await db.worker_releases.count({ where: { version } })) > 0;
    }

    /**
     * Records lines of a worker's log, and removes that worker's oldest (#424).
     *
     * @param {number} workerId - The machine.
     * @param {string|null} workerVersion - The version sending them.
     * @param {Array<Object>} lines - `{run, seq, at, level, message}`, already checked.
     * @returns {Promise<number>} How many were new. One sent before is not counted again.
     */
    async recordLogs(workerId, workerVersion, lines) {
        return db.sequelize.transaction(async (transaction) => {
            const [stored] = await db.sequelize.query(
                `INSERT INTO gpu_worker_logs (worker_id, run, seq, at, level, message, worker_version)
                 SELECT :workerId, line.run, line.seq, line.at, line.level, line.message, :workerVersion
                   FROM jsonb_to_recordset(CAST(:lines AS jsonb))
                        AS line(run text, seq integer, at timestamptz, level text, message text)
                  ORDER BY line.at, line.seq
                 ON CONFLICT (worker_id, run, seq) DO NOTHING
                 RETURNING id`,
                { replacements: { workerId, workerVersion, lines: JSON.stringify(lines) }, transaction }
            );

            // Only when something was added, so a resent batch costs one read.
            if (stored.length) {
                await db.sequelize.query(
                    `DELETE FROM gpu_worker_logs
                      WHERE worker_id = :workerId
                        AND (received_at < NOW() - make_interval(days => :days)
                             OR id <= COALESCE((SELECT id FROM gpu_worker_logs WHERE worker_id = :workerId
                                                 ORDER BY id DESC OFFSET :keep LIMIT 1), 0))`,
                    { replacements: { workerId, days: WORKER_LOG.KEEP_DAYS, keep: WORKER_LOG.KEEP_LINES }, transaction }
                );
            }
            return stored.length;
        });
    }

    /**
     * Reads workers' logs, newest first (#424).
     *
     * @param {Object} which - `{workerId, levels, before, limit}`; the first three may be null.
     * @returns {Promise<Array<Object>>} The lines, each with its machine's name.
     */
    async readLogs({ workerId, levels, before, limit }) {
        const where = {};
        if (workerId !== null) where.worker_id = workerId;
        if (levels) where.level = levels;
        if (before !== null) where.id = { [db.Sequelize.Op.lt]: before };
        const rows = await db.gpu_worker_logs.findAll({
            where,
            include: [{ model: db.gpu_workers, attributes: ['name'] }],
            order: [['id', 'DESC']],
            limit,
        });
        return rows.map((row) => {
            const { gpu_worker: worker, ...line } = row.get({ plain: true });
            return { ...line, id: Number(line.id), worker_name: worker ? worker.name : null };
        });
    }

    async listReleases() {
        return db.worker_releases.findAll({
            order: [['approved_at', 'DESC'], ['id', 'DESC']],
        });
    }

    async setDesiredRelease(workerId, releaseId) {
        const worker = await db.gpu_workers.findByPk(workerId);
        const release = await db.worker_releases.findByPk(releaseId);
        if (!worker || !release) return null;
        if (worker.platform && worker.platform !== release.platform) return { incompatible: true };
        if (worker.architecture && worker.architecture !== release.architecture) return { incompatible: true };
        await worker.update({ desired_release_id: release.id, update_state: 'update_requested', update_message: null });
        return this.getWorkerUpdate(worker.id);
    }

    async checkIn({ workerId, tokenId, version, platform, architecture, computeRuntime, updateState, updateMessage, operatorAction, answeredResume }) {
        const worker = await db.gpu_workers.findByPk(workerId);
        if (!worker || Number(worker.service_token_id) !== Number(tokenId)) return null;

        const latest = await db.worker_releases.findOne({
            where: { platform, architecture, compute_runtime: computeRuntime },
            order: [['approved_at', 'DESC'], ['id', 'DESC']],
        });
        const desired = worker.desired_release_id
            ? await db.worker_releases.findByPk(worker.desired_release_id)
            : null;
        let state = updateState;
        if (!state) {
            if (!desired && ['failed', 'rolled_back'].includes(worker.update_state)) state = worker.update_state;
            else if (desired && (desired.version !== version || desired.compute_runtime !== computeRuntime)) state = 'update_requested';
            else if (latest && latest.version !== version) state = 'update_available';
            else state = 'current';
        }
        const terminalUpdate = ['succeeded', 'failed', 'rolled_back'].includes(state);

        /* A resume is sent until the worker says it answered that one. Obeying it is not enough
           to go by: somebody at the computer may have chosen Stop again since. */
        const asked = worker.resume_requested_at;
        const answered = !asked || !operatorAction || operatorAction === 'running' || answeredResume === asked.toISOString();
        await worker.update({
            worker_version: version,
            platform,
            architecture,
            compute_runtime: computeRuntime,
            update_state: state,
            update_message: updateMessage || (state === worker.update_state ? worker.update_message : null),
            update_reported_at: new Date(),
            last_seen_at: new Date(),
            /* One that is stopped asks for no work, so this is all MARP hears from it. */
            state: worker.state === 'offline' ? 'online' : worker.state,
            operator_action: operatorAction || null,
            resume_requested_at: answered ? null : asked,
            desired_release_id: terminalUpdate ? null : worker.desired_release_id,
        });
        return {
            worker_id: String(worker.id),
            installed_version: version,
            update_state: state,
            latest_release: latest ? latest.get({ plain: true }) : null,
            desired_release: !terminalUpdate && desired ? desired.get({ plain: true }) : null,
            resume_request: answered ? null : asked.toISOString(),
        };
    }

    async getWorkerUpdate(workerId) {
        return db.gpu_workers.findByPk(workerId, {
            include: [{ model: db.worker_releases, as: 'desiredRelease' }],
        });
    }
}

module.exports = new WorkerProvisioningRepository();
