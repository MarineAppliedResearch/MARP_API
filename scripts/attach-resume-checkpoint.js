/**
 * Makes a saved training checkpoint the one a GPU job carries on from.
 *
 * A training job resumes from its newest `resume` artifact (#319), which a worker
 * uploads when it is paused or fails. Some runs lose that: a worker that was told to
 * abandon discards its work without uploading anything (#390), and a crash leaves
 * the checkpoint only on that machine's disk. When a copy of the run's last.pt was
 * kept elsewhere, this records it exactly as a pause would have, so the next
 * attempt resumes from it instead of starting over.
 *
 * The file must be an Ultralytics last.pt with its optimizer state: that is what
 * lets the run continue at the next epoch with the same learning rate schedule.
 *
 * Dry run by default; `--apply` writes.
 *
 * Usage:
 *   node scripts/attach-resume-checkpoint.js --job <id> --file <last.pt> [--note <text>]
 *   node scripts/attach-resume-checkpoint.js --job <id> --file <last.pt> --apply
 *
 * @fileoverview Record a kept checkpoint as a GPU job's resume point.
 * @author Isaac Travers
 * @module scripts/attach-resume-checkpoint
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const db = require('../model');
const gpuRepository = require('../repository/gpu.repository');
const { ARTIFACT_DIRECTORY, ARTIFACT_PATH_PREFIX } = require('../config/gpu-orchestration');

/* Named flags only: a checkpoint path is easy to put in the wrong position. */
function argument(name) {
    const at = process.argv.indexOf(`--${name}`);
    return at > 0 ? process.argv[at + 1] : undefined;
}

/* Hashed by streaming, because a checkpoint is hundreds of megabytes. */
function sha256Of(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
    });
}

async function main() {
    const jobId = Number(argument('job'));
    const file = argument('file');
    const note = argument('note') || 'checkpoint attached by scripts/attach-resume-checkpoint.js';
    const apply = process.argv.includes('--apply');

    if (!Number.isInteger(jobId) || jobId <= 0 || !file) {
        throw new Error('usage: --job <id> --file <last.pt> [--note <text>] [--apply]');
    }
    if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`);

    const [job] = await db.sequelize.query('SELECT id, kind, state FROM gpu_jobs WHERE id = :jobId', {
        replacements: { jobId }, type: db.Sequelize.QueryTypes.SELECT,
    });
    if (!job) throw new Error(`job ${jobId} does not exist`);

    // A leased job is running somewhere; its own checkpoint would race this one.
    if (job.state === 'leased') throw new Error(`job ${jobId} is leased; pause its machine first`);

    // The newest attempt is what the resume artifact is recorded against, as a pause records it.
    const [attempt] = await db.sequelize.query(
        'SELECT id, worker_id, lease_epoch FROM gpu_job_attempts WHERE job_id = :jobId ORDER BY id DESC LIMIT 1',
        { replacements: { jobId }, type: db.Sequelize.QueryTypes.SELECT }
    );
    if (!attempt) throw new Error(`job ${jobId} has never been leased, so it has nothing to resume`);

    const sha256 = await sha256Of(file);
    const bytes = fs.statSync(file).size;
    const target = path.join(ARTIFACT_DIRECTORY, sha256);

    console.log(`job ${jobId} (${job.kind}, ${job.state}); checkpoint ${sha256}, ${bytes} bytes`);
    console.log(`would copy to ${target} and record it as the newest resume artifact`);
    if (!apply) {
        console.log('dry run: nothing written. Add --apply.');
        return;
    }

    // Stored under its own hash, which is how the checkpoint route finds it.
    fs.mkdirSync(ARTIFACT_DIRECTORY, { recursive: true });
    if (!fs.existsSync(target)) fs.copyFileSync(file, target);

    await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
            `INSERT INTO gpu_artifacts_staging (sha256, bytes, content_type, received_at, attempt_id)
             VALUES (:sha256, :bytes, 'application/octet-stream', now(), :attemptId)
             ON CONFLICT (sha256) DO NOTHING`,
            { replacements: { sha256, bytes, attemptId: attempt.id }, transaction }
        );
        await db.artifacts.create({
            training_run_id: null,
            job_id: jobId,
            artifact_type: 'resume',
            path: `${ARTIFACT_PATH_PREFIX}/${sha256}`,
            size_mb: bytes / (1024 * 1024),
            hash: sha256,
            metadata: {
                sha256, role: 'resume', attempt_id: attempt.id, worker_id: attempt.worker_id,
                lease_epoch: attempt.lease_epoch, content_type: 'application/octet-stream', note,
            },
            created_at: new Date(),
            updated_at: new Date(),
        }, { transaction });
    });

    // Read back through the same lookup the next lease uses.
    const handedOut = await gpuRepository.resumeCheckpointFor(jobId);
    console.log(`resume checkpoint MARP will hand out: ${handedOut}`);
    if (handedOut !== sha256) throw new Error('the job would not resume from this checkpoint');
}

main()
    .then(() => db.sequelize.close())
    .catch(async (error) => {
        console.error(error.message);
        await db.sequelize.close();
        process.exit(1);
    });
