/**
 * Models, datasets and GPU files on the file server (MARP#40): a worker's upload, a resumed
 * download, a look inside a dataset, and a model's weights. The file server is stood in for.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const db = require('../model');
const storedFiles = require('../service/stored-files');
const { ARTIFACT_DIRECTORY, DATASET_DIRECTORY } = require('../config/gpu-orchestration');
const { fakeFileServer, sha256 } = require('./support/fake-file-server');

const run = crypto.randomBytes(4).toString('hex');
let held, dir, archive, bytes, datasetId;
const cache = process.env.FILE_CACHE_DIR;

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-large-'));
    process.env.FILE_CACHE_DIR = path.join(dir, 'cache');
    held = await fakeFileServer();
    held.use();
    // A small detection dataset, packaged as the builder does.
    for (const split of ['train', 'eval']) {
        for (const what of ['images', 'labels']) fs.mkdirSync(path.join(dir, 'set', split, what), { recursive: true });
        for (const n of [1, 2]) {
            fs.writeFileSync(path.join(dir, 'set', split, 'images', `${split}${n}.jpg`), `picture ${split} ${n} ${run}`);
            fs.writeFileSync(path.join(dir, 'set', split, 'labels', `${split}${n}.txt`), '0 0.5 0.5 0.1 0.1\n');
        }
    }
    execFileSync('tar', ['-cf', 'set.tar', '-C', 'set', 'train', 'eval'], { cwd: dir });
    bytes = fs.readFileSync(path.join(dir, 'set.tar'));
    archive = `${sha256(bytes)}.tar`;
    held.store('datasets', archive, bytes, 'application/x-tar');
    [[{ id: datasetId }]] = await db.sequelize.query(
        `INSERT INTO datasets (name, archive_path, archive_sha256, archive_bytes, created_at, updated_at)
         VALUES (:name, :path, :sha, :bytes, now(), now()) RETURNING id`,
        { replacements: { name: `jest-files-${run}`, path: `datasets/${archive}`, sha: sha256(bytes), bytes: bytes.length }, logging: false });
});
afterAll(async () => {
    await db.sequelize.query('DELETE FROM datasets WHERE id = :id', { replacements: { id: datasetId }, logging: false });
    await held.close();
    if (cache === undefined) delete process.env.FILE_CACHE_DIR; else process.env.FILE_CACHE_DIR = cache;
    fs.rmSync(dir, { recursive: true, force: true });
});

const binary = (res, done) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => done(null, Buffer.concat(chunks))); };

describe('large files on the file server', () => {
    test('a worker fetches a dataset, and carries on after a broken connection', async () => {
        const whole = await global.api.get(`/api/v2/gpu/datasets/${datasetId}/archive`).buffer().parse(binary);
        expect([whole.status, whole.body.equals(bytes), whole.headers['content-length']]).toEqual([200, true, String(bytes.length)]);
        expect(whole.headers.etag).toBe(`"dataset-archive-${sha256(bytes)}"`);
        const rest = await global.api.get(`/api/v2/gpu/datasets/${datasetId}/archive`).set('range', 'bytes=1000-').buffer().parse(binary);
        expect([rest.status, rest.body.equals(bytes.subarray(1000)), rest.headers['content-range']]).toEqual([206, true, `bytes 1000-${bytes.length - 1}/${bytes.length}`]);
    });

    test('looking inside a dataset fetches it once, into the cache', async () => {
        const fetched = () => held.asked.filter((a) => a === `GET /v1/files/datasets/${archive}`).length;
        const before = fetched();
        const preview = await global.api.get(`/api/v2/dataset/${datasetId}/preview`);
        expect(preview.status).toBe(200);
        expect(preview.body.total).toBe(4);
        expect(preview.body.frames[0].boxes).toHaveLength(1);
        await global.api.get(`/api/v2/dataset/${datasetId}/preview`);
        expect(fetched()).toBe(before + 1);
        expect(fs.readdirSync(path.join(process.env.FILE_CACHE_DIR, 'datasets'))).toEqual([archive]);
        expect(fs.existsSync(path.join(DATASET_DIRECTORY, archive))).toBe(false);
    });

    test('the cache lets go of the longest unused when it is full', async () => {
        const most = process.env.FILE_CACHE_MAX_GB;
        process.env.FILE_CACHE_MAX_GB = String(3000 / 1024 ** 3);
        try {
            for (const name of ['one', 'two', 'three']) held.store('gpu-files', name, Buffer.alloc(1200, name));
            const old = new Date(Date.now() - 3600e3);
            fs.utimesSync(await storedFiles.cached('datasets', archive), old, old);
            for (const [i, name] of ['one', 'two'].entries()) fs.utimesSync(await storedFiles.cached('gpu-files', name), new Date(old.getTime() + 1000 * (i + 1)), new Date(old.getTime() + 1000 * (i + 1)));
            const three = await storedFiles.cached('gpu-files', 'three');
            expect(fs.readFileSync(three).equals(Buffer.alloc(1200, 'three'))).toBe(true);
            expect(fs.readdirSync(path.dirname(three)).sort()).toEqual(['three', 'two']);
        } finally { if (most === undefined) delete process.env.FILE_CACHE_MAX_GB; else process.env.FILE_CACHE_MAX_GB = most; }
    });

    test('what a worker hands over is kept there, checked, and not left on this disk', async () => {
        const result = Buffer.from(`{"made": "${run}"}`);
        const name = sha256(result);
        const send = (at, body) => global.api.post(`/api/v2/gpu/artifacts/upload/${at}`).set('content-type', 'application/octet-stream').send(body);
        const sent = await send(name, result);
        expect(sent.status).toBeLessThan(300);
        try {
            expect(held.file('gpu-files', name).bytes.equals(result)).toBe(true);
            expect(fs.existsSync(ARTIFACT_DIRECTORY) ? fs.readdirSync(ARTIFACT_DIRECTORY).filter((f) => f.startsWith(name)) : []).toEqual([]);
            expect((await send('0'.repeat(64), result)).status).toBe(400);
            expect(held.names('gpu-files')).not.toContain('0'.repeat(64));
            held.down = true;
            const more = Buffer.from('more');
            const refused = await send(sha256(more), more);
            expect([refused.status, refused.body.error.code]).toEqual([503, 'UPSTREAM_ERROR']);
        } finally {
            held.down = false;
            await require('../service/file-server.service').status();        // it is asked again at once
            await db.sequelize.query('DELETE FROM gpu_artifacts_staging WHERE sha256 = :name', { replacements: { name }, logging: false });
        }
    });

    test('a model is served from there, and only when it is the one registered', async () => {
        const weights = crypto.randomBytes(3000);
        const add = async (sha) => (await db.ml_models.create({ name: `jest-files-${run}-${sha.slice(0, 6)}`, storage_path: `models/jest-${run}/w.pt`, artifact_sha256: sha, file_format: 'pt', model_type: 'detection', status: 'active' })).id;
        held.store('models', `models/jest-${run}/w.pt`, weights);
        const [good, bad] = [await add(sha256(weights)), await add('f'.repeat(64))];
        try {
            const got = await global.api.get(`/api/v2/model/${good}/artifact`).buffer().parse(binary);
            expect([got.status, got.body.equals(weights)]).toEqual([200, true]);
            expect(got.headers['content-disposition']).toBe('attachment; filename="w.pt"');
            expect((await global.api.get(`/api/v2/model/${bad}/artifact`)).status).toBe(409);
        } finally { await db.ml_models.destroy({ where: { id: [good, bad] } }); }
    });
});
