/**
 * Screenshots of the video kept with 60 second substrate records (#418, biologists'
 * walkthrough 2026-12-30): PUT and GET /api/v2/observations/:id/screenshot, and the list for
 * a project, dive, line or session. Seeds its own project, session and record.
 */
'use strict';

const sharp = require('sharp');
const db = require('../model');
const storedFiles = require('../service/stored-files');
const { endFromTimes } = require('../service/mosaic-video.service');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `screenshots-${Date.now()}`;
let project;
let session;
let observation;
let jpeg;

beforeAll(async () => {
    [project] = await q('INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id', { name: TAG });
    [session] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
                          VALUES (:p, 'T1', 'L1', 'T1_L1', 'Substrate60Second', NOW(), NOW()) RETURNING session_id`, { p: project.project_id });
    [observation] = await q(`INSERT INTO observations (project_id, session_id, comname, tc, "obsID", count, "createdAt", "updatedAt")
                              VALUES (:p, :s, '1-Bedrock', '10:00:00', 1, 1, NOW(), NOW()) RETURNING observation_id`, { p: project.project_id, s: session.session_id });
    jpeg = await sharp({ create: { width: 64, height: 36, channels: 3, background: { r: 30, g: 90, b: 140 } } }).jpeg().toBuffer();
});

afterAll(async () => {
    const files = await q('SELECT file_name FROM observation_screenshots WHERE observation_id = :id', { id: observation.observation_id });
    for (const f of files) await storedFiles.remove('screenshots', f.file_name).catch(() => {});
    await q('DELETE FROM observations WHERE session_id = :s', { s: session.session_id });
    await q('DELETE FROM sessions WHERE session_id = :s', { s: session.session_id });
    await q('DELETE FROM projects WHERE project_id = :p', { p: project.project_id });
});

const put = (id, bytes, type = 'image/jpeg') => global.api.put(`/api/v2/observations/${id}/screenshot?at=12.5`).set('Content-Type', type).send(bytes);

describe('a 60 second record\'s screenshot', () => {
    test('is kept with its record, at the video\'s own size, and sent back as it was', async () => {
        const res = await put(observation.observation_id, jpeg);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ observation_id: observation.observation_id, width: 64, height: 36, byte_size: jpeg.length, video_position_s: 12.5 });
        const got = await global.api.get(`/api/v2/observations/${observation.observation_id}/screenshot`).buffer(true).parse((r, cb) => { const parts = []; r.on('data', (c) => parts.push(c)); r.on('end', () => cb(null, Buffer.concat(parts))); });
        expect(got.status).toBe(200);
        expect(got.headers['content-type']).toMatch(/image\/jpeg/);
        expect(Buffer.compare(got.body, jpeg)).toBe(0);
    });

    test('a second one replaces the first, and the first file goes', async () => {
        const [before] = await q('SELECT file_name FROM observation_screenshots WHERE observation_id = :id', { id: observation.observation_id });
        await new Promise((r) => setTimeout(r, 5));
        expect((await put(observation.observation_id, jpeg)).status).toBe(200);
        const rows = await q('SELECT file_name FROM observation_screenshots WHERE observation_id = :id', { id: observation.observation_id });
        expect(rows).toHaveLength(1);
        expect(rows[0].file_name).not.toBe(before.file_name);
        expect(await storedFiles.has('screenshots', before.file_name)).toBe(false);
    });

    test('is listed by its session, its project, and its dive and line', async () => {
        for (const query of [`session=${session.session_id}`, `project=${project.project_id}`, `project=${project.project_id}&dive=T1&line=L1`]) {
            const res = await global.api.get(`/api/v2/screenshots?${query}`);
            expect(res.status).toBe(200);
            expect(res.body.map((x) => x.observation_id)).toEqual([observation.observation_id]);
            expect(res.body[0]).toMatchObject({ dive: 'T1', line: 'L1', session_type: 'Substrate60Second', comname: '1-Bedrock' });
        }
        expect((await global.api.get('/api/v2/screenshots')).status).toBe(400);
    });

    test('refuses what is not a JPEG, and a record that is not there', async () => {
        expect((await put(observation.observation_id, Buffer.from('not a picture'))).status).toBe(400);
        expect((await put(999999999, jpeg)).status).toBe(404);
        expect((await global.api.get('/api/v2/observations/999999999/screenshot')).status).toBe(404);
    });
});

describe('a record with a TC and an ETC is a stretch on the timeline', () => {
    test('ends its span after its start, past midnight too, and not without an ETC', () => {
        expect(endFromTimes(100, '10:00:00', '10:00:30')).toBe(130);
        expect(endFromTimes(100, '23:59:50', '00:00:10')).toBe(120);
        expect(endFromTimes(100, '10:00:00', null)).toBeNull();
        expect(endFromTimes(100, '10:00:00', '10:00:00')).toBeNull();
    });
});
