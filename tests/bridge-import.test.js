/**
 * Importing a MARE Bridge project file (MarineAppliedResearch/MARP#39).
 *
 * Each test makes its own project file, in the layout Bridge's first practice dive came in, with
 * made-up data, and removes what it put in the database.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

// Where the uploaded copies go: a folder of this test's own.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-store-'));
process.env.POSITIONAL_STORAGE_DIR = STORE;
process.env.MARP_FILES_BUILT_IN = 'no';

const db = require('../model');
const service = require('../service/positional.service');
const { readBridgeFile } = require('../service/bridge-file');

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
const T0 = Date.UTC(2031, 2, 4, 10, 0, 0, 250);
const at = (s) => new Date(T0 + s * 1000).toISOString();

/** A project file: one 60-second dive with one line, a confirmed gap, an unconfirmed one and a cancelled entry. */
function bridgeFile(uid, { change = () => {} } = {}) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-')), 'p.mare');
    const d = new DatabaseSync(file);
    d.exec('BEGIN'); // one write to disk, not one for every row
    d.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, simulated INTEGER, format TEXT);
        CREATE TABLE sites(id TEXT PRIMARY KEY, project_id TEXT, name TEXT, datum TEXT);
        CREATE TABLE vehicles(id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE vehicle_versions(id TEXT PRIMARY KEY, vehicle_id TEXT, config_json TEXT);
        CREATE TABLE cameras(id TEXT PRIMARY KEY, vehicle_version_id TEXT, role TEXT, tilt_deg REAL);
        CREATE TABLE channels(id TEXT PRIMARY KEY, instrument_id TEXT, unit TEXT);
        CREATE TABLE dives(id TEXT PRIMARY KEY, site_id TEXT, vehicle_version_id TEXT, start_utc TEXT, end_utc TEXT);
        CREATE TABLE transects(id TEXT PRIMARY KEY, dive_id TEXT, start_utc TEXT, end_utc TEXT);
        CREATE TABLE transect_segments(id TEXT PRIMARY KEY, transect_id TEXT, start_utc TEXT, end_utc TEXT, on_transect INTEGER, reason TEXT);
        CREATE TABLE events(id TEXT PRIMARY KEY, dive_id TEXT, time_utc TEXT, kind TEXT, note TEXT, transect_id TEXT, camera_id TEXT, cancels TEXT, actor TEXT);
        CREATE TABLE readings(dive_id TEXT, channel_id TEXT, time_utc TEXT, value REAL, quality TEXT, PRIMARY KEY(dive_id, channel_id, time_utc)) WITHOUT ROWID;
        CREATE TABLE video_gaps(id TEXT PRIMARY KEY, dive_id TEXT, camera_id TEXT, start_utc TEXT, end_utc TEXT, confirmed INTEGER);
        CREATE TABLE files(id TEXT PRIMARY KEY, dive_id TEXT, path TEXT, kind TEXT, bytes INTEGER, sha256 TEXT, camera_id TEXT);
        CREATE TABLE video_times(file_id TEXT, frame_index INTEGER, pts_ms INTEGER, time_utc TEXT);`);
    const add = (table, ...rows) => { for (const r of rows) d.prepare(`INSERT INTO ${table} VALUES (${r.map(() => '?').join(',')})`).run(...r); };
    const [dive, line] = [`${uid}-D`, `${uid}-D-L1`];
    add('projects', [uid, 'Made-up survey', 1, 'test/1']);
    add('vehicles', ['rov', `Test ROV ${uid}`]);
    add('vehicle_versions', ['rov-1', 'rov', null]);
    add('cameras', ['forward', 'rov-1', 'survey', -20], ['rear', 'rov-1', 'secondary', -10]);
    add('channels', ['depth', 'p', 'm'], ['heading', 'c', 'deg'], ['conductivity', 'ctd', 'mS/cm'], ['forward_range', 's', 'm'], ['latitude', 'u', 'deg'], ['longitude', 'u', 'deg'],
        ['boat_latitude', 'g', 'deg'], ['boat_longitude', 'g', 'deg'], ['motor_1', 'm', 'N'], ['temperature', 'ctd', 'deg F']);
    add('dives', [dive, null, 'rov-1', at(0), at(60)]);
    add('transects', [line, dive, at(10), at(50)]);
    add('transect_segments', [`${line}-S0`, line, at(10), at(20), 1, null], [`${line}-S1`, line, at(20), at(23), 0, 'No video'], [`${line}-S2`, line, at(23), at(50), 1, null]);
    add('events', ['E1', dive, at(15), 'crew_note', 'A fish', line, 'forward', null, 'crew'], ['E2', dive, at(16), 'marine_debris', 'Wrong button', line, null, null, 'crew'],
        ['E3', dive, at(17), 'cancel', null, line, null, 'E2', 'crew']);
    add('video_gaps', ['G1', dive, 'forward', at(20), at(23), 1], ['G2', dive, 'forward', at(40), at(42), 0], ['G3', dive, 'rear', at(30), at(31), 0]);
    add('files', ['V1', dive, `video/${uid}_20310304_100000_forward.webm`, 'video', 1, null, 'forward'], ['V2', dive, `${uid}_20310304_100000_rear.webm`, 'video', 1, null, 'rear']);
    add('video_times', ['V1', 0, 0, at(0)], ['V1', 50, 10000, at(10)], ['V2', 0, 0, at(0)], ['V2', 50, 10000, at(12)]);
    for (let s = 0; s <= 60; s++) {
        add('readings', [dive, 'depth', at(s), 20 + s / 100, 'ok'], [dive, 'heading', at(s), 0, 'ok'], [dive, 'conductivity', at(s), 38, 'ok'], [dive, 'forward_range', at(s), 2, 'ok'],
            [dive, 'motor_1', at(s), 12.5, 'ok'], [dive, 'temperature', at(s), 50, 'ok'], [dive, 'boat_latitude', at(s), 40, 'ok'], [dive, 'boat_longitude', at(s), -124.2, 'ok']);
        if (s < 30 || s > 33) add('readings', [dive, 'latitude', at(s), 40 + s * 0.000005, 'ok'], [dive, 'longitude', at(s), -124.2, 'ok']);
    }
    change(d, { dive, line, add });
    d.exec('COMMIT');
    d.close();
    const buffer = fs.readFileSync(file);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    return buffer;
}

let uid; let projectId;
beforeEach(async () => {
    uid = `t${crypto.randomBytes(5).toString('hex')}`;
    [{ id: projectId }] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id AS id`, { name: `bridge-import test ${uid}` });
});
afterEach(async () => {
    await db.sequelize.query('DELETE FROM projects WHERE project_id = :projectId', { replacements: { projectId } });
    await db.sequelize.query('DELETE FROM videos WHERE video_source LIKE :v', { replacements: { v: `${uid}%` } });
    await db.sequelize.query('DELETE FROM vehicles WHERE name = :n', { replacements: { n: `Test ROV ${uid}` } });
});
afterAll(() => fs.rmSync(STORE, { recursive: true, force: true }));

const upload = (buffer, name = 'p.mare') => service.addFile(projectId, { name, buffer }, null);

test('one file sets the cruise up: ROV, zone, dive, line, off-transect stretch, log, gaps and readings', async () => {
    const r = await upload(bridgeFile(uid));
    expect(r.kind).toBe('bridge');
    expect(r.imported).toMatchObject({ dives: 1, lines: 1, off: 1, events: 3, gaps: 3, simulated: true });
    const o = await service.overview(projectId);
    expect(o.setup).toMatchObject({ vehicle: `Test ROV ${uid}`, utmZone: 10 });
    expect(o.dives.map((d) => [d.dive, d.start.toISOString(), d.end.toISOString()])).toEqual([['1', at(0), at(60)]]);
    expect(o.lines.map((l) => [l.line, l.start.toISOString(), l.end.toISOString()])).toEqual([['L1', at(10), at(50)]]);
    expect(o.stops.map((s) => [s.type, s.start.toISOString(), s.end.toISOString(), s.notes])).toEqual([['off', at(20), at(23), 'No video']]);
    expect(o.files[0].readAt).not.toBeNull();
});

test("readings: MARP's units, degrees kept beside the metres, and channels MARP has no column for kept by name", async () => {
    const r = await upload(bridgeFile(uid));
    const [s] = await q("SELECT * FROM raw_readings WHERE raw_file_id = :id AND reading_kind = 'sensors' ORDER BY line_number LIMIT 1", { id: r.id });
    expect(s.stamped_at.toISOString()).toBe(at(0));
    expect(s).toMatchObject({ dive: '1', depth_m: 20, conductivity: 38000, temperature: null });
    // A temperature in Fahrenheit is not one MARP knows: kept, said, and never used as Celsius.
    expect(s.other).toEqual({ motor_1: 12.5, temperature: 50 });
    expect(r.imported.notes.join(' ')).toMatch(/temperature is in deg F/);
    const fixes = await q("SELECT * FROM raw_readings WHERE raw_file_id = :id AND reading_kind = 'position' ORDER BY line_number", { id: r.id });
    expect(fixes).toHaveLength(61);
    expect(fixes[0].other).toMatchObject({ latitude: 40, longitude: -124.2 });
    expect(fixes[10].y - fixes[0].y).toBeCloseTo(0.00005 * 111030, 1);
    // A second with no tracking fix has no position, rather than the one before.
    expect(fixes[31].x).toBeNull();
    expect(fixes[31].ship_x).not.toBeNull();
});

test('the dive is processed from it, and only the confirmed gap is off transect', async () => {
    await upload(bridgeFile(uid));
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    await service.processDive(id);
    const view = await service.cleaningView(id);
    expect(view.source).toBe('bridge');
    expect(view.track.length).toBe(60);
    expect(view.segments.map((g) => [g.type, g.notes])).toEqual([['off', 'No video']]);
    const gaps = view.places.list.filter((p) => p.kind === 'gap');
    // Half open: 40.25 to 42.25 is the seconds 40 to 42.
    expect(gaps.map((g) => [g.line, g.seconds, g.words])).toEqual([['L1', 3, 'no video, not confirmed']]);
    expect(view.events.filter((e) => e.cancelled).map((e) => e.note)).toEqual(['Wrong button']);
    const { findings } = await service.qa(id);
    expect(findings.find((f) => f.check === 'video gaps')).toMatchObject({ status: 'warning', line: 'L1', data: { unconfirmed: 1, confirmed: 1 } });
    // No constants are invented for an ROV MARP has never seen.
    expect(findings.find((f) => f.check === 'screen widths')).toMatchObject({ status: 'warning' });
});

test('a video takes its start from the file; one whose times drift is left without a clock', async () => {
    const r = await upload(bridgeFile(uid));
    const videos = await q('SELECT video_source, recorded_start, start_source FROM videos WHERE video_source LIKE :v', { v: `${uid}%` });
    expect(videos.map((v) => [v.video_source, v.recorded_start.toISOString(), v.start_source])).toEqual([[`${uid}_20310304_100000_forward.webm`, at(0), 'synced']]);
    expect(r.imported.notes.join(' ')).toMatch(/rear\.webm: its times drift by 2000 ms/);
});

test('a later copy updates what is here, adds what is new, and never duplicates', async () => {
    await upload(bridgeFile(uid));
    await upload(bridgeFile(uid, { change: (d, { dive, line, add }) => {
        d.prepare('UPDATE transects SET end_utc = ? WHERE id = ?').run(at(52), line);
        d.exec(`DELETE FROM transect_segments WHERE on_transect = 0`);
        add('dives', [`${uid}-D2`, null, 'rov-1', at(100), at(110)]);
        for (let s = 100; s <= 110; s++) add('readings', [`${uid}-D2`, 'latitude', at(s), 40 + s * 0.000005, 'ok'], [`${uid}-D2`, 'longitude', at(s), -124.2, 'ok']);
        void dive;
    } }), 'later.mare');
    const o = await service.overview(projectId);
    expect(o.dives.map((d) => d.dive)).toEqual(['1', '2']);
    expect(o.lines.map((l) => l.end.toISOString())).toEqual([at(52)]);
    expect(o.stops).toEqual([]);
    const counts = await q(`SELECT f.file_name AS name, COUNT(r.*)::int AS n FROM raw_files f LEFT JOIN raw_readings r ON r.raw_file_id = f.id WHERE f.project_id = :projectId GROUP BY 1 ORDER BY 1`, { projectId });
    // Both files are kept; the dive's readings are only the later one's.
    expect(counts.map((c) => [c.name, c.n > 0])).toEqual([['later.mare', true], ['p.mare', false]]);
    const [{ id }] = await q("SELECT id FROM dives WHERE project_id = :projectId AND dive_number = '1'", { projectId });
    expect((await service.eventsOfDive(id)).length).toBe(3);
});

test("a line changed in MARP since the last import keeps MARP's times, and the import says so", async () => {
    await upload(bridgeFile(uid));
    await db.sequelize.query('UPDATE transects SET start_utc = :s WHERE dive_id IN (SELECT id FROM dives WHERE project_id = :projectId)', { replacements: { s: at(12), projectId } });
    const change = (d, { line }) => d.prepare('UPDATE transects SET end_utc = ? WHERE id = ?').run(at(52), line);
    const r = await upload(bridgeFile(uid, { change }), 'later.mare');
    const o = await service.overview(projectId);
    expect(o.lines.map((l) => [l.start.toISOString(), l.end.toISOString()])).toEqual([[at(12), at(50)]]);
    expect(r.imported.notes.join(' ')).toMatch(/left as they are here: line L1 of dive 1/);
});

test('another project, or a cruise with dives of its own, is refused and nothing is saved', async () => {
    await upload(bridgeFile(uid));
    await expect(upload(bridgeFile(`${uid}x`), 'other.mare')).rejects.toThrow(/already holds the Bridge project/);
    expect((await service.overview(projectId)).files.map((f) => f.name)).toEqual(['p.mare']);

    const [{ id }] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id AS id`, { name: `bridge-import test ${uid} own` });
    try {
        await q("INSERT INTO dives (project_id, dive_number) VALUES (:id, '7') RETURNING id", { id });
        await expect(service.addFile(id, { name: 'p.mare', buffer: bridgeFile(uid) }, null)).rejects.toThrow(/did not come from Bridge/);
    } finally { await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', { replacements: { id } }); }
});

describe('a file that is not a project file is refused in plain words', () => {
    test('a station log', () => {
        const buffer = bridgeFile(uid, { change: (d) => d.exec('CREATE TABLE dive(id TEXT); CREATE TABLE samples(id TEXT); DROP TABLE projects') });
        expect(() => readBridgeFile(buffer)).toThrow(/station log, not a project file/);
    });
    test('another database', () => expect(() => readBridgeFile(bridgeFile(uid, { change: (d) => d.exec('DROP TABLE readings') }))).toThrow(/no "readings" table/));
    test('a file cut short', () => expect(() => readBridgeFile(bridgeFile(uid).subarray(0, 9000))).toThrow(/damaged/));
    test('a time that does not say it is UTC', () => {
        const change = (d) => d.exec("UPDATE dives SET start_utc = '2031-03-04 10:00:00'");
        expect(() => readBridgeFile(bridgeFile(uid, { change }))).toThrow(/not UTC/);
    });
});
