/**
 * The Dive map's live view (#393): GET /api/v2/position/live and service/live-map.
 *
 * Seeds its own project, site, dive, transect, track, video clock, GPU worker, jobs and
 * observations, and removes them afterwards. What it pins:
 *
 * - a piece being processed is placed where the ROV was at the frame its worker last
 *   reported, timed by its video's clock -- across midnight too;
 * - a piece that cannot be placed is still listed, saying why; a finished one is not listed;
 * - a map is sent only what is new since it started watching, each observation once, and only
 *   those on the transects it shows that match its query;
 * - the route is an event stream that says what is being processed;
 * - where a model has run is the stretches of track its finished jobs cover, and its running
 *   ones up to the frame reached, pieces that meet drawn as one; failed jobs cover nothing.
 */

'use strict';

const db = require('../model');
const liveMap = require('../service/live-map.service');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `pos-live-${Date.now()}`;
const ids = { projects: [], sites: [], workers: [], jobs: [], videos: [], models: [] };

let project, otherProject, transectId, sessionId, otherSessionId, modelId, hereDive;

/** A track northwards from (lat, lon), one point a second, 0.0001 degree apart. */
async function track(diveId, startIso, seconds, lat, lon) {
    const t0 = Date.parse(startIso);
    for (let i = 0; i < seconds; i++) {
        await q(`INSERT INTO position_samples (dive_id, recorded_at, latitude, longitude, depth_m)
                 VALUES (:diveId, :t, :lat, :lon, :depth)`,
            { diveId, t: new Date(t0 + i * 1000).toISOString(), lat: lat + i * 0.0001, lon, depth: 40 + i });
    }
}

async function onTransect(name, siteCode, startIso, endIso) {
    const [p] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`, { name });
    ids.projects.push(p.project_id);
    const [s] = await q('INSERT INTO sites (code) VALUES (:code) RETURNING id', { code: siteCode });
    ids.sites.push(s.id);
    const [d] = await q("INSERT INTO dives (project_id, dive_number) VALUES (:p, '1') RETURNING id", { p: p.project_id });
    const [x] = await q(`INSERT INTO transects (dive_id, label, kind, site_id, start_utc, end_utc)
                          VALUES (:d, 'T1', 'survey', :s, :startIso, :endIso) RETURNING id`,
        { d: d.id, s: s.id, startIso, endIso });
    const [se] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, is_automated, "createdAt", "updatedAt")
                           VALUES (:p, '1', 'T1', '1_T1', 'Fish', :x, true, NOW(), NOW()) RETURNING session_id`, { p: p.project_id, x: x.id });
    return { projectId: p.project_id, diveId: d.id, transectId: x.id, sessionId: se.session_id };
}

/** A job and its attempt in `state`, `done` frames into a piece of `video` starting at `startFrame`. */
async function piece(workerId, session, video, startFrame, done, state = 'running') {
    const spec = { video: { source_name: video }, range: { start_frame: startFrame, end_frame: startFrame + 7500 },
        session: { session_id: session }, model: { ml_model_id: modelId } };
    const [j] = await q(`INSERT INTO gpu_jobs (kind, spec, state, name) VALUES ('inference', CAST(:spec AS jsonb), 'leased', :name) RETURNING id`,
        { spec: JSON.stringify(spec), name: `${TAG} job` });
    ids.jobs.push(j.id);
    const [a] = await q(`INSERT INTO gpu_job_attempts (job_id, worker_id, slot_index, lease_epoch, state, lease_expires_at, progress_done, progress_unit)
                          VALUES (:j, :w, 0, 1, :state, NOW() + interval '1 hour', :done, 'frames') RETURNING id`,
        { j: j.id, w: workerId, state, done });
    return a.id;
}

async function observation(session, project, tc, comname) {
    const [o] = await q(`INSERT INTO observations (project_id, session_id, tc, comname, count, ml_model_id, "obsID", "createdAt", "updatedAt")
                          VALUES (:project, :session, :tc, :comname, 1, :modelId, 0, NOW(), NOW()) RETURNING observation_id`,
        { project, session, tc, comname, modelId });
    return Number(o.observation_id);
}

let running, unclocked, finished, midnight;

beforeAll(async () => {
    const [m] = await q(`INSERT INTO ml_models (name, model_type, created_at, updated_at) VALUES (:name, 'detection', NOW(), NOW()) RETURNING id`, { name: `${TAG} model` });
    ids.models.push(m.id);
    modelId = m.id;

    // A transect from 18:00:00 to 18:01:59, the ROV moving north from 34.0 N a point a second.
    const here = await onTransect(`${TAG} A`, `${TAG}-HERE`, '2020-06-01T18:00:00Z', '2020-06-01T18:01:59Z');
    await track(here.diveId, '2020-06-01T18:00:00Z', 120, 34.0, -120.0);
    ({ projectId: project, transectId, sessionId, diveId: hereDive } = here);
    // Another project, which a map showing only the first must not be sent.
    const there = await onTransect(`${TAG} B`, `${TAG}-THERE`, '2020-06-02T18:00:00Z', '2020-06-02T18:01:59Z');
    otherProject = there.projectId;
    otherSessionId = there.sessionId;
    // A transect across midnight: 23:59:00 to 00:00:59, its track the same way from 35.0 N.
    const late = await onTransect(`${TAG} C`, `${TAG}-LATE`, '2020-06-03T23:59:00Z', '2020-06-04T00:00:59Z');
    await track(late.diveId, '2020-06-03T23:59:00Z', 120, 35.0, -120.0);

    // The videos start 10 s before their transects, at 25 fps.
    for (const [source, start] of [[`${TAG}-a.mp4`, '2020-06-01T17:59:50Z'], [`${TAG}-c.mp4`, '2020-06-03T23:58:50Z']]) {
        const [v] = await q(`INSERT INTO videos (video_source, recorded_start, start_source) VALUES (:source, :start, 'entered') RETURNING id`, { source, start });
        ids.videos.push(v.id);
    }
    const [w] = await q("INSERT INTO gpu_workers (name, local_id) VALUES (:name, :name) RETURNING id", { name: `${TAG} worker` });
    ids.workers.push(w.id);

    // 1000 frames into a piece starting at frame 500: frame 1500, 60 s into the video, 50 s into the transect.
    running = await piece(w.id, sessionId, `${TAG}-a.mp4`, 500, 1000);
    unclocked = await piece(w.id, sessionId, `${TAG}-no-clock.mp4`, 0, 10);
    finished = await piece(w.id, sessionId, `${TAG}-a.mp4`, 0, 7500, 'succeeded');
    // Frame 2500: 100 s into a video started at 23:58:50, which is 00:00:30 the next day.
    midnight = await piece(w.id, late.sessionId, `${TAG}-c.mp4`, 0, 2500);
});

afterAll(async () => {
    liveMap.stop();
    await q('DELETE FROM gpu_jobs WHERE id IN (:j)', { j: ids.jobs });           // attempts cascade
    await q('DELETE FROM gpu_workers WHERE id IN (:w)', { w: ids.workers });
    await q('DELETE FROM videos WHERE id IN (:v)', { v: ids.videos });
    await q('DELETE FROM observations WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM sessions WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM projects WHERE project_id IN (:p)', { p: ids.projects }); // dives, transects, positions cascade
    await q('DELETE FROM sites WHERE id IN (:s)', { s: ids.sites });
    await q('DELETE FROM ml_models WHERE id IN (:m)', { m: ids.models });
});

describe('what is being processed', () => {
    let pieces;
    beforeAll(async () => {
        pieces = new Map((await liveMap.processing()).map((p) => [p.attemptId, p]));
    });

    test("a piece is placed where the ROV was at its worker's last frame, by its video's clock", () => {
        const p = pieces.get(running);
        expect(p).toMatchObject({ transectId, projectId: project, modelId, frame: 1500, fps: 25, unplaced: null });
        expect(p.atUtc).toBe('2020-06-01T18:00:50.000Z');
        expect(p.lat).toBeCloseTo(34.005, 6);
        expect(p.depth).toBe(90);
    });

    test('a piece crossing midnight is placed on the next day', () => {
        const p = pieces.get(midnight);
        expect(p.atUtc).toBe('2020-06-04T00:00:30.000Z');
        expect(p.lat).toBeCloseTo(35.009, 6);
    });

    test('a piece whose video has no clock is listed, saying why; a finished one is not listed', () => {
        expect(pieces.get(unclocked)).toMatchObject({ lat: null, unplaced: 'its video has no clock set' });
        expect(pieces.has(finished)).toBe(false);
    });

    test("a map is shown its projects' pieces, of the models asked for", () => {
        const p = pieces.get(running);
        expect(liveMap.shows({ projectIds: [project], filters: {} }, p)).toBe(true);
        expect(liveMap.shows({ projectIds: [otherProject], filters: {} }, p)).toBe(false);
        expect(liveMap.shows({ projectIds: [], filters: { models: [modelId] } }, p)).toBe(true);
        expect(liveMap.shows({ projectIds: [], filters: { models: [modelId + 1000000] } }, p)).toBe(false);
    });
});

describe('observations as they are written', () => {
    test('only what is new since watching began, each once, on the transects shown and matching the query', async () => {
        liveMap.marks = [];
        liveMap.sent.clear();
        const before = await observation(sessionId, project, '18:00:05', `${TAG} before`);
        expect(await liveMap.freshObservationIds()).toEqual([]);   // the first look only marks where it starts

        const mine = await observation(sessionId, project, '18:00:20', `${TAG} new here`);
        const theirs = await observation(otherSessionId, otherProject, '18:00:20', `${TAG} new there`);
        const fresh = await liveMap.freshObservationIds();
        expect(fresh).toEqual(expect.arrayContaining([mine, theirs]));
        expect(fresh).not.toContain(before);
        expect(await liveMap.freshObservationIds()).not.toEqual(expect.arrayContaining([mine]));

        const positionRepository = require('../repository/position.repository');
        const shown = await positionRepository.observationsAmong(fresh, { projectIds: [project], siteCode: null }, {});
        expect(shown.map((o) => o.comname)).toEqual([`${TAG} new here`]);
        expect(shown[0]).toMatchObject({ transectId, modelId });
        expect(shown[0].lat).toBeCloseTo(34.002, 6);
        // A query the observation does not match: not sent.
        expect(await positionRepository.observationsAmong(fresh, { projectIds: [project], siteCode: null }, { models: [modelId + 1000000] }))
            .toEqual([]);
    });
    // The map drew an observation twice, and listed it twice when clicked: its rows are saved
    // before the live report reaches the map, with the worker's tiles stored in between (#443),
    // so the timer sent it first and the live report sent it again.
    test('an observation the timer has already sent is not sent again by its live report', async () => {
        liveMap.marks = [];
        liveMap.sent.clear();
        await liveMap.freshObservationIds();
        const raced = await observation(sessionId, project, '18:00:30', `${TAG} raced`);
        const unsent = await observation(sessionId, project, '18:00:31', `${TAG} unsent`);
        expect(await liveMap.freshObservationIds()).toEqual(expect.arrayContaining([raced, unsent]));
        liveMap.sent.delete(unsent);   // as if the timer had read only the first

        const sent = [];
        const client = { view: { projectIds: [project], siteCode: null, filters: {} } };
        const send = jest.spyOn(liveMap, 'send').mockImplementation((to, event, data) => sent.push({ event, data }));
        liveMap.clients.add(client);
        try {
            await liveMap.publish(-1, { frame: 0, tracks: [], growing: [], observationIds: [raced, unsent] });
        } finally {
            liveMap.clients.delete(client);
            send.mockRestore();
        }
        const ids = sent.filter((s) => s.event === 'observations').flatMap((s) => s.data.map((o) => o.observationId));
        expect(ids).toEqual([unsent]);
    });
});

describe('where a model has run', () => {
    /** A job with no attempt running, in `state`, over frames `start` to `end` of the clocked video. */
    async function job(state, start, end, model = modelId) {
        const spec = { video: { source_name: `${TAG}-a.mp4` }, range: { start_frame: start, end_frame: end },
            session: { session_id: sessionId }, model: { ml_model_id: model } };
        const [j] = await q(`INSERT INTO gpu_jobs (kind, spec, state, name) VALUES ('inference', CAST(:spec AS jsonb), :state, :name) RETURNING id`,
            { spec: JSON.stringify(spec), state, name: `${TAG} job` });
        ids.jobs.push(j.id);
    }

    let answer;
    beforeAll(async () => {
        // Frames 3000 to 3750: 18:01:50 to 18:02:20, of which the track holds 18:01:50 to 18:01:59.
        await job('succeeded', 3000, 3750);
        // A failed job, and another model's finished one, cover nothing here.
        await job('failed', 2000, 2750);
        const [other] = await q(`INSERT INTO ml_models (name, model_type, created_at, updated_at) VALUES (:name, 'detection', NOW(), NOW()) RETURNING id`, { name: `${TAG} other model` });
        ids.models.push(other.id);
        await job('succeeded', 0, 750, other.id);
        answer = await liveMap.coverage({ modelIds: [modelId], diveIds: [hereDive], projectIds: null });
    });

    test('a running job covers up to the frame reached, and a finished one its whole range', () => {
        expect(answer.lines).toHaveLength(1);
        const [line] = answer.lines;
        expect(line).toMatchObject({ modelId, transectId, running: true, jobs: 2 });
        // The running piece: frames 500 to 1500, 18:00:10 to 18:00:50, a reading a second.
        const [first, second] = line.stretches;
        expect(first).toHaveLength(41);
        expect(first[0][0]).toBeCloseTo(34.001, 6);
        expect(first[40][0]).toBeCloseTo(34.005, 6);
        // The finished job, as far as the track goes.
        expect(second).toHaveLength(10);
        expect(second[0][0]).toBeCloseTo(34.011, 6);
    });

    test('a job whose video has no clock is counted, not drawn', () => {
        expect(answer.unplaced).toEqual([expect.objectContaining({ modelId, jobs: 1 })]);
    });

    test('pieces that meet are one stretch', async () => {
        await job('succeeded', 1500, 2000);   // 18:00:50 to 18:01:10, straight on from the running piece
        const joined = await liveMap.coverage({ modelIds: [modelId], diveIds: [hereDive], projectIds: null });
        expect(joined.lines[0].stretches.map((s) => s.length)).toEqual([61, 10]);
    });
});

describe('the stream', () => {
    test('is an event stream that says what is being processed', async () => {
        const text = await new Promise((resolve, reject) => {
            global.api.get(`/api/v2/position/live?project=${project}`)
                .buffer(true)
                .parse((res, done) => {
                    let body = '';
                    expect(res.statusCode).toBe(200);
                    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
                    res.on('data', (chunk) => {
                        body += chunk;
                        if (/event: processing\ndata: .*\n\n/.test(body)) { res.destroy(); done(null, body); }
                    });
                })
                .end((error, res) => (error && !res ? reject(error) : resolve(res.body)));
        });
        const event = JSON.parse(text.match(/event: processing\ndata: (.*)\n\n/)[1]);
        expect(event.pieces.map((p) => p.attemptId).sort()).toEqual([running, unclocked].sort());
    });

    test('a bad filter is refused before the stream opens', async () => {
        expect((await global.api.get('/api/v2/position/live?model=x')).status).toBe(400);
    });
});
