'use strict';

/**
 * Worker versions hosted by MARP, and its copies of what an install downloads (MARP#40).
 *
 * The sites the copies come from are stood in for. The files go wherever `stored-files` puts
 * them, which has tests of its own; here that is a temporary folder.
 *
 * @fileoverview API tests for the worker MARP hosts.
 * @author Isaac Travers
 * @module tests/worker-files
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const app = require('../app');
const db = require('../model');
const storedFiles = require('../service/stored-files');
const workerFiles = require('../service/worker-files.service');

const runId = Date.now();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const file = (name, text) => ({ name, bytes: Buffer.from(text), size_bytes: Buffer.byteLength(text), sha256: sha256(text) });
const about = ({ name, size_bytes, sha256: hash }) => ({ name, size_bytes, sha256: hash });

const pack = file('marp-worker.zip', `package ${runId}`);
const setup = file('marp-setup.exe', `installer ${runId}`);
const torch = file('torch-2.7.1+cu118-cp312-cp312-win_amd64.whl', `torch ${runId}`);
const chrome = file('chrome-win.zip', `chrome ${runId}`);

const version = `9.${runId}.1`;
const release = (more = {}) => ({
    version, platform: 'windows', architecture: 'x86_64', compute_runtimes: ['cuda11.8', 'cpu'], worker_commit: 'abc',
    package: about(pack), installer: about(setup),
    downloads: [torch, chrome].map((one) => ({ ...about(one), url: `https://files.example.org/${encodeURIComponent(one.name)}` })),
    ...more,
});
const send = (one, hash = one.sha256) => global.api.put(`/api/v2/gpu/worker-versions/files/${hash}`).set('content-type', 'application/octet-stream').send(one.bytes);
const add = (body) => global.api.post('/api/v2/gpu/worker-versions').send(body);
const newest = async () => (await global.api.get('/api/v2/gpu/worker-releases/published')).body;

const realDir = storedFiles.KINDS['worker-files'].dir;
const realFetch = global.fetch;
let dir, asked, site, others, tokensBefore;

/** What the sites answer, by file name: bytes, or a status. */
function sites(files) {
    asked = [];
    site = files;
    global.fetch = async (url) => {
        const name = decodeURIComponent(new URL(url).pathname.slice(1));
        asked.push(name);
        const found = site[name];
        return Buffer.isBuffer(found) ? new Response(found) : new Response(null, { status: found || 404 });
    };
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-worker-files-'));
    storedFiles.KINDS['worker-files'].dir = () => dir;
    // Versions a developer has added are put aside, so "the newest" is this test's.
    others = (await db.worker_versions.findAll()).map((row) => row.get({ plain: true }));
    await db.worker_versions.destroy({ where: {} });
    tokensBefore = await db.service_clients.findOne({ where: { name: 'MARP Inference Workers' }, raw: true });
});

afterAll(async () => {
    global.fetch = realFetch;
    storedFiles.KINDS['worker-files'].dir = realDir;
    fs.rmSync(dir, { recursive: true, force: true });
    await db.worker_releases.destroy({ where: { version } });
    await db.worker_versions.destroy({ where: {} });
    if (others.length) await db.worker_versions.bulkCreate(others);
    const worker = await db.gpu_workers.findOne({ where: { local_id: `files-${runId}` } });
    if (worker) {
        await worker.destroy();
        await db.service_token_permissions.destroy({ where: { service_token_id: worker.service_token_id } });
        await db.service_tokens.destroy({ where: { service_token_id: worker.service_token_id } });
    }
    if (!tokensBefore) await db.service_clients.destroy({ where: { name: 'MARP Inference Workers' } });
    else {
        await db.service_clients.update({ last_used_at: tokensBefore.last_used_at, updatedAt: tokensBefore.updatedAt },
            { where: { service_client_id: tokensBefore.service_client_id }, silent: true });
    }
});

describe('a worker MARP hosts', () => {
    it('is taken in only when every file is what it says', async () => {
        sites({});
        expect(await newest()).toMatchObject({ version: null, approved: false, copies: { files: 0 } });
        expect((await add(release())).status).toBe(400);                 // its own files are not here

        expect((await send(pack, sha256('something else'))).status).toBe(400);
        expect(fs.readdirSync(dir)).toEqual([]);
        expect((await send(pack)).body).toEqual({ sha256: pack.sha256, stored: true });
        expect((await send(pack)).body.stored).toBe(false);
        expect((await send(setup)).status).toBe(200);

        for (const wrong of [{ version: '../x' }, { compute_runtimes: [] }, { package: null, installer: null }, { package: { ...about(pack), name: '../x.zip' } },
            { package: { ...about(pack), size_bytes: 5 } }, { downloads: [{ ...about(torch), url: 'http://files.example.org/x' }] }, { downloads: [{ ...about(torch), url: 'file:///etc/passwd' }] }]) {
            expect((await add(release(wrong))).status).toBe(400);
        }
        expect(await db.worker_versions.count()).toBe(0);
    });

    it('gets its own copy of what an install downloads, and keeps only what is right', async () => {
        // One site gives something else under the right name, which is never kept.
        sites({ [torch.name]: torch.bytes, [chrome.name]: Buffer.from('not chrome') });
        jest.spyOn(global, 'setTimeout').mockImplementation((done) => { setImmediate(done); return { unref() {} }; });
        try {
            expect((await add(release())).status).toBe(201);
            await workerFiles.collect();
        } finally { jest.restoreAllMocks(); }
        const first = await newest();
        expect(first).toMatchObject({ version, approved: false, copies: { files: 2, have: 1, have_bytes: torch.size_bytes, collecting: false } });
        expect(first.copies.failed.map((one) => one.name)).toEqual([chrome.name]);

        // Asked again, it fetches only what is missing.
        sites({ [chrome.name]: chrome.bytes });
        await workerFiles.collect();
        expect(asked).toEqual([chrome.name]);
        expect((await newest()).copies).toMatchObject({ files: 2, have: 2, failed: [] });
    });

    it('says what is on its way, and can be stopped and started again', async () => {
        // One file comes at once. The other gives half of itself and then nothing, until it is stopped.
        const quick = file('quick.whl', `quick ${runId}`);
        const slow = file('slow.whl', `slow ${runId}`);
        const half = Math.floor(slow.size_bytes / 2);
        sites({ [quick.name]: quick.bytes });
        const usual = global.fetch;
        global.fetch = async (url, options) => {
            if (!String(url).endsWith(slow.name)) return usual(url);
            return new Response(new ReadableStream({ start(to) {
                to.enqueue(slow.bytes.subarray(0, half));
                options.signal.addEventListener('abort', () => to.error(options.signal.reason));
            } }));
        };
        const before = (await db.worker_versions.findOne({ where: { version } })).manifest;
        await db.worker_versions.update({ manifest: { ...before, downloads: [quick, slow].map((one) => ({ ...about(one), url: `https://files.example.org/${one.name}` })) } }, { where: { version } });
        const copies = '/api/v2/gpu/worker-versions/copies';
        const parts = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('marp-worker-file-'));
        const partsBefore = parts();
        try {
            expect((await global.api.post(copies)).status).toBe(202);
            let now;
            for (let i = 0; i < 100 && !(now?.have === 1 && now.arriving[0]?.received); i += 1) {
                await new Promise((done) => { setTimeout(done, 20); });
                now = (await global.api.get(copies)).body;
            }
            expect(now).toMatchObject({ files: 2, have: 1, collecting: true, cancelled: false, failed: [],
                arriving: [{ name: slow.name, size_bytes: slow.size_bytes, received: half }] });

            // Stopped: what was whole is kept, the rest is gone, and nothing is called a failure.
            const stopped = await global.api.delete(copies);
            expect(stopped.body).toMatchObject({ have: 1, collecting: false, cancelled: true, arriving: [], failed: [] });
            expect(parts()).toEqual(partsBefore);
            expect((await global.api.delete(copies)).status).toBe(200);           // with nothing going

            sites({ [slow.name]: slow.bytes });
            await global.api.post(copies);
            await workerFiles.collect();
            expect(asked).toEqual([slow.name]);
            expect((await global.api.get(copies)).body).toMatchObject({ have: 2, collecting: false, cancelled: false });
            expect((await request(app).delete(copies)).status).toBe(401);
        } finally {
            await workerFiles.stopCollecting();
            await db.worker_versions.update({ manifest: before }, { where: { version } });
        }
    });

    it('gives those files to anybody, whole or in part, and an installer only to somebody signed in', async () => {
        const at = `/worker-files/${torch.sha256}/${encodeURIComponent(torch.name)}`;
        const whole = await request(app).get(at).buffer(true).parse((res, done) => { const all = []; res.on('data', (c) => all.push(c)); res.on('end', () => done(null, Buffer.concat(all))); });
        expect([whole.status, whole.body.equals(torch.bytes)]).toEqual([200, true]);
        const part = await request(app).get(at).set('range', 'bytes=0-3');
        expect([part.status, part.headers['content-range']]).toEqual([206, `bytes 0-3/${torch.size_bytes}`]);

        for (const wrong of [setup.sha256, sha256('never sent'), 'not-a-hash']) {
            expect((await request(app).get(`/worker-files/${wrong}/x`)).status).toBe(404);
        }
        expect((await request(app).get('/api/v2/gpu/worker-installers/windows')).status).toBe(401);
        expect((await global.api.get('/api/v2/gpu/worker-installers')).body).toEqual([{ platform: 'windows', version, ...about(setup) }]);
        const installer = await global.api.get('/api/v2/gpu/worker-installers/windows');
        expect(installer.status).toBe(200);
        expect(installer.headers['content-disposition']).toContain(setup.name);
        expect((await global.api.get('/api/v2/gpu/worker-installers/linux')).status).toBe(404);
    });

    it('is offered to a worker at the address the worker already uses', async () => {
        expect((await global.api.post('/api/v2/gpu/worker-releases/published').send({ version: '9.9.9' })).status).toBe(404);
        expect((await global.api.post('/api/v2/gpu/worker-releases/published').send({ version: '../x' })).status).toBe(400);
        const approved = await global.api.post('/api/v2/gpu/worker-releases/published').send({});
        expect(approved.body.releases.map((one) => one.compute_runtime)).toEqual(['cuda11.8', 'cpu']);
        const again = await global.api.post('/api/v2/gpu/worker-releases/published').send({ version });
        expect(again.body.releases.map((one) => one.id)).toEqual(approved.body.releases.map((one) => one.id));
        expect((await newest()).approved).toBe(true);

        const joined = await request(app).post('/api/v2/gpu/workers/activate').send({
            local_id: `files-${runId}`, name: `files-${runId}`, platform: 'windows', architecture: 'x86_64', compute_runtime: 'cuda11.8', worker_version: '0.1.40' });
        const told = await request(app).post(`/api/v2/gpu/workers/${joined.body.worker_id}/check-in`).set('Host', 'marp.example:3001')
            .set('Authorization', `Bearer ${joined.body.credential}`)
            .send({ installed_version: '0.1.40', platform: 'windows', architecture: 'x86_64', compute_runtime: 'cuda11.8' });
        expect(told.body.latest_release).toMatchObject({
            version, sha256: pack.sha256, download_url: `http://marp.example:3001/worker-files/${pack.sha256}/${pack.name}` });
    });

    it('is asked for again only from workers that can take it', async () => {
        const place = { state: 'offline', slot_count: 1, platform: 'windows', architecture: 'x86_64', compute_runtime: 'cuda11.8' };
        const make = (name, more) => db.gpu_workers.create({ ...place, local_id: `again-${name}-${runId}`, name: `again-${name}-${runId}`, ...more });
        const workers = {
            old: await make('old', { worker_version: '0.1.39' }),
            failed: await make('failed', { worker_version: '0.1.40', update_state: 'failed', update_message: 'disk full' }),
            has: await make('has', { worker_version: version }),
            linux: await make('linux', { worker_version: '0.1.40', platform: 'linux' }),
            retired: await make('retired', { worker_version: '0.1.40', state: 'retired' }),
        };
        try {
            const again = await global.api.post('/api/v2/gpu/worker-releases/published').send({ version });
            const release = again.body.releases.find((one) => one.compute_runtime === 'cuda11.8');
            for (const worker of Object.values(workers)) await worker.reload();
            expect(Object.keys(workers).filter((name) => workers[name].desired_release_id === release.id)).toEqual(['failed']);
            expect(workers.failed).toMatchObject({ update_state: 'update_requested', update_message: null });

            const pool = (await global.api.get('/api/v2/gpu/workers')).body;
            const listed = Object.fromEntries((pool.workers || pool).map((one) => [one.worker_id, one]));
            expect(listed[workers.old.id]).toMatchObject({ updates_itself: false });
            expect(listed[workers.failed.id]).toMatchObject({ updates_itself: true, update_state: 'update_requested' });
        } finally {
            await db.gpu_workers.destroy({ where: { local_id: Object.values(workers).map((one) => one.local_id) } });
        }
    });

    it('cannot be changed once workers are offered it', async () => {
        const other = file('marp-worker.zip', `another package ${runId}`);
        await send(other);
        expect((await add(release({ package: about(other) }))).status).toBe(409);
        expect((await add(release())).status).toBe(201);                 // the same one again is fine
        await workerFiles.collect();
    });
});
