/**
 * Endpoint tests for the Mosaic video page's two reads (#181): every observation in the
 * opened observation's video that the Mosaic's query matches, and their keyframes a time
 * window at a time.
 *
 * At the HTTP tier, through the real routes and their permission, against rows this file
 * seeds and removes. Jellyfin is stubbed, as in mosaic-video-context.test.js: which item a
 * filename resolves to is the thumbnail pass's rule and tested there.
 *
 * @fileoverview Endpoint tests for POST /api/v2/mosaic/video/observations and /keyframes.
 * @module tests/mosaic-video
 */

const request = require('supertest');

const app = require('../app');
const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');

const { QueryTypes } = db.Sequelize;

const OBSERVATIONS = '/api/v2/mosaic/video/observations';
const KEYFRAMES = '/api/v2/mosaic/video/keyframes';

/** Unique per run, so a failed run's rows are recognisable and nothing collides. */
const runId = Date.now();
const VIDEO = `jest-mosaic-video-${runId}.mp4`;
const OTHER_VIDEO = `jest-mosaic-video-other-${runId}.mp4`;

/** Not 25, so a row read at an assumed 25 would show the wrong times. */
const NOMINAL = 29.97;

/* A moment's frame at the video's rate: a person's row counts at it as a model's does (#418). */
const f = (seconds) => Math.round(seconds * NOMINAL);

/** Times in seconds, each to within 0.05 s of what was seeded. */
function expectSeconds(actual, expected) {
    expect(actual).toHaveLength(expected.length);
    expected.forEach((seconds, i) => expect(actual[i]).toBeCloseTo(seconds, 1));
}

const seeded = { projectId: null, jobId: null, observationIds: [], species: [] };

function q(sql, replacements = {}) {
    return db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
}

/**
 * Seed one observation and its keyframes.
 *
 * @param {Object} row - `{ video, jobId, speciesId, frames }`, frames ascending.
 * @returns {Promise<number>} The observation id.
 */
async function addObservation({ video, jobId = null, speciesId, frames }) {
    const [inserted] = await q(
        `INSERT INTO observations
             (project_id, "obsID", comname, species_id, tc, video_source, "mediaPosition", gpu_job_id, "createdAt", "updatedAt")
         VALUES (:projectId, :obsID, 'Jest species', :speciesId, '10:00:00', :video, '00:00:12.0000000', :jobId, NOW(), NOW())
         RETURNING observation_id`,
        { projectId: seeded.projectId, obsID: seeded.observationIds.length + 1, speciesId, video, jobId }
    );
    seeded.observationIds.push(inserted.observation_id);

    for (const [index, framenum] of frames.entries()) {
        const type = index === 0 ? 'start' : index === frames.length - 1 ? 'end' : 'middle';
        await db.sequelize.query(
            `INSERT INTO keyframes (observation_id, subset, comname, type, framenum, x, y, width, height, "createdAt", "updatedAt")
             VALUES (:id, '1', 'Jest species', :type, :framenum, 0.123456, 0.5, 0.1, 0.1, NOW(), NOW())`,
            { replacements: { id: inserted.observation_id, type, framenum } }
        );
    }
    return inserted.observation_id;
}

let ids;

beforeAll(async () => {
    const [project] = await q(
        'INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id',
        { name: `Jest Mosaic Video ${runId}` }
    );
    seeded.projectId = project.project_id;
    const [job] = await q("INSERT INTO gpu_jobs (kind, spec, state) VALUES ('inference', '{}'::jsonb, 'cancelled') RETURNING id");
    seeded.jobId = job.id;
    // Two catalogue species, only referenced: the baseline builds the catalogue.
    seeded.species = (await q('SELECT id FROM species ORDER BY id LIMIT 2')).map((row) => row.id);

    // On VIDEO, every frame at the video's 29.97, as the legacy program stored them: a GUI row
    // of the first species (10 s to 20 s), a GPU row of the second species (100 s to 110 s),
    // and a GUI row of the second species long enough to cross the window used below (0 s to
    // 400 s, with middles at 100 s and 300 s). One observation on another video.
    const [a, b] = seeded.species;
    ids = {
        gui: await addObservation({ video: VIDEO, speciesId: a, frames: [f(10), f(15), f(20)] }),
        gpu: await addObservation({ video: VIDEO, jobId: seeded.jobId, speciesId: b, frames: [f(100), f(110)] }),
        long: await addObservation({ video: VIDEO, speciesId: b, frames: [0, f(100), f(300), f(400)] }),
        elsewhere: await addObservation({ video: OTHER_VIDEO, speciesId: a, frames: [f(10), f(20)] }),
        // No box at all: an imported record, at 12 s in the video (#415).
        unboxed: await addObservation({ video: VIDEO, speciesId: a, frames: [] }),
    };
});

beforeEach(() => {
    jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: `jest-item-${runId}` }, score: 100 });
    jest.spyOn(jellyfinRepository, 'getVideoFrameRate').mockResolvedValue({ averageFrameRate: NOMINAL, realFrameRate: NOMINAL });
});

afterEach(() => {
    jest.restoreAllMocks();
});

afterAll(async () => {
    if (seeded.observationIds.length) {
        await db.sequelize.query('DELETE FROM observations WHERE observation_id IN (:ids)', { replacements: { ids: seeded.observationIds } });
    }
    if (seeded.jobId) {
        await db.sequelize.query('DELETE FROM gpu_jobs WHERE id = :id', { replacements: { id: seeded.jobId } });
    }
    if (seeded.projectId) {
        await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', { replacements: { id: seeded.projectId } });
    }
});

describe('the video page\'s observations (#181)', () => {
    it('answers every observation in the video the query matches, with spans in seconds at the video\'s measured rate (#418)', async () => {
        const response = await global.api.post(OBSERVATIONS).send({ observation_id: ids.gui, filters: {} });
        expect(response.status).toBe(200);
        expect(response.body.video).toMatchObject({ video_source: VIDEO, jellyfin_item_id: `jest-item-${runId}`, frame_rate: NOMINAL });
        expect(response.body.opened).toEqual({ observation_id: ids.gui, session_id: null, moment_s: 12 });

        const byId = new Map(response.body.observations.map((row) => [row.observation_id, row]));
        expect([...byId.keys()].sort()).toEqual([ids.gui, ids.gpu, ids.long].sort());
        // A person's row and a model's both at the video's measured rate; a person's row read
        // at 25 would span 12 s to 24 s.
        expect(byId.get(ids.gui)).toMatchObject({ species_id: seeded.species[0] });
        expectSeconds([byId.get(ids.gui).start_s, byId.get(ids.gui).end_s], [10, 20]);
        expect(byId.get(ids.gpu).start_s).toBeCloseTo(100, 1);
        expect(byId.get(ids.gpu).end_s).toBeCloseTo(110, 1);
        // Who found it, for the panel (#415): a model's row says so, a person's does not.
        expect(byId.get(ids.gpu)).toMatchObject({ machine: true });
        expect(byId.get(ids.gui)).toMatchObject({ machine: false, confidence: null, model_name: null, recorded_by: null, session_type: null });
        expect(response.body.truncated).toBe(false);
        // An observation with no box is listed apart, at its place in the video, never drawn (#415).
        expect(byId.has(ids.unboxed)).toBe(false);
        expect(response.body.unboxed).toEqual([expect.objectContaining({ observation_id: ids.unboxed, start_s: 12, boxed: false })]);
    });

    it('opens a recording at a moment with no observation, for the Dive map (#393)', async () => {
        const response = await global.api.post(OBSERVATIONS).send({ video_source: VIDEO, moment_s: 42, filters: {} });
        expect(response.status).toBe(200);
        expect(response.body.video).toMatchObject({ video_source: VIDEO, jellyfin_item_id: `jest-item-${runId}` });
        expect(response.body.opened).toEqual({ observation_id: null, session_id: null, moment_s: 42 });
        expect(response.body.observations.map((row) => row.observation_id).sort()).toEqual([ids.gui, ids.gpu, ids.long].sort());
        expect((await global.api.post(OBSERVATIONS).send({ video_source: VIDEO, moment_s: -1 })).status).toBe(400);
    });

    it('applies the Mosaic\'s filters, and gives the opened observation no exemption', async () => {
        const [, second] = seeded.species;
        const response = await global.api.post(OBSERVATIONS).send({ observation_id: ids.gui, filters: { species: [second] } });
        expect(response.status).toBe(200);
        // The opened one is the first species, so the filter drops it: the drawing answers the
        // question that was asked, and exempting it answered a different one (2026-10-14).
        expect(response.body.observations.map((row) => row.observation_id).sort()).toEqual([ids.gpu, ids.long].sort());
        // It is still named as the one that was opened, which is what sets the video's moment.
        expect(response.body.opened.observation_id).toBe(ids.gui);

        // And the other way round: opening the GPU row while filtering to the first species
        // draws only that species, the opened one among the absent.
        const narrower = await global.api.post(OBSERVATIONS).send({ observation_id: ids.gpu, filters: { species: [seeded.species[0]] } });
        expect(narrower.body.observations.map((row) => row.observation_id)).toEqual([ids.gui]);
    });

    it('refuses a filter it cannot answer, and an observation that does not exist', async () => {
        expect((await global.api.post(OBSERVATIONS).send({ observation_id: ids.gui, filters: { species: ['cod'] } })).status).toBe(400);
        expect((await global.api.post(OBSERVATIONS).send({ observation_id: 'x' })).status).toBe(400);
        expect((await global.api.post(OBSERVATIONS).send({ observation_id: 2147483000 })).status).toBe(404);
    });
});

describe('the video page\'s keyframes, a window at a time (#181)', () => {
    it('answers the keyframes in the window and each track\'s nearest either side, with ids, in seconds', async () => {
        const response = await global.api.post(KEYFRAMES).send({ observation_ids: [ids.gui, ids.long], from_s: 12, to_s: 18 });
        expect(response.status).toBe(200);
        expect(response.body.frame_rate).toBe(NOMINAL);

        const times = (id) => response.body.keyframes.filter((k) => k.observation_id === id).map((k) => k.t);
        // GUI row: 15 s is inside; 10 s and 20 s are its neighbours either side.
        expectSeconds(times(ids.gui), [10, 15, 20]);
        // The long row has nothing inside; its keyframes either side, 0 s and 100 s, still come,
        // so its box is drawn across the window.
        expectSeconds(times(ids.long), [0, 100]);

        const keyframe = response.body.keyframes[0];
        expect(Number.isInteger(keyframe.keyframe_id)).toBe(true);
        expect(keyframe).toMatchObject({ x: 0.1235, y: 0.5, width: 0.1, height: 0.1, subset: '1' });
    });

    it('turns the window into the video\'s frame numbers, for a model\'s row and a person\'s alike (#418)', async () => {
        const response = await global.api.post(KEYFRAMES).send({ observation_ids: [ids.gpu, ids.long], from_s: 99, to_s: 101 });
        const times = (id) => response.body.keyframes.filter((k) => k.observation_id === id).map((k) => k.t);
        expectSeconds(times(ids.gpu), [100, 110]);
        // The person's middle at 100 s is inside the window, with 0 s and 300 s either side.
        expectSeconds(times(ids.long), [0, 100, 300]);
    });

    it('refuses observations from two videos, a backwards window, and a window too long', async () => {
        expect((await global.api.post(KEYFRAMES).send({ observation_ids: [ids.gui, ids.elsewhere], from_s: 0, to_s: 10 })).status).toBe(400);
        expect((await global.api.post(KEYFRAMES).send({ observation_ids: [ids.gui], from_s: 10, to_s: 5 })).status).toBe(400);
        expect((await global.api.post(KEYFRAMES).send({ observation_ids: [ids.gui], from_s: 0, to_s: 10000 })).status).toBe(400);
    });

    it('requires a signed-in reader', async () => {
        expect((await request(app).post(KEYFRAMES).send({ observation_ids: [1], from_s: 0, to_s: 1 })).status).toBe(401);
        expect((await request(app).post(OBSERVATIONS).send({ observation_id: 1 })).status).toBe(401);
    });
});
