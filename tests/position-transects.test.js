/**
 * Opening a site or a project on the Dive map (#393): GET /api/v2/position/transects/track
 * and /transects/observations.
 *
 * Seeds its own two projects, sites, dives, transects, a track and observations -- a test
 * must seed what it asserts, and the corpus guard fails a file that touches rows it did not
 * create -- and removes them afterwards. What it pins:
 *
 * - a site gathers its transects from every project asked for, and nothing from another site;
 * - a project gives all its transects, each drawn from its own dive's track;
 * - observations come only from transects in the box, and only those placed inside it;
 * - a bad project list or box is a 400, not an unbounded query;
 * - the query panel's filters (species, type, model, person, designation, dates, depth) narrow
 *   both the transects and their observations, and say how many matched on each;
 * - an observation says which model found it, with its confidence, or who recorded it.
 */

'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `pos-transects-${Date.now()}`;
const ids = { projects: [], sites: [], dives: [], species: [], users: [], models: [] };

/** A straight track northwards from (lat, lon), one point a second, 0.0001 degree apart. */
async function track(diveId, startIso, seconds, lat, lon) {
    const t0 = Date.parse(startIso);
    for (let i = 0; i < seconds; i++) {
        await q(`INSERT INTO position_samples (dive_id, recorded_at, latitude, longitude, depth_m)
                 VALUES (:diveId, :t, :lat, :lon, :depth)`,
            { diveId, t: new Date(t0 + i * 1000).toISOString(), lat: lat + i * 0.0001, lon, depth: 40 + i });
    }
}

async function project(name) {
    const [p] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id`, { name });
    ids.projects.push(p.project_id);
    return p.project_id;
}

async function site(code, designation = null) {
    const [s] = await q('INSERT INTO sites (code, designation) VALUES (:code, :designation) RETURNING id', { code, designation });
    ids.sites.push(s.id);
    return s.id;
}

async function dive(projectId, number) {
    const [d] = await q('INSERT INTO dives (project_id, dive_number) VALUES (:projectId, :number) RETURNING id', { projectId, number });
    ids.dives.push(d.id);
    return d.id;
}

async function transect(diveId, label, siteId, startIso, endIso) {
    const [x] = await q(`INSERT INTO transects (dive_id, label, kind, site_id, start_utc, end_utc)
                          VALUES (:diveId, :label, 'survey', :siteId, :startIso, :endIso) RETURNING id`,
        { diveId, label, siteId, startIso, endIso });
    return x.id;
}

/**
 * A session (of `type`, Fish by default) on a transect with one observation at `tc`. `userId` is the
 * observation's own user and `sessionUserId` its session's; `modelId` and `confidence` a model's find.
 */
async function fish(projectId, transectId, dive, line, tc, comname,
    { type = 'Fish', speciesId = null, count = 1, userId = null, sessionUserId = null, modelId = null, confidence = null } = {}) {
    const [s] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, user_id, "createdAt", "updatedAt")
                          VALUES (:projectId, :dive, :line, :lineId, :type, :transectId, :sessionUserId, NOW(), NOW()) RETURNING session_id`,
        { projectId, dive, line, lineId: `${dive}_${line}`, type, transectId, sessionUserId });
    await q(`INSERT INTO observations (project_id, session_id, tc, comname, count, species_id, user_id, ml_model_id, confidence,
                                       "obsID", "createdAt", "updatedAt")
             VALUES (:projectId, :session, :tc, :comname, :count, :speciesId, :userId, :modelId, :confidence, 0, NOW(), NOW())`,
        { projectId, session: s.session_id, tc, comname, count, speciesId, userId, modelId, confidence });
}

async function user(name) {
    const [u] = await q(`INSERT INTO users (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING user_id`, { name });
    ids.users.push(u.user_id);
    return u.user_id;
}

async function model(name) {
    const [m] = await q(`INSERT INTO ml_models (name, model_type, created_at, updated_at) VALUES (:name, 'detection', NOW(), NOW()) RETURNING id`, { name });
    ids.models.push(m.id);
    return m.id;
}

async function species(comname) {
    const [sp] = await q(`INSERT INTO species (taxserial, comname, species_list, created_at, updated_at)
                           VALUES (0, :comname, :list, NOW(), NOW()) RETURNING id`, { comname, list: TAG });
    ids.species.push(sp.id);
    return sp.id;
}

let a, b, here, there, star, annie, bob, starModel;

beforeAll(async () => {
    a = await project(`${TAG} A`);
    b = await project(`${TAG} B`);
    here = `${TAG}-HERE`;
    there = `${TAG}-THERE`;
    const hereId = await site(here, 'MPA');
    const thereId = await site(there);

    // Project A: one dive with a transect at HERE (34.00 N) and one at THERE (34.50 N).
    const a1 = await dive(a, '1');
    await track(a1, '2020-06-01T18:00:00Z', 60, 34.0, -120.0);
    await track(a1, '2020-06-01T19:00:00Z', 60, 34.5, -120.0);
    const aHere = await transect(a1, 'T1', hereId, '2020-06-01T18:00:00Z', '2020-06-01T18:00:59Z');
    const aThere = await transect(a1, 'T2', thereId, '2020-06-01T19:00:00Z', '2020-06-01T19:00:59Z');
    // Project B: another year at HERE.
    const b1 = await dive(b, '7');
    await track(b1, '2021-06-01T18:00:00Z', 60, 34.0, -120.0);
    const bHere = await transect(b1, 'T1', hereId, '2021-06-01T18:00:00Z', '2021-06-01T18:00:59Z');

    // Fish at 10 s (34.0010 N, 50 m) and 50 s (34.0050 N, 90 m) along each HERE transect, one on THERE.
    // The late one is a species of its own; THERE also has an invert of that species, counting 3.
    // Annie recorded the far fish on the observation itself; Bob is named only on early fish B's session.
    // A model found a star on THERE at 25 s (65 m) with Annie, who ran it, as its user.
    star = await species(`${TAG} star`);
    annie = await user(`${TAG} Annie`);
    bob = await user(`${TAG} Bob`);
    starModel = await model(`${TAG} star model`);
    await fish(a, aHere, '1', 'T1', '18:00:10', 'early fish A');
    await fish(a, aHere, '1', 'T1', '18:00:50', 'late fish A', { speciesId: star });
    await fish(b, bHere, '7', 'T1', '18:00:10', 'early fish B', { sessionUserId: bob });
    await fish(a, aThere, '1', 'T2', '19:00:10', 'far fish', { userId: annie });
    await fish(a, aThere, '1', 'T2', '19:00:20', 'far star', { type: 'Invert', speciesId: star, count: 3 });
    await fish(a, aThere, '1', 'T2', '19:00:25', 'model star', { type: 'Invert', userId: annie, modelId: starModel, confidence: 0.91 });
    // A habitat record on THERE: a type the star is never recorded in.
    await fish(a, aThere, '1', 'T2', '19:00:05', 'sand', { type: 'Habitat' });
});

afterAll(async () => {
    await q('DELETE FROM observations WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM sessions WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM projects WHERE project_id IN (:p)', { p: ids.projects });   // dives, transects, positions cascade
    await q('DELETE FROM sites WHERE id IN (:s)', { s: ids.sites });
    await q('DELETE FROM species WHERE id IN (:s)', { s: ids.species });
    await q('DELETE FROM ml_models WHERE id IN (:m)', { m: ids.models });
    await q('DELETE FROM users WHERE user_id IN (:u)', { u: ids.users });
});

describe('a site or a project opened on the Dive map', () => {
    test("a site gathers its transects from every project asked for, and nothing from another site", async () => {
        const res = await global.api.get(`/api/v2/position/transects/track?project=${a},${b}&site=${encodeURIComponent(here)}`);
        expect(res.status).toBe(200);
        expect(res.body.transects.map((t) => `${t.projectName.endsWith('A') ? 'A' : 'B'} ${t.diveNumber} ${t.label}`).sort())
            .toEqual(['A 1 T1', 'B 7 T1']);
        expect(res.body.features).toHaveLength(2);
        // Each drawn from its own dive's track: the 2021 transect's points are 2021's.
        const bLine = res.body.features.find((f) => f.properties.projectId === b);
        expect(bLine.properties.times.every((t) => t.startsWith('2021-06-01'))).toBe(true);
    });

    test('a project gives all its transects, wherever they are', async () => {
        const res = await global.api.get(`/api/v2/position/transects/track?project=${a}`);
        expect(res.status).toBe(200);
        expect(res.body.transects.map((t) => t.siteCode).sort()).toEqual([here, there].sort());
    });

    test('each transect says how many of its records name no video, so the map can mark it', async () => {
        const before = (await global.api.get(`/api/v2/position/transects/track?project=${a}`)).body.transects;
        const recorded = before.filter((t) => t.videoRecords > 0);
        expect(recorded.length).toBeGreaterThan(0);
        // The seeded records name no video, so every one is missing.
        for (const t of recorded) expect(t.videoMissing).toBe(t.videoRecords);

        const [one] = await q(`SELECT o.observation_id AS id FROM observations o JOIN sessions s ON s.session_id = o.session_id
                                WHERE s.transect_id = :id LIMIT 1`, { id: recorded[0].id });
        await q("UPDATE observations SET video_source = '20260101_000000_Fwd.mp4' WHERE observation_id = :id", { id: one.id });
        try {
            const after = (await global.api.get(`/api/v2/position/transects/track?project=${a}`)).body.transects;
            expect(after.find((t) => t.id === recorded[0].id).videoMissing).toBe(recorded[0].videoRecords - 1);
        } finally {
            await q('UPDATE observations SET video_source = NULL WHERE observation_id = :id', { id: one.id });
        }
    });

    test("a dive's seconds, for the data table: in time order, each with its transect and what was recorded then", async () => {
        const { transects } = (await global.api.get(`/api/v2/position/transects/track?project=${a}`)).body;
        const res = await global.api.get(`/api/v2/position/dives/${transects[0].diveId}/seconds`);
        expect(res.status).toBe(200);
        const { rows } = res.body;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.map((r) => r.second)).toEqual([...rows.map((r) => r.second)].sort((x, y) => x - y));
        // A recorded observation appears at its own second, on its transect.
        const placed = (await global.api.get(`/api/v2/position/dives/${transects[0].diveId}/observations`)).body
            .filter((o) => o.lat !== null && !(o.endUtc && /habitat/i.test(o.sessionType || '')));
        expect(placed.length).toBeGreaterThan(0);
        const o = placed[0];
        const row = rows.find((r) => r.second === Math.floor(new Date(o.observedUtc).getTime() / 1000) - 946684800);
        expect(row.records.map((r) => r.id)).toContain(o.observationId);
        expect(row.line).toBe(o.transect);
        expect((await global.api.get('/api/v2/position/dives/999999999/seconds')).status).toBe(404);

        // A note on the record shows at its second.
        await q("UPDATE observations SET note = 'two more behind the rock' WHERE observation_id = :id", { id: o.observationId });
        try {
            const again = (await global.api.get(`/api/v2/position/dives/${transects[0].diveId}/seconds`)).body.rows;
            const noted = again.find((r) => r.second === row.second);
            expect(noted.notes.join(' ')).toContain('two more behind the rock');
            expect(noted.records.find((r) => r.id === o.observationId).note).toBe('two more behind the rock');
        } finally {
            await q('UPDATE observations SET note = NULL WHERE observation_id = :id', { id: o.observationId });
        }

        // Stereo lengths: two on the record, and one a second later that matches no recorded fish.
        const [x] = await q('SELECT project_id FROM dives WHERE id = :d', { d: transects[0].diveId });
        const t = new Date(o.observedUtc).getTime();
        const sized = await q(`INSERT INTO stereo_sizes (project_id, observation_id, transect_id, observed_at, comname, length_cm, processor)
                               VALUES (:p, :o, :x, :t, 'sized fish', 31, 'a processor'), (:p, :o, :x, :t, 'sized fish', 27, 'a processor'),
                                      (:p, NULL, :x, :later, 'unmatched fish', 44, 'a processor') RETURNING id`,
            { p: x.project_id, o: o.observationId, x: o.transectId, t: new Date(t).toISOString(), later: new Date(t + 1000).toISOString() });
        try {
            const again = (await global.api.get(`/api/v2/position/dives/${transects[0].diveId}/seconds`)).body.rows;
            expect(again.find((r) => r.second === row.second).records.find((r) => r.id === o.observationId).sizes)
                .toEqual([{ cm: 31, by: 'a processor' }, { cm: 27, by: 'a processor' }]);
            expect(again.find((r) => r.second === row.second + 1).stereoOnly).toEqual([{ name: 'unmatched fish', cm: 44, by: 'a processor' }]);
            // The map's pop-up gets them from the dive's observations.
            const obs = (await global.api.get(`/api/v2/position/dives/${transects[0].diveId}/observations`)).body;
            expect(obs.find((r) => r.observationId === o.observationId).sizes.map((z) => Number(z.cm))).toEqual([31, 27]);
        } finally {
            await q('DELETE FROM stereo_sizes WHERE id IN (:ids)', { ids: sized.map((z) => z.id) });
        }
    });

    test('observations come from the transects in the box, and only those placed inside it', async () => {
        // A box around the first 30 seconds of HERE: the early fish of both years, not the late one, not THERE's.
        const bbox = '-120.001,33.9995,-119.999,34.0030';
        const res = await global.api.get(`/api/v2/position/transects/observations?project=${a},${b}&site=${encodeURIComponent(here)}&bbox=${bbox}`);
        expect(res.status).toBe(200);
        expect(res.body.map((o) => o.comname).sort()).toEqual(['early fish A', 'early fish B']);
        expect(res.body.every((o) => o.transectId && o.lat > 34.0 && o.lat < 34.003)).toBe(true);
        // The whole project, same box: THERE's fish is not in it.
        const all = await global.api.get(`/api/v2/position/transects/observations?project=${a}&bbox=${bbox}`);
        expect(all.body.map((o) => o.comname)).toEqual(['early fish A']);
    });

    test('a site no transect is at, or a project list or box that is not one, is refused', async () => {
        expect((await global.api.get(`/api/v2/position/transects/track?project=${a}&site=nowhere-${TAG}`)).status).toBe(404);
        expect((await global.api.get('/api/v2/position/transects/track')).status).toBe(400);
        expect((await global.api.get(`/api/v2/position/transects/track?project=${a},x`)).status).toBe(400);
        expect((await global.api.get(`/api/v2/position/transects/observations?project=${a}`)).status).toBe(400);
        expect((await global.api.get(`/api/v2/position/transects/observations?project=${a}&bbox=-121,33,-118,35`)).status).toBe(400);
    });
});

describe("the Dive map's query", () => {
    const track = (params) => global.api.get(`/api/v2/position/transects/track?project=${a},${b}&${params}`);
    const label = (t) => `${t.projectName.endsWith('A') ? 'A' : 'B'} ${t.label}`;

    test('a species keeps only the transects it was seen on, and says how many it was there', async () => {
        const res = await track(`species=${star}`);
        expect(res.status).toBe(200);
        expect(res.body.transects.map((t) => [label(t), t.hits, t.individuals]).sort())
            .toEqual([['A T1', 1, 1], ['A T2', 1, 3]]);
        expect(res.body.features.map((f) => f.properties.hits).sort()).toEqual([1, 1]);
    });

    test('a record with no count counts as one, not none', async () => {
        const before = (await track(`species=${star}`)).body.transects.find((t) => label(t) === 'A T1');
        const [one] = await q(`SELECT o.observation_id AS id FROM observations o JOIN sessions s ON s.session_id = o.session_id
                                WHERE s.transect_id = :id AND o.species_id = :star LIMIT 1`, { id: before.id, star });
        await q('UPDATE observations SET count = NULL WHERE observation_id = :id', { id: one.id });
        try {
            const after = (await track(`species=${star}`)).body.transects.find((t) => label(t) === 'A T1');
            expect([after.hits, after.individuals]).toEqual([1, 1]);
        } finally {
            await q('UPDATE observations SET count = 1 WHERE observation_id = :id', { id: one.id });
        }
    });

    test('a type, a designation and a date narrow it further', async () => {
        expect((await track(`species=${star}&type=Invert`)).body.transects.map(label)).toEqual(['A T2']);
        expect((await track('designation=MPA')).body.transects.map(label).sort()).toEqual(['A T1', 'B T1']);
        expect((await track('designation=none')).body.transects.map(label)).toEqual(['A T2']);
        expect((await track('from=2021-01-01')).body.transects.map(label)).toEqual(['B T1']);
        expect((await track('to=2020-06-01')).body.transects.map(label).sort()).toEqual(['A T1', 'A T2']);
        // Without a filter on observations, every transect stays, with all of its observations counted.
        expect((await track('designation=MPA')).body.transects.map((t) => t.hits).sort()).toEqual([1, 2]);
    });

    test('a species with a type it is not recorded in shows both: the whole type, and the species', async () => {
        // Habitat and a fish: the habitat ranges with the fish on top, not habitat records that are fish.
        const both = await track(`species=${star}&type=Habitat`);
        expect(both.status).toBe(200);
        expect(both.body.transects.map((t) => [label(t), t.hits]).sort()).toEqual([['A T1', 1], ['A T2', 2]]);
        // Ticking a type the species is in as well narrows that one, and leaves the habitat whole.
        expect((await track(`species=${star}&type=Habitat,Invert`)).body.transects.map((t) => [label(t), t.hits]).sort())
            .toEqual([['A T2', 2]]);
        expect((await track('type=Habitat')).body.transects.map((t) => [label(t), t.hits])).toEqual([['A T2', 1]]);
    });

    test("a depth is the ROV's at the observation's second", async () => {
        // Each track runs from 40 m, a metre deeper a second: 50 m at 10 s, 60 m at 20 s, 90 m at 50 s.
        const deep = await track('minDepth=70');
        expect(deep.body.transects.map((t) => [label(t), t.hits])).toEqual([['A T1', 1]]);
        const shallow = await track('maxDepth=55&type=Fish');
        expect(shallow.body.transects.map((t) => [label(t), t.hits]).sort()).toEqual([['A T1', 1], ['A T2', 1], ['B T1', 1]]);
    });

    test('the observations in view are only the ones that match', async () => {
        const bbox = '-120.001,33.9995,-119.999,34.0060';
        const res = await global.api.get(`/api/v2/position/transects/observations?project=${a},${b}&bbox=${bbox}&minDepth=70`);
        expect(res.status).toBe(200);
        expect(res.body.map((o) => o.comname)).toEqual(['late fish A']);
        const fish = await global.api.get(`/api/v2/position/transects/observations?project=${a},${b}&bbox=${bbox}&species=${star}`);
        expect(fish.body.map((o) => o.comname)).toEqual(['late fish A']);
    });

    test('only records with a stereo size, when asked', async () => {
        const [late] = await q(`SELECT o.observation_id AS id, o.project_id AS p FROM observations o JOIN sessions s ON s.session_id = o.session_id
                                 JOIN transects x ON x.id = s.transect_id JOIN dives d ON d.id = x.dive_id
                                WHERE o.comname = 'late fish A' AND d.project_id IN (:ids)`, { ids: [a, b] });
        const [z] = await q(`INSERT INTO stereo_sizes (project_id, observation_id, comname, length_cm) VALUES (:p, :id, 'late fish A', 40) RETURNING id`,
            { p: late.p, id: late.id });
        try {
            expect((await track('sized=1')).body.transects.map((t) => [label(t), t.hits])).toEqual([['A T1', 1]]);
            const bbox = '-120.001,33.9995,-119.999,34.0060';
            const obs = await global.api.get(`/api/v2/position/transects/observations?project=${a},${b}&bbox=${bbox}&sized=1`);
            expect(obs.body.map((o) => o.comname)).toEqual(['late fish A']);
            // Not asked, nothing changes.
            expect((await track('sized=0')).body.transects.length).toBe((await track('')).body.transects.length);
        } finally {
            await q('DELETE FROM stereo_sizes WHERE id = :id', { id: z.id });
        }
    });

    test('only records with video, when asked', async () => {
        const [late] = await q(`SELECT o.observation_id AS id FROM observations o JOIN sessions s ON s.session_id = o.session_id
                                 JOIN transects x ON x.id = s.transect_id JOIN dives d ON d.id = x.dive_id
                                WHERE o.comname = 'late fish A' AND d.project_id IN (:ids)`, { ids: [a, b] });
        await q("UPDATE observations SET video_source = '20260101_000000_Fwd.mp4' WHERE observation_id = :id", { id: late.id });
        try {
            expect((await track('video=1')).body.transects.map((t) => [label(t), t.hits])).toEqual([['A T1', 1]]);
            const bbox = '-120.001,33.9995,-119.999,34.0060';
            const obs = await global.api.get(`/api/v2/position/transects/observations?project=${a},${b}&bbox=${bbox}&video=1`);
            expect(obs.body.map((o) => o.comname)).toEqual(['late fish A']);
        } finally {
            await q('UPDATE observations SET video_source = NULL WHERE observation_id = :id', { id: late.id });
        }
    });

    test('a model keeps only what it found, and says so on each observation', async () => {
        const res = await track(`model=${starModel}`);
        expect(res.status).toBe(200);
        expect(res.body.transects.map((t) => [label(t), t.hits])).toEqual([['A T2', 1]]);
        const bbox = '-120.001,34.4995,-119.999,34.5060';
        const obs = await global.api.get(`/api/v2/position/transects/observations?project=${a}&bbox=${bbox}&model=${starModel}`);
        expect(obs.body.map((o) => [o.comname, o.modelId, o.modelName, o.confidence]))
            .toEqual([['model star', starModel, `${TAG} star model`, expect.closeTo(0.91, 5)]]);
    });

    test("a person is the observation's user, or its session's when it names none", async () => {
        // Annie's own observation and the model's find she ran; Bob only through a session.
        expect((await track(`user=${annie}`)).body.transects.map((t) => [label(t), t.hits])).toEqual([['A T2', 2]]);
        expect((await track(`user=${bob}`)).body.transects.map((t) => [label(t), t.hits])).toEqual([['B T1', 1]]);
        expect((await track(`user=${annie}&model=${starModel}`)).body.transects.map((t) => t.hits)).toEqual([1]);
        const obs = await global.api.get(`/api/v2/position/transects/observations?project=${b}&bbox=-120.001,33.9995,-119.999,34.0030`);
        expect(obs.body.map((o) => [o.comname, o.userId, o.recordedBy, o.modelId])).toEqual([['early fish B', bob, `${TAG} Bob`, null]]);
    });

    test('nothing matching is a 404, and a filter that is not one is a 400', async () => {
        expect((await track('from=2030-01-01')).status).toBe(404);
        for (const bad of ['species=x', 'model=x', 'user=0', 'designation=maybe', 'from=2020-13-45', 'from=yesterday', 'minDepth=-5', 'maxDepth=deep']) {
            expect([bad, (await track(bad)).status]).toEqual([bad, 400]);
        }
    });

    test('the panel is offered the types, species, sites, models and people on transects', async () => {
        const res = await global.api.get('/api/v2/position/query/options');
        expect(res.status).toBe(200);
        expect(res.body.species.find((s) => s.id === star)).toMatchObject({ comname: `${TAG} star`, observations: 2 });
        expect(res.body.sites.find((s) => s.code === here)).toMatchObject({ designation: 'MPA', transects: 2 });
        expect(res.body.types.map((t) => t.type)).toEqual(expect.arrayContaining(['Fish', 'Invert']));
        expect(res.body.models.find((m) => m.id === starModel)).toMatchObject({ name: `${TAG} star model`, observations: 1 });
        expect(res.body.people.find((p) => p.id === annie)).toMatchObject({ name: `${TAG} Annie`, observations: 2 });
        expect(res.body.people.find((p) => p.id === bob)).toMatchObject({ name: `${TAG} Bob`, observations: 1 });
    });
});

describe('a record made just before its line starts (#418)', () => {
    // A Rock stretch began at 23:35:28 on a line starting 23:35:29. It was dated the next day,
    // where there is no position, and was missing from the map (Isaac, 2026-12-30).
    test('is the same day, placed, with its end', async () => {
        const p = await project(`${TAG} early`);
        const d = await dive(p, '126');
        await track(d, '2021-06-22T23:35:20Z', 90, 40.0, -124.0);
        const x = await transect(d, '2', null, '2021-06-22T23:35:29Z', '2021-06-22T23:36:49Z');
        const [se] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, "createdAt", "updatedAt")
                              VALUES (:p, '126', '2', '126_2', 'Habitat', :x, NOW(), NOW()) RETURNING session_id`, { p, x });
        await q(`INSERT INTO observations (project_id, session_id, tc, etc, comname, "obsID", "createdAt", "updatedAt")
                 VALUES (:p, :s, '23:35:28', '23:36:37', 'Rock', 0, NOW(), NOW())`, { p, s: se.session_id });
        const [rock] = (await global.api.get(`/api/v2/position/dives/${d}/observations`)).body;
        expect(rock).toMatchObject({ comname: 'Rock', observedUtc: '2021-06-22T23:35:28.000Z', endUtc: '2021-06-22T23:36:37.000Z' });
        expect(rock.lat).not.toBeNull();
        expect(rock.endLat).not.toBeNull();
    });
});
