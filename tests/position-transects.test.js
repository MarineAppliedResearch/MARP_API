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
 * - a bad project list or box is a 400, not an unbounded query.
 */

'use strict';

const db = require('../model');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const TAG = `pos-transects-${Date.now()}`;
const ids = { projects: [], sites: [], dives: [] };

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

async function site(code) {
    const [s] = await q('INSERT INTO sites (code) VALUES (:code) RETURNING id', { code });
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

/** A session on a transect with one fish at `tc`. */
async function fish(projectId, transectId, dive, line, tc, comname) {
    const [s] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, "createdAt", "updatedAt")
                          VALUES (:projectId, :dive, :line, :lineId, 'Fish', :transectId, NOW(), NOW()) RETURNING session_id`,
        { projectId, dive, line, lineId: `${dive}_${line}`, transectId });
    await q(`INSERT INTO observations (project_id, session_id, tc, comname, count, "obsID", "createdAt", "updatedAt")
             VALUES (:projectId, :session, :tc, :comname, 1, 0, NOW(), NOW())`,
        { projectId, session: s.session_id, tc, comname });
}

let a, b, here, there;

beforeAll(async () => {
    a = await project(`${TAG} A`);
    b = await project(`${TAG} B`);
    here = `${TAG}-HERE`;
    there = `${TAG}-THERE`;
    const hereId = await site(here);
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

    // Fish at 10 s (34.0010 N) and 50 s (34.0050 N) along each HERE transect, one on THERE.
    await fish(a, aHere, '1', 'T1', '18:00:10', 'early fish A');
    await fish(a, aHere, '1', 'T1', '18:00:50', 'late fish A');
    await fish(b, bHere, '7', 'T1', '18:00:10', 'early fish B');
    await fish(a, aThere, '1', 'T2', '19:00:10', 'far fish');
});

afterAll(async () => {
    await q('DELETE FROM observations WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM sessions WHERE project_id IN (:p)', { p: ids.projects });
    await q('DELETE FROM projects WHERE project_id IN (:p)', { p: ids.projects });   // dives, transects, positions cascade
    await q('DELETE FROM sites WHERE id IN (:s)', { s: ids.sites });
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
