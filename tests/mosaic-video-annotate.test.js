/**
 * Endpoint tests for annotating from the Mosaic's video page (#181): add an observation,
 * change its count, merge two, and cut its Mosaic picture from a chosen box.
 *
 * At the HTTP tier, through the real routes and permissions, against a project, two sessions
 * and observations this file seeds in a video of its own, all removed afterwards -- with every
 * observation the routes create, found by that video. Jellyfin is stubbed for the video's
 * measured rate, which every row's frame numbers count at (#418); the picture's decode and crop, which need a real video, are stubbed at
 * `cutChosenPicture` and checked for what they were asked to cut.
 *
 * @fileoverview Endpoint tests for the /api/v2/mosaic/video/observation routes.
 * @module tests/mosaic-video-annotate
 */

const request = require('supertest');

const app = require('../app');
const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const extraction = require('../service/thumbnail-extraction.service');

const { QueryTypes } = db.Sequelize;
const ROUTE = '/api/v2/mosaic/video/observation';
const runId = Date.now();
const VIDEO = `jest-mosaic-video-annotate-${runId}.mp4`;
const NOMINAL = 29.97;

/* A moment's frame at the video's rate, as a legacy row on a 29.97 video holds it (#418). */
const f = (seconds) => Math.round(seconds * NOMINAL);

const seeded = { projectId: null, sessionIds: [], speciesIds: [], jobId: null };

function q(sql, replacements = {}) {
    return db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
}

/** One observation in the seeded video, with keyframes as `[framenum, type]`. */
async function addObservation({ sessionIndex = 0, jobId = null, keyframes, speciesIndex = 0 }) {
    const [inserted] = await q(
        `INSERT INTO observations
             (project_id, session_id, "obsID", species_id, comname, taxserial, count, tc, video_source,
              "mediaPosition", gpu_job_id, "createdAt", "updatedAt")
         SELECT :projectId, :sessionId, 900 + (SELECT count(*) FROM observations WHERE video_source = :video),
                s.id, s.comname, s.taxserial, 1, '00:00:10', :video, '00:00:10.0000000', :jobId, NOW(), NOW()
           FROM species s WHERE s.id = :speciesId
         RETURNING observation_id`,
        {
            projectId: seeded.projectId, sessionId: seeded.sessionIds[sessionIndex], video: VIDEO, jobId,
            speciesId: seeded.speciesIds[speciesIndex],
        }
    );
    for (const [framenum, type, x = 0.5] of keyframes) {
        await q(
            `INSERT INTO keyframes (observation_id, subset, comname, type, framenum, x, y, width, height, "createdAt", "updatedAt")
             SELECT :id, '1', comname, :type, :framenum, :x, 0.5, 0.1, 0.1, NOW(), NOW()
               FROM observations WHERE observation_id = :id`,
            { id: inserted.observation_id, type, framenum, x }
        );
    }
    return inserted.observation_id;
}

const track = (id) => q('SELECT keyframe_id, subset, type, framenum, x, comname FROM keyframes WHERE observation_id = :id ORDER BY framenum', { id });
const row = async (id) => (await q('SELECT * FROM observations WHERE observation_id = :id', { id }))[0];

beforeAll(async () => {
    const [project] = await q(
        'INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id',
        { name: `Jest Mosaic Video Annotate ${runId}` }
    );
    seeded.projectId = project.project_id;
    for (const line of ['A', 'B']) {
        const [session] = await q(
            `INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
             VALUES (:projectId, :dive, :line, :line, 'Fish', NOW(), NOW()) RETURNING session_id`,
            { projectId: seeded.projectId, dive: `JEST-ANNOTATE-${runId}`, line: `${line}-${runId}` }
        );
        seeded.sessionIds.push(session.session_id);
    }
    const species = await q(
        `INSERT INTO species (taxserial, comname, species, created_at, updated_at)
         SELECT 992000000 + g, :comname || g, :scientific || g, NOW(), NOW()
           FROM generate_series(1, 2) AS g
         RETURNING id`,
        { comname: `Jest Annotate Fish ${runId}-`, scientific: `Jestus annotatus ${runId}-` }
    );
    seeded.speciesIds = species.map((s) => s.id);
    const [job] = await q("INSERT INTO gpu_jobs (kind, spec, state) VALUES ('inference', '{}'::jsonb, 'cancelled') RETURNING id");
    seeded.jobId = job.id;
});

beforeEach(() => {
    jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: `jest-item-${runId}` }, score: 100 });
    jest.spyOn(jellyfinRepository, 'getVideoFrameRate').mockResolvedValue({ averageFrameRate: NOMINAL, realFrameRate: NOMINAL });
});

afterEach(() => {
    jest.restoreAllMocks();
});

afterAll(async () => {
    // Every observation in the seeded video, including the ones the routes created.
    await db.sequelize.query('DELETE FROM observations WHERE video_source = :video', { replacements: { video: VIDEO } });
    if (seeded.jobId) await db.sequelize.query('DELETE FROM gpu_jobs WHERE id = :id', { replacements: { id: seeded.jobId } });
    await db.sequelize.query('DELETE FROM sessions WHERE session_id IN (:ids)', { replacements: { ids: seeded.sessionIds } });
    await db.sequelize.query('DELETE FROM species WHERE id IN (:ids)', { replacements: { ids: seeded.speciesIds } });
    if (seeded.projectId) await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', { replacements: { id: seeded.projectId } });
});

describe('annotating from the video page (#181)', () => {
    it('adds an observation from a drawn box, every column filled, with one start keyframe (R1)', async () => {
        const opened = await addObservation({ sessionIndex: 0, keyframes: [[f(10), 'start'], [f(12), 'end']] });
        // The second session has observations in this video too, so a new one may join it (A8).
        await addObservation({ sessionIndex: 1, keyframes: [[f(16), 'start']] });
        const before = await q('SELECT max("obsID") AS m FROM observations WHERE session_id = :s', { s: seeded.sessionIds[1] });
        const response = await global.api.post(ROUTE).send({
            observation_id: opened, session_id: seeded.sessionIds[1], species_id: seeded.speciesIds[1],
            t: 12.48, x: 0.3, y: 0.4, width: 0.1, height: 0.2,
        });
        expect(response.status).toBe(200);
        const id = response.body.observation.observation_id;
        const created = await row(id);
        const [species] = await q('SELECT comname, taxserial FROM species WHERE id = :id', { id: seeded.speciesIds[1] });
        expect(created).toMatchObject({
            session_id: seeded.sessionIds[1], project_id: seeded.projectId, species_id: seeded.speciesIds[1],
            comname: species.comname, taxserial: species.taxserial, count: 1, video_source: VIDEO,
            gpu_job_id: null, mediaPosition: '00:00:12.4800000', actualPosition: '00:00:12.4800000', tc: '00:00:12',
            // No clock set for this video, so no moment and position times (#76).
            observed_at: null,
        });
        expect(created.obsID).toBe((before[0].m || 0) + 1);
        expect(created.user_id).not.toBeNull();
        // 12.48 s at the video's 29.97 is frame 374: a start, and no end until one is set (A4).
        expect((await track(id)).map((k) => [k.framenum, k.type, k.comname])).toEqual([[374, 'start', species.comname]]);
        expect(response.body.keyframes[0]).toMatchObject({ type: 'start', x: 0.3 });
        expect(response.body.keyframes[0].t).toBeCloseTo(12.48, 2);
    });

    it('a new observation on a 29.97 fps video counts its frames at 29.97 and keeps the exact moment (#418)', async () => {
        const opened = await addObservation({ sessionIndex: 0, keyframes: [[f(10), 'start']] });
        // 7.95 s is off the 25-fps grid: at an assumed 25 it was frame 199, stored as 7.96 s.
        const response = await global.api.post(ROUTE).send({
            observation_id: opened, session_id: seeded.sessionIds[0], species_id: seeded.speciesIds[0],
            t: 7.95, x: 0.3, y: 0.4, width: 0.1, height: 0.2,
        });
        expect(response.status).toBe(200);
        const id = response.body.observation.observation_id;
        // Frame 238 is 7.95 x 29.97, rounded.
        expect((await track(id)).map((k) => [k.framenum, k.type])).toEqual([[Math.round(7.95 * NOMINAL), 'start']]);
        expect(Math.round(7.95 * NOMINAL)).toBe(238);
        // The position is the moment itself; the sub-second frame is 950 ms at 29.97, which is
        // 28 -- a number 25 cannot reach.
        expect(await row(id)).toMatchObject({ mediaPosition: '00:00:07.9500000', actualPosition: '00:00:07.9500000', tc: '00:00:07', frame: '28' });
        expect(response.body.observation.start_s).toBe(7.95);
        expect(response.body.keyframes[0].t).toBeCloseTo(238 / NOMINAL, 4);
    });

    it('links a drawn box to an observation already in the database that has none, by its id (#393)', async () => {
        const opened = await addObservation({ sessionIndex: 0, keyframes: [[f(10), 'start']] });
        // An octopus the annotators recorded without a box, and without a video name.
        const bare = await addObservation({ sessionIndex: 1, keyframes: [], speciesIndex: 1 });
        await q("UPDATE observations SET video_source = NULL, \"mediaPosition\" = NULL, count = 3 WHERE observation_id = :id", { id: bare });
        const before = await row(bare);
        const count = async () => (await q('SELECT count(*)::int AS n FROM observations WHERE video_source = :v', { v: VIDEO }))[0].n;
        const inVideo = await count();
        const response = await global.api.post(ROUTE).send({ video_source: VIDEO, link_observation_id: bare, t: 20, x: 0.2, y: 0.3, width: 0.1, height: 0.1 });
        expect(response.status).toBe(200);
        expect(response.body.observation).toMatchObject({ observation_id: bare, linked: true });
        const after = await row(bare);
        // Its own species, count and time stay; it gains the video and where in it.
        expect(after).toMatchObject({ species_id: before.species_id, comname: before.comname, count: 3, tc: before.tc,
            video_source: VIDEO, mediaPosition: '00:00:20.0000000' });
        // 20 s at the video's 29.97 is frame 599.
        expect((await track(bare)).map((k) => [k.framenum, k.type, k.comname])).toEqual([[f(20), 'start', before.comname]]);
        // No second observation was made: the only one new to this video is the linked one.
        expect(await count()).toBe(inVideo + 1);

        // Now it has a box: linking again is refused, and so is one in another video, or none.
        expect((await global.api.post(ROUTE).send({ observation_id: opened, link_observation_id: bare, t: 21, x: 0.2, y: 0.3, width: 0.1, height: 0.1 })).status).toBe(400);
        const elsewhere = await addObservation({ sessionIndex: 0, keyframes: [] });
        await q("UPDATE observations SET video_source = 'another-video.mp4' WHERE observation_id = :id", { id: elsewhere });
        const refused = await global.api.post(ROUTE).send({ observation_id: opened, link_observation_id: elsewhere, t: 22, x: 0.2, y: 0.3, width: 0.1, height: 0.1 });
        expect(refused.status).toBe(400);
        expect(refused.body.error.message).toMatch(/another video/);
        await q('DELETE FROM observations WHERE observation_id = :id', { id: elsewhere });
        expect((await global.api.post(ROUTE).send({ observation_id: opened, link_observation_id: 999999999, t: 22, x: 0.2, y: 0.3, width: 0.1, height: 0.1 })).status).toBe(404);
    });

    it('adds an observation on the video clock once one is set (#76)', async () => {
        const opened = await addObservation({ sessionIndex: 0, keyframes: [[250, 'start']] });
        await db.videos.create({ video_source: VIDEO, recorded_start: new Date('2021-06-14T16:40:41Z'), start_source: 'entered' });
        try {
            const response = await global.api.post(ROUTE).send({
                observation_id: opened, session_id: seeded.sessionIds[0], species_id: seeded.speciesIds[0],
                t: 12.48, x: 0.3, y: 0.4, width: 0.1, height: 0.2,
            });
            expect(response.status).toBe(200);
            const created = await row(response.body.observation.observation_id);
            // The position stays the position; the clock time is the moment it was seen.
            expect(created).toMatchObject({ mediaPosition: '00:00:12.4800000', actualPosition: '16:40:53.4800000', tc: '16:40:53' });
            expect(new Date(created.observed_at).toISOString()).toBe('2021-06-14T16:40:53.480Z');
        } finally {
            await db.videos.destroy({ where: { video_source: VIDEO } });
        }
    });

    it('a session with nothing in this video joins it, as a new line\'s sessions do; one that does not exist is refused (#418 R6)', async () => {
        const opened = await addObservation({ keyframes: [[250, 'start']] });
        const [fresh] = await q(
            `INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
             VALUES (:p, 'JEST-FRESH', 'x', 'x', 'Fish', NOW(), NOW()) RETURNING session_id`, { p: seeded.projectId }
        );
        try {
            const box = { t: 1, x: 0.5, y: 0.5, width: 0.1, height: 0.1 };
            const joined = await global.api.post(ROUTE).send({ observation_id: opened, session_id: fresh.session_id, species_id: seeded.speciesIds[0], ...box });
            expect(joined.status).toBe(200);
            const added = await row(joined.body.observation.observation_id);
            expect([added.session_id, added.video_source, added.obsID]).toEqual([fresh.session_id, VIDEO, 1]);
            // The answer names who recorded it, so the page's details need no second read.
            expect(joined.body.observation.machine).toBe(false);
            expect(joined.body.observation.recorded_by).toEqual(expect.any(String));
            expect((await global.api.post(ROUTE).send({ observation_id: opened, session_id: 2147483000, species_id: seeded.speciesIds[0], ...box })).status).toBe(404);
            expect((await global.api.post(ROUTE).send({ observation_id: opened, session_id: seeded.sessionIds[0], species_id: 2147483000, ...box })).status).toBe(404);
        } finally {
            await db.sequelize.query('DELETE FROM keyframes WHERE observation_id IN (SELECT observation_id FROM observations WHERE session_id = :id)', { replacements: { id: fresh.session_id } });
            await db.sequelize.query('DELETE FROM observations WHERE session_id = :id', { replacements: { id: fresh.session_id } });
            await db.sequelize.query('DELETE FROM sessions WHERE session_id = :id', { replacements: { id: fresh.session_id } });
        }
    });

    it('a tap with no box records at the moment and draws nothing; its end is set at a later moment (#418)', async () => {
        await addObservation({ sessionIndex: 0, keyframes: [[250, 'start']] });
        const made = await global.api.post(ROUTE).send({ video_source: VIDEO, session_id: seeded.sessionIds[0], species_id: seeded.speciesIds[0], t: 12.48 });
        expect(made.status).toBe(200);
        const id = made.body.observation.observation_id;
        expect(made.body.observation).toMatchObject({ boxed: false, open_ended: false, tc: '00:00:12' });
        expect(made.body.keyframes).toEqual([]);
        expect(await track(id)).toEqual([]);
        expect(await row(id)).toMatchObject({ session_id: seeded.sessionIds[0], video_source: VIDEO, count: 1, mediaPosition: '00:00:12.4800000' });
        // Listed with the boxless ones on the video page.
        const read = await global.api.post('/api/v2/mosaic/video/observations').send({ video_source: VIDEO, moment_s: 0, filters: {} });
        expect(read.body.unboxed.map((u) => u.observation_id)).toContain(id);

        const ended = await global.api.put(`${ROUTE}/${id}/etc`).send({ t: 20.2 });
        expect(ended.status).toBe(200);
        expect(ended.body).toEqual({ observation_id: id, tc: '00:00:12', etc: '00:00:20' });
        expect((await row(id)).etc).toBe('00:00:20');
        expect((await global.api.put(`${ROUTE}/${id}/etc`).send({ t: -1 })).status).toBe(400);
        expect((await global.api.put(`${ROUTE}/2147483000/etc`).send({ t: 1 })).status).toBe(404);
        // A link onto another observation still needs its box.
        expect((await global.api.post(ROUTE).send({ video_source: VIDEO, link_observation_id: id, t: 3 })).status).toBe(400);
    });

    it('a recording opened with sessions named lists them too, with none of their rows in it yet (#418 R5)', async () => {
        await addObservation({ sessionIndex: 0, keyframes: [[250, 'start']] });
        const [fresh] = await q(
            `INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt")
             VALUES (:p, 'JEST-FRESH', 'y', 'y', 'Invert', NOW(), NOW()) RETURNING session_id`, { p: seeded.projectId }
        );
        try {
            const read = await global.api.post('/api/v2/mosaic/video/observations')
                .send({ video_source: VIDEO, moment_s: 0, filters: {}, session_ids: [fresh.session_id, seeded.sessionIds[0]] });
            expect(read.status).toBe(200);
            const listed = read.body.sessions.map((s) => s.session_id);
            expect(listed).toContain(seeded.sessionIds[0]);
            // Listed once, after the video's own sessions, with nothing in this video.
            expect(listed.filter((id) => id === seeded.sessionIds[0])).toHaveLength(1);
            const named = read.body.sessions.find((s) => s.session_id === fresh.session_id);
            expect([named.observations, named.type, named.species_list]).toEqual([0, 'Invert', 'Inverts']);
        } finally {
            await db.sequelize.query('DELETE FROM sessions WHERE session_id = :id', { replacements: { id: fresh.session_id } });
        }
    });

    it('changes the count and nothing else, and refuses one that is not a whole number of at least 1 (R5)', async () => {
        const id = await addObservation({ keyframes: [[250, 'start'], [300, 'end']] });
        const keyframesBefore = await track(id);
        const response = await global.api.put(`${ROUTE}/${id}/count`).send({ count: 4 });
        expect(response.status).toBe(200);
        expect(response.body.count).toBe(4);
        expect((await row(id)).count).toBe(4);
        expect(await track(id)).toEqual(keyframesBefore);
        expect((await global.api.put(`${ROUTE}/${id}/count`).send({ count: 0 })).status).toBe(400);
        expect((await global.api.put(`${ROUTE}/${id}/count`).send({ count: 2.5 })).status).toBe(400);
    });

    it('merges B into A: one track, A\'s box on a shared frame, one start and one end, A\'s name, B gone (R4)', async () => {
        const a = await addObservation({ speciesIndex: 0, keyframes: [[250, 'start', 0.1], [300, 'end', 0.1]] });
        const b = await addObservation({ speciesIndex: 1, keyframes: [[280, 'start', 0.9], [300, 'middle', 0.9], [350, 'end', 0.9]] });
        await q('UPDATE observations SET count = 3 WHERE observation_id = :b', { b });
        const response = await global.api.post(`${ROUTE}/${a}/merge`).send({ from_observation_id: b });
        expect(response.status).toBe(200);
        expect(response.body.deleted_observation_id).toBe(b);

        const merged = await track(a);
        expect(merged.map((k) => [k.framenum, k.type])).toEqual([[250, 'start'], [280, 'middle'], [300, 'middle'], [350, 'end']]);
        // On frame 300 both had a box: A's (x 0.1) is the one kept (A3).
        expect(Number(merged.find((k) => k.framenum === 300).x)).toBeCloseTo(0.1);
        const aRow = await row(a);
        expect(new Set(merged.map((k) => k.comname))).toEqual(new Set([aRow.comname]));
        expect(aRow.count).toBe(1);
        expect(await row(b)).toBeUndefined();
        expect(await q('SELECT 1 FROM keyframes WHERE observation_id = :b', { b })).toHaveLength(0);
    });

    it('a GPU row merged into a person\'s keeps its frame numbers: both count at the video\'s rate (R4, #418)', async () => {
        const a = await addObservation({ keyframes: [[f(10), 'start'], [f(11), 'end']] });
        // 12 s is frame 360 on either row. Converted to 25 it would be 300, the start's frame.
        const b = await addObservation({ jobId: seeded.jobId, keyframes: [[f(12), 'start']] });
        await global.api.post(`${ROUTE}/${a}/merge`).send({ from_observation_id: b });
        expect((await track(a)).map((k) => [k.framenum, k.type])).toEqual([[f(10), 'start'], [f(11), 'middle'], [f(12), 'end']]);
    });

    it('refuses to merge observations in different videos, or one into itself', async () => {
        const a = await addObservation({ keyframes: [[250, 'start']] });
        const b = await addObservation({ keyframes: [[260, 'start']] });
        await q('UPDATE observations SET video_source = :v WHERE observation_id = :b', { v: `${VIDEO}.other`, b });
        try {
            expect((await global.api.post(`${ROUTE}/${a}/merge`).send({ from_observation_id: b })).status).toBe(400);
            expect((await global.api.post(`${ROUTE}/${a}/merge`).send({ from_observation_id: a })).status).toBe(400);
        } finally {
            await db.sequelize.query('DELETE FROM observations WHERE observation_id = :b', { replacements: { b } });
        }
    });

    it('cuts the Mosaic picture from the chosen box, pinning it first, and queues no automatic cut over it (R6)', async () => {
        const id = await addObservation({ keyframes: [[f(10), 'start'], [f(14), 'end']] });
        // Cropped from its box, so with a subset: a ready picture with none is a whole
        // frame (#393), which pinning a box queues again -- the case below.
        await q(
            `INSERT INTO observation_thumbnails (observation_id, status, permanent, generation, attempts, request_priority,
                     candidate_index, subset, created_at, updated_at)
             VALUES (:id, 'ready', false, 1, 0, 0, 0, '1', NOW(), NOW())
             ON CONFLICT (observation_id) DO UPDATE SET status = 'ready', subset = '1'`, { id }
        );
        const cut = jest.spyOn(extraction, 'cutChosenPicture').mockResolvedValue({ framenum: f(12), subset: '1', filename: 'jest.jpg' });
        const response = await global.api.post(`${ROUTE}/${id}/picture`).send({ t: 12, subset: '1', x: 0.4, y: 0.5, width: 0.2, height: 0.2 });
        expect(response.status).toBe(200);

        // 12 s is frame 360 at 29.97, between keyframes, so the box there is a keyframe now.
        expect((await track(id)).map((k) => [k.framenum, k.type])).toEqual([[f(10), 'start'], [f(12), 'middle'], [f(14), 'end']]);
        expect(cut).toHaveBeenCalledWith(expect.objectContaining({ observation_id: id }),
            { framenum: f(12), subset: '1', box: { x: 0.4, y: 0.5, width: 0.2, height: 0.2 } });
        // Not queued: the extractor would claim it and cut the automatic picture over this one.
        const [thumbnail] = await q('SELECT status FROM observation_thumbnails WHERE observation_id = :id', { id });
        expect(thumbnail.status).toBe('ready');
    });

    it('ends on the chosen picture when the observation had only a whole frame (#393)', async () => {
        const id = await addObservation({ keyframes: [[250, 'start'], [350, 'end']] });
        // A whole frame: ready, no subset. Pinning the box queues it again; the chosen
        // cut that follows must leave it ready, cropped, with the box's subset.
        await q(
            `INSERT INTO observation_thumbnails (observation_id, status, permanent, generation, attempts, request_priority,
                     candidate_index, created_at, updated_at)
             VALUES (:id, 'ready', false, 1, 0, 0, 0, NOW(), NOW())
             ON CONFLICT (observation_id) DO UPDATE SET status = 'ready', subset = NULL`, { id }
        );
        const thumbnails = require('../repository/observation-thumbnail.repository');
        // Stands in for the decode and crop only; the recording is the real one.
        jest.spyOn(extraction, 'cutChosenPicture').mockImplementation(async (observation, { framenum, subset }) => {
            await thumbnails.recordReady(observation.observation_id, {
                filename: `jest-${observation.observation_id}.jpg`, contentType: 'image/jpeg', byteSize: 1,
                width: 1, height: 1, sourceWidth: 1, sourceHeight: 1, framenum, subset,
            });
            return { framenum, subset, filename: `jest-${observation.observation_id}.jpg` };
        });

        const response = await global.api.post(`${ROUTE}/${id}/picture`).send({ t: 12, subset: '1', x: 0.4, y: 0.5, width: 0.2, height: 0.2 });
        expect(response.status).toBe(200);

        const [thumbnail] = await q('SELECT status, subset FROM observation_thumbnails WHERE observation_id = :id', { id });
        expect(thumbnail).toEqual({ status: 'ready', subset: '1' });
    });

    it('the video read says which tracks have no end yet, so the page draws them forward (2026-10-14)', async () => {
        const opened = await addObservation({ keyframes: [[250, 'start'], [350, 'end']] });
        // A new observation is a start only until somebody sets its end, and its box has to go
        // on being drawn or it cannot be moved or ended at all.
        const unfinished = await addObservation({ keyframes: [[300, 'start']] });
        const read = await global.api.post('/api/v2/mosaic/video/observations').send({ observation_id: opened, filters: {} });
        expect(read.status).toBe(200);
        const byId = new Map(read.body.observations.map((row) => [row.observation_id, row]));
        expect(byId.get(opened).open_ended).toBe(false);
        expect(byId.get(unfinished).open_ended).toBe(true);
    });

    it('the video read lists the sessions in this video, each with its species list, for a new observation (A8)', async () => {
        const opened = await addObservation({ sessionIndex: 0, keyframes: [[250, 'start']] });
        await addObservation({ sessionIndex: 1, keyframes: [[260, 'start']] });
        const read = await global.api.post('/api/v2/mosaic/video/observations').send({ observation_id: opened, filters: {} });
        expect(read.status).toBe(200);
        expect(read.body.opened.session_id).toBe(seeded.sessionIds[0]);
        const { speciesListForSessionType } = require('../db/species-lists');
        expect(read.body.sessions.map((s) => [s.session_id, s.species_list])).toEqual(
            seeded.sessionIds.map((id) => [id, speciesListForSessionType('Fish')])
        );
    });

    it('requires a signed-in user', async () => {
        expect((await request(app).put(`${ROUTE}/1/count`).send({ count: 2 })).status).toBe(401);
    });
});
