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
const diveLog = require('../service/dive-log.service');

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
    await db.sequelize.query('DELETE FROM observations WHERE project_id = :projectId', { replacements: { projectId } });
    await db.sequelize.query('DELETE FROM sessions WHERE project_id = :projectId', { replacements: { projectId } });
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

/** The fuller layout MARP asks for: names, sensors that describe themselves, counts, crew and quality. */
const described = (d, { dive, line, add }) => {
    d.exec(`ALTER TABLE projects ADD COLUMN vessel TEXT; UPDATE projects SET vessel = 'Test Boat';
        ALTER TABLE dives ADD COLUMN number TEXT; UPDATE dives SET number = '12';
        ALTER TABLE transects ADD COLUMN name TEXT; UPDATE transects SET name = '450';
        ALTER TABLE transect_segments ADD COLUMN type TEXT; UPDATE transect_segments SET type = 'pull' WHERE on_transect = 0;
        CREATE TABLE crew(dive_id TEXT, name TEXT, role TEXT);
        CREATE TABLE channel_counts(dive_id TEXT, channel_id TEXT, received INTEGER, longest_gap_s REAL);
        CREATE TABLE sensor_descriptions(channel_id TEXT, effective_from_utc TEXT, name TEXT, measures TEXT, positive TEXT, value_kind TEXT, sensor_min REAL, sensor_max REAL,
            expected_min REAL, expected_max REAL, expected_rate_hz REAL, max_gap_s REAL, blank_means TEXT, serial TEXT, calibrated_on TEXT, marp_reading TEXT);`);
    add('crew', [dive, 'A. Person', 'Pilot'], [dive, 'B. Person', 'Navigator']);
    add('channel_counts', [dive, 'motor_1', 600, 0.1], [dive, 'depth', 120, 20]);
    const say = (id, name, reading, [lo, hi] = [null, null], rate = 10) => add('sensor_descriptions', [id, null, name, null, null, 'number', null, null, lo, hi, rate, 1, 'failed', 'S1', '2031-01-02', reading]);
    say('depth', 'Depth', 'depth_m', [0, 500]); say('conductivity', 'Conductivity', 'conductivity', [39, 60]); say('latitude', 'Latitude', 'latitude', undefined, 1); say('longitude', 'Longitude', 'longitude', undefined, 1);
    say('motor_1', 'Motor 1 thrust', null, [-100, 10]);
    d.prepare("UPDATE readings SET quality = 'suspect' WHERE channel_id = 'motor_1' AND time_utc = ?").run(at(5));
    void line;
};

test('names, crew, vessel and the kind of off-transect time come from the file', async () => {
    await upload(bridgeFile(uid, { change: described }));
    const o = await service.overview(projectId);
    expect(o.dives.map((d) => [d.dive, d.crew])).toEqual([['12', 'B. Person (Navigator), A. Person (Pilot)']]);
    expect(o.lines.map((l) => l.line)).toEqual(['450']);
    expect(o.stops.map((x) => x.type)).toEqual(['pull']);
    expect((await q('SELECT vessel FROM projects WHERE project_id = :projectId', { projectId }))[0].vessel).toBe('Test Boat');
});

test('a sensor MARP has never seen is processed, searchable and checked by its own description', async () => {
    await upload(bridgeFile(uid, { change: described }));
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    await service.processDive(id);
    const rows = await q('SELECT other, depth_m FROM position_samples WHERE dive_id = :id ORDER BY recorded_at', { id });
    expect(rows[5].other.motor_1).toBeCloseTo(12.5);
    expect(rows[5].depth_m).toBeCloseTo(20.06, 1);
    const { findings } = await service.qa(id);
    const said = findings.filter((f) => f.check === 'sensors').map((f) => f.message).join(' | ');
    expect(said).toMatch(/Motor 1 thrust: read 12\.5 to 12\.5 N; -100 to 10 is expected/);
    expect(said).toMatch(/Depth: 2 readings a second; 10 expected; silent for up to 20 s/);
    expect(said).toMatch(/no description/);
    // The range the sensor expects replaces MARP's starting one, in MARP's unit: 39 mS/cm is 39 000.
    expect(findings.find((f) => f.check === 'conductivity range')).toMatchObject({ status: 'warning', message: expect.stringMatching(/outside 39000 to 60000/) });
    const view = await service.queriesView(projectId);
    expect(view.tables.sensors.fields).toContainEqual(['sensor:motor_1', 'Motor 1 thrust (N)']);
    const found = await service.runQuery(projectId, { query: { table: 'seconds', fields: [{ column: 'sensor:motor_1', show: true, criteria: '> 12' }] } });
    expect(found.total).toBe(rows.length);
    // A range changed for the cruise wins.
    await service.addSetting(projectId, { key: 'sensor:motor_1:Max', value: 20, reason: 'bigger motor' }, null);
    expect((await service.qa(id)).findings.filter((f) => f.data?.key === 'motor_1' && f.status === 'warning')).toEqual([]);
    const detail = await service.secondDetail(id, view && (await service.cleaningView(id)).track[4].second);
    expect(detail.processed['Motor 1 thrust (N)']).toBeCloseTo(12.5);
    expect(detail.sensors.some((r) => r.quality?.motor_1 === 'suspect')).toBe(true);
});

test('screen width constants come from the file, give widths and areas, and never replace MARP\'s own', async () => {
    const widths = (mid, bottom) => (d) => d.exec(`ALTER TABLE vehicle_versions ADD COLUMN width_midscreen REAL; ALTER TABLE vehicle_versions ADD COLUMN width_bottomscreen REAL;
        UPDATE vehicle_versions SET width_midscreen = ${mid}, width_bottomscreen = ${bottom}`);
    // None given: said, and nothing made up.
    const without = await upload(bridgeFile(uid));
    expect(without.imported.notes.join(' ')).toMatch(/no screen width constants, so widths and areas stay blank/);
    await upload(bridgeFile(uid, { change: widths(1.1, 0.7) }), 'later.mare');
    const held = () => q('SELECT vv.name, vv.width_midscreen AS mid, vv.width_bottomscreen AS bottom FROM vehicle_versions vv JOIN vehicles v ON v.id = vv.vehicle_id WHERE v.name = :n', { n: `Test ROV ${uid}` });
    expect(await held()).toEqual([{ name: 'rov-1', mid: 1.1, bottom: 0.7 }]);
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    await service.processDive(id);
    expect((await service.qa(id)).findings.some((f) => f.check === 'screen widths')).toBe(false);
    const r = await upload(bridgeFile(uid, { change: widths(1.3, 0.8) }), 'third.mare');
    expect(await held()).toEqual([{ name: 'rov-1', mid: 1.1, bottom: 0.7 }]);
    expect(r.imported.notes.join(' ')).toMatch(/the file says 1\.3 and 0\.8; MARP keeps its own, 1\.1 and 0\.7/);
});

test('how the dive was recorded is kept, and a full-rate log it lists is kept with it', async () => {
    const log = Buffer.from('{"made":"up"}\n');
    const sha = crypto.createHash('sha256').update(log).digest('hex');
    const change = (d, x) => { described(d, x); x.add('files', ['R1', x.dive, 'readings.ndjson', 'full_rate', log.length, sha, null]); };
    await upload(bridgeFile(uid, { change }));
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    const before = await service.diveSetup(id);
    expect(before.cameras.map((c) => c.id)).toEqual(['forward', 'rear']);
    expect(before.videos[0]).toMatchObject({ camera: 'forward', uncertaintyMs: null, driftMs: 0, checks: 2 });
    expect(before.logs).toEqual([{ name: 'readings.ndjson', bytes: log.length, sha256: sha, kept: false }]);
    expect(await upload(log, 'readings.ndjson')).toMatchObject({ kind: 'bridge_log' });
    expect((await service.diveSetup(id)).logs[0].kept).toBe(true);
    await expect(upload(Buffer.from('something else'), 'other.ndjson')).rejects.toThrow(/left out/);
});

test('a cruise can be started from the file, and the same project goes back to it', async () => {
    const change = (d) => d.prepare('UPDATE projects SET name = ?').run(`bridge-import test ${uid} named`);
    const a = await service.startFromBridge({ name: 'p.mare', buffer: bridgeFile(uid, { change }) }, null);
    try {
        expect(a).toMatchObject({ created: true, kind: 'bridge' });
        const later = (d, x) => { change(d); x.add('events', ['E9', x.dive, at(18), 'crew_note', 'More', x.line, null, null, 'crew']); };
        const b = await service.startFromBridge({ name: 'later.mare', buffer: bridgeFile(uid, { change: later }) }, null);
        expect(b).toMatchObject({ created: false, projectId: a.projectId });
    } finally { await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', { replacements: { id: a.projectId } }); }
});

test('a note is corrected in MARP without losing the original, and a later file does not undo it', async () => {
    await upload(bridgeFile(uid));
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    const fish = (await diveLog.logOfDive(id)).find((e) => e.note === 'A fish');
    const fixed = await diveLog.edit(id, fish.id, { note: 'A lingcod', second: fish.second + 2 }, null);
    expect(fixed).toMatchObject({ note: 'A lingcod', second: fish.second + 2, original: { note: 'A fish', second: fish.second } });
    const mine = await diveLog.add(id, { note: 'Written in MARP', second: fish.second }, null);
    expect(mine).toMatchObject({ fromBridge: false, line: 'L1' });
    await upload(bridgeFile(uid, { change: (d) => d.exec("UPDATE events SET note = 'A fish, big' WHERE id = 'E1'; DELETE FROM events WHERE id = 'E3'") }), 'later.mare');
    const log = await diveLog.logOfDive(id);
    expect(log.find((e) => e.id === fish.id)).toMatchObject({ note: 'A lingcod', original: { note: 'A fish, big' } });
    expect(log.some((e) => e.id === mine.id)).toBe(true);
    expect(log.some((e) => e.kind === 'cancel')).toBe(false);
    await diveLog.mark(id, fish.id, 'remove', null);
    expect((await diveLog.logOfDive(id)).find((e) => e.id === fish.id).removed).toBe(true);
    expect(await diveLog.mark(id, fish.id, 'restore', null)).toMatchObject({ note: 'A fish, big', removed: false, original: null });
    expect((await diveLog.history(id, fish.id)).map((h) => h.action)).toEqual(['edit', 'remove', 'restore']);
    await expect(diveLog.edit(id, fish.id, { second: fish.second + 9999 }, null)).rejects.toThrow(/outside the dive/);
});

test('a note is linked to observations on its own dive only', async () => {
    await upload(bridgeFile(uid));
    const [{ id }] = await q('SELECT id FROM dives WHERE project_id = :projectId', { projectId });
    const note = (await diveLog.logOfDive(id)).find((e) => e.note === 'A fish');
    const [{ session_id: session }] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, transect_id, "createdAt", "updatedAt")
        SELECT :projectId, '1', 'L1', 'L1', 'Fish', x.id, NOW(), NOW() FROM transects x WHERE x.dive_id = :id RETURNING session_id`, { projectId, id });
    const observe = async (sessionId, s) => (await q(`INSERT INTO observations (project_id, session_id, "obsID", comname, observed_at, "createdAt", "updatedAt") VALUES (:projectId, :sessionId, :s, 'Lingcod', :at, NOW(), NOW()) RETURNING observation_id AS id`, { projectId, sessionId, s, at: at(s) }))[0].id;
    const [near, far] = [await observe(session, 17), await observe(session, 55)];
    expect((await diveLog.nearby(id, note.id)).map((o) => [o.id, o.offsetS, o.linked])).toEqual([[near, 2, false]]);
    await diveLog.link(id, note.id, near, null); await diveLog.link(id, note.id, far, null);
    expect((await diveLog.logOfDive(id)).find((e) => e.id === note.id).observations.map((o) => o.id)).toEqual([near, far]);
    expect((await diveLog.notesOf(near)).map((e) => e.note)).toEqual(['A fish']);
    await diveLog.unlink(id, note.id, near);
    expect(await diveLog.notesOf(near)).toEqual([]);
    const [{ session_id: stray }] = await q(`INSERT INTO sessions (project_id, dive, line, "lineId", type, "createdAt", "updatedAt") VALUES (:projectId, '9', '9', '9', 'Fish', NOW(), NOW()) RETURNING session_id`, { projectId });
    await expect(diveLog.link(id, note.id, await observe(stray, 17), null)).rejects.toThrow(/another dive/);
});

describe('a file that is not a project file is refused in plain words', () => {
    test('a station log', () => {
        const buffer = bridgeFile(uid, { change: (d) => d.exec('CREATE TABLE dive(id TEXT); CREATE TABLE samples(id TEXT); DROP TABLE projects') });
        expect(() => readBridgeFile(buffer)).toThrow(/station log, not a project file/);
    });
    test('another database', () => expect(() => readBridgeFile(bridgeFile(uid, { change: (d) => d.exec('DROP TABLE readings') }))).toThrow(/no "readings" table/));
    test('a file cut short', () => expect(() => readBridgeFile(bridgeFile(uid).subarray(0, 9000))).toThrow(/damaged/));
    test('a numbered dive with no permanent id', () => {
        const change = (d) => d.exec('CREATE TABLE d2 AS SELECT * FROM dives; DROP TABLE dives; CREATE TABLE dives(id INTEGER, site_id TEXT, vehicle_version_id TEXT, start_utc TEXT, end_utc TEXT); INSERT INTO dives SELECT 1, site_id, vehicle_version_id, start_utc, end_utc FROM d2');
        expect(() => readBridgeFile(bridgeFile(uid, { change }))).toThrow(/no permanent id/);
    });
    test('a time that does not say it is UTC', () => {
        const change = (d) => d.exec("UPDATE dives SET start_utc = '2031-03-04 10:00:00'");
        expect(() => readBridgeFile(bridgeFile(uid, { change }))).toThrow(/not UTC/);
    });
});
