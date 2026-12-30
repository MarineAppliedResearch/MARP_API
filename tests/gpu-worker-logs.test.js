'use strict';

/**
 * A worker's own log, and approving a published worker version (#424).
 *
 * @fileoverview API tests for worker logs and published releases.
 * @author Isaac Travers
 * @module tests/gpu-worker-logs
 */

const request = require('supertest');

const app = require('../app');
const db = require('../model');
const { WORKER_LOG } = require('../config/gpu-orchestration');

const runId = Date.now();
const made = { workers: [], tokens: [], releases: [] };
let appBefore;

/** Joins a machine and returns its id and a way to post as it. */
async function join(suffix) {
    const answer = await request(app).post('/api/v2/gpu/workers/activate').send({
        local_id: `logs-${runId}-${suffix}`, name: `logs-worker-${runId}-${suffix}`,
        platform: 'windows', architecture: 'x86_64', compute_runtime: 'cuda11.8', worker_version: '0.1.40',
    });
    expect(answer.status).toBe(201);
    const id = Number(answer.body.worker_id);
    const row = await db.gpu_workers.findByPk(id);
    made.workers.push(id);
    made.tokens.push(row.service_token_id);
    return { id, post: (path, body) => request(app).post(path).set('Authorization', `Bearer ${answer.body.credential}`).send(body) };
}

/** One line of a log. */
const line = (seq, message, more = {}) => ({ run: 'a1', seq, at: new Date(1798000000000 + seq * 1000).toISOString(), level: 'info', message, ...more });

beforeAll(async () => {
    const row = await db.service_clients.findOne({ where: { name: 'MARP Inference Workers' } });
    appBefore = row && row.get({ plain: true });
});

afterAll(async () => {
    if (made.releases.length) await db.worker_releases.destroy({ where: { version: made.releases } });
    // Their lines go with them.
    await db.gpu_workers.destroy({ where: { id: made.workers } });
    await db.service_token_permissions.destroy({ where: { service_token_id: made.tokens } });
    await db.service_tokens.destroy({ where: { service_token_id: made.tokens } });
    if (!appBefore) {
        await db.service_clients.destroy({ where: { name: 'MARP Inference Workers' } });
    } else {
        await db.service_clients.update(
            { last_used_at: appBefore.last_used_at, updatedAt: appBefore.updatedAt },
            { where: { service_client_id: appBefore.service_client_id }, silent: true });
    }
});

describe('a worker\'s log', () => {
    it('keeps each line once, newest first, with who said it', async () => {
        const worker = await join('once');
        const path = `/api/v2/gpu/workers/${worker.id}/logs`;
        const body = { worker_version: '0.1.40', lines: [line(0, 'worker 0.1.40 starting'), line(1, 'MARP could not be reached', { level: 'error' })] };

        expect((await worker.post(path, body)).body).toEqual({ stored: 2 });
        // The answer was lost and the worker sends them again, with one more.
        expect((await worker.post(path, { ...body, lines: [...body.lines, line(2, 'back again')] })).body).toEqual({ stored: 1 });

        const read = await global.api.get(`/api/v2/gpu/worker-logs?worker_id=${worker.id}`);
        expect(read.status).toBe(200);
        expect(read.body.lines.map((one) => one.message)).toEqual(['back again', 'MARP could not be reached', 'worker 0.1.40 starting']);
        expect(read.body.lines[0]).toMatchObject({ worker_id: worker.id, worker_name: `logs-worker-${runId}-once`, worker_version: '0.1.40', level: 'info' });
        expect(read.body.next_before).toBeNull();

        const problems = await global.api.get(`/api/v2/gpu/worker-logs?worker_id=${worker.id}&problems=true`);
        expect(problems.body.lines.map((one) => one.message)).toEqual(['MARP could not be reached']);
    });

    it('is read a page at a time', async () => {
        const worker = await join('pages');
        await worker.post(`/api/v2/gpu/workers/${worker.id}/logs`, { lines: Array.from({ length: 5 }, (_, n) => line(n, `line ${n}`)) });

        const first = await global.api.get(`/api/v2/gpu/worker-logs?worker_id=${worker.id}&limit=3`);
        const second = await global.api.get(`/api/v2/gpu/worker-logs?worker_id=${worker.id}&limit=3&before=${first.body.next_before}`);
        expect(first.body.lines.map((one) => one.message)).toEqual(['line 4', 'line 3', 'line 2']);
        expect(second.body.lines.map((one) => one.message)).toEqual(['line 1', 'line 0']);
        expect(second.body.next_before).toBeNull();
    });

    it('takes a line only from the worker that said it', async () => {
        const [one, other] = [await join('one'), await join('other')];
        const refused = await one.post(`/api/v2/gpu/workers/${other.id}/logs`, { lines: [line(0, 'not mine')] });
        expect(refused.status).toBe(403);
        expect((await request(app).post(`/api/v2/gpu/workers/${one.id}/logs`).send({ lines: [] })).status).toBe(401);
        expect((await request(app).get('/api/v2/gpu/worker-logs')).status).toBe(401);
    });

    it('refuses what is not a log line, and keeps what a database cannot hold out of one', async () => {
        const worker = await join('odd');
        const path = `/api/v2/gpu/workers/${worker.id}/logs`;
        for (const bad of [{ lines: 'all of them' }, { lines: [line(0, 'x', { level: 'shout' })] }, { lines: [line(-1, 'x')] },
            { lines: [line(0, 'x', { at: 'yesterday' })] }, { lines: Array.from({ length: WORKER_LOG.MAX_BATCH + 1 }, (_, n) => line(n, 'x')) }]) {
            expect((await worker.post(path, bad)).status).toBe(400);
        }
        await worker.post(path, { lines: [line(0, `a\u0000b${'c'.repeat(WORKER_LOG.MAX_MESSAGE)}`)] });
        const [kept] = await db.gpu_worker_logs.findAll({ where: { worker_id: worker.id } });
        expect(kept.message.startsWith('abccc')).toBe(true);
        expect(kept.message).toHaveLength(WORKER_LOG.MAX_MESSAGE);
    });

    it('keeps a limited number for each worker, and nothing past its age', async () => {
        const [busy, quiet] = [await join('busy'), await join('quiet')];
        await quiet.post(`/api/v2/gpu/workers/${quiet.id}/logs`, { lines: [line(0, 'the quiet one')] });
        await db.sequelize.query(
            `INSERT INTO gpu_worker_logs (worker_id, run, seq, at, received_at, level, message)
             SELECT :id, 'old', n, NOW(), NOW() - (CASE WHEN n = 0 THEN :days + 1 ELSE 0 END) * INTERVAL '1 day', 'info', 'line ' || n
               FROM generate_series(0, :lines) AS n`,
            { replacements: { id: busy.id, days: WORKER_LOG.KEEP_DAYS, lines: WORKER_LOG.KEEP_LINES + 20 } });
        await busy.post(`/api/v2/gpu/workers/${busy.id}/logs`, { lines: [line(0, 'the newest')] });

        const kept = await db.gpu_worker_logs.findAll({ where: { worker_id: busy.id }, order: [['id', 'DESC']] });
        expect(kept).toHaveLength(WORKER_LOG.KEEP_LINES);
        expect(kept[0].message).toBe('the newest');
        // One busy machine does not push out another's.
        expect(await db.gpu_worker_logs.count({ where: { worker_id: quiet.id } })).toBe(1);
    });
});

describe('approving a published worker version', () => {
    const version = `9.${runId}.0`;
    const manifest = {
        version, platform: 'windows', architecture: 'x86_64', compute_runtimes: ['cuda12.6', 'cuda11.8'],
        file: `marp-worker-${version}-windows-x86_64.zip`, size_bytes: 6500000, sha256: 'A'.repeat(64),
    };
    const real = global.fetch;
    let asked;

    /** Answers as GitHub would. */
    const github = (status, body) => {
        asked = [];
        global.fetch = async (url) => { asked.push(url); return { status, ok: status < 400, json: async () => body }; };
    };

    afterEach(() => { global.fetch = real; });

    it('offers it to a worker of each runtime it serves, and once only', async () => {
        made.releases.push(version);
        github(200, manifest);
        expect((await global.api.get('/api/v2/gpu/worker-releases/published')).body).toEqual({ version, approved: false });

        const approved = await global.api.post('/api/v2/gpu/worker-releases/published').send({});
        expect(approved.status).toBe(200);
        expect(approved.body.releases.map((one) => one.compute_runtime)).toEqual(['cuda12.6', 'cuda11.8']);
        const again = await global.api.post('/api/v2/gpu/worker-releases/published').send({ version });
        expect(again.body.releases.map((one) => one.id)).toEqual(approved.body.releases.map((one) => one.id));
        expect(asked.at(-1)).toContain(`/download/v${version}/release.json`);
        expect((await global.api.get('/api/v2/gpu/worker-releases/published')).body.approved).toBe(true);

        // What a worker is told when it checks in, which is the whole point.
        const worker = await join('update');
        const told = await worker.post(`/api/v2/gpu/workers/${worker.id}/check-in`, {
            installed_version: '0.1.40', platform: 'windows', architecture: 'x86_64', compute_runtime: 'cuda11.8' });
        expect(told.body.latest_release).toMatchObject({
            version, sha256: 'a'.repeat(64),
            download_url: `https://github.com/MarineAppliedResearch/marp-inference-worker/releases/download/v${version}/${manifest.file}`,
        });
    });

    it('refuses a release that is not there or does not describe itself', async () => {
        github(404, null);
        expect((await global.api.post('/api/v2/gpu/worker-releases/published').send({ version: '9.9.9' })).status).toBe(404);
        expect((await global.api.get('/api/v2/gpu/worker-releases/published')).body).toEqual({ version: null, approved: false });

        // A file that would lead out of our own release is the one that matters.
        for (const wrong of [{ file: '../../../../someone-else/x.zip' }, { sha256: 'short' }, { compute_runtimes: [] }, { version: '1.0.0' }]) {
            github(200, { ...manifest, ...wrong });
            expect((await global.api.post('/api/v2/gpu/worker-releases/published').send({ version })).status).toBe(502);
        }
        expect((await global.api.post('/api/v2/gpu/worker-releases/published').send({ version: '../x' })).status).toBe(400);
    });
});
