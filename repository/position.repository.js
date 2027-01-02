/**
 * Reads the ROV position tables for the dive map (#393, R10-R12).
 *
 * Read-only. Tracks are thinned on the server to one point every `step` seconds --
 * a whole cruise is hundreds of thousands of seconds, and a map line does not need
 * every one of them. Each track carries its times, depths, altitudes and temperatures
 * beside its coordinates, so a click on the line can say where the ROV was then.
 *
 * @fileoverview Queries behind the position-data map routes.
 * @module repository/position
 */

'use strict';

const db = require('../model');

const { QueryTypes } = db.Sequelize;
// Sequelize's own writer of named values, so a subquery handed to the Mosaic carries them written in.
const { injectReplacements } = require('sequelize/lib/utils/sql');

const select = (sql, replacements) => db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });

/** Dive numbers sort as numbers where they are numbers ("2" before "10"). */
const DIVE_ORDER = `CASE WHEN d.dive_number ~ '^\\d+$' THEN d.dive_number::int END, d.dive_number`;

/**
 * Projects that have dives, with how much there is to draw.
 *
 * @returns {Promise<Array<Object>>}
 */
async function listProjects() {
    return select(`
        SELECT p.project_id AS "projectId", p.name, p.cruise_id AS "cruiseId", p.vessel,
               COUNT(DISTINCT d.id)::int AS dives,
               (SELECT COUNT(*)::int FROM transects x JOIN dives d2 ON d2.id = x.dive_id WHERE d2.project_id = p.project_id) AS transects,
               MIN(d.start_utc) AS "firstDive", MAX(d.end_utc) AS "lastDive"
          FROM projects p JOIN dives d ON d.project_id = p.project_id
         GROUP BY p.project_id
         ORDER BY p.name`);
}

/**
 * How many of a transect's records name no video, and how many it has: the Dive map marks a
 * line with no video, or only part of it, so it is plain where the Mosaic cannot show a picture.
 *
 * @param {string} x - Alias of the transects row.
 * @returns {string} SQL for a LATERAL join giving `video_missing` and `video_records`.
 */
const videoCounts = (x) => `LEFT JOIN LATERAL (
          SELECT COUNT(*) FILTER (WHERE COALESCE(o.video_source, '') = '')::int AS video_missing, COUNT(*)::int AS video_records
            FROM sessions vs JOIN observations o ON o.session_id = vs.session_id WHERE vs.transect_id = ${x}.id) vc ON true`;
const VIDEO_COLUMNS = 'vc.video_missing AS "videoMissing", vc.video_records AS "videoRecords"';

/**
 * A project's dives, each with its transects and their sites.
 *
 * @param {number} projectId
 * @returns {Promise<Array<Object>|null>} null when the project has no dives.
 */
async function listDives(projectId) {
    const dives = await select(`
        SELECT d.id, d.dive_number AS "diveNumber", v.name AS vehicle, d.vehicle_dive_number AS "vehicleDiveNumber",
               d.start_utc AS "startUtc", d.end_utc AS "endUtc", d.notes,
               s.code AS "siteCode", s.name AS "siteName",
               (SELECT COUNT(*)::int FROM position_samples p WHERE p.dive_id = d.id) AS seconds
          FROM dives d
          LEFT JOIN vehicles v ON v.id = d.vehicle_id
          LEFT JOIN sites s ON s.id = d.site_id
         WHERE d.project_id = :projectId
         ORDER BY ${DIVE_ORDER}`, { projectId });
    if (!dives.length) return null;

    const transects = await select(`
        SELECT x.id, x.dive_id AS "diveId", x.label, x.kind, x.start_utc AS "startUtc", x.end_utc AS "endUtc",
               x.do_not_process AS "doNotProcess", x.notes, c.label AS "continues",
               s.code AS "siteCode", s.name AS "siteName", s.designation, s.protection_type AS "protectionType",
               (SELECT COUNT(*)::int FROM sessions se WHERE se.transect_id = x.id) AS sessions, ${VIDEO_COLUMNS}
          FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
          LEFT JOIN transects c ON c.id = x.continues_transect_id
          ${videoCounts('x')}
         WHERE d.project_id = :projectId
         ORDER BY x.start_utc NULLS LAST, x.kind <> 'line', x.label`, { projectId });

    const byDive = new Map(dives.map((d) => [d.id, { ...d, transects: [] }]));
    for (const t of transects) byDive.get(t.diveId)?.transects.push(t);
    return [...byDive.values()];
}

/**
 * Thinned position points for some dives, in time order.
 *
 * @param {Array<number>} diveIds
 * @param {number} step - Keep one point every `step` seconds.
 * @returns {Promise<Array<Object>>}
 */
async function points(diveIds, step) {
    return select(`
        SELECT dive_id AS "diveId", recorded_at AS t, latitude AS lat, longitude AS lon,
               depth_m AS depth, altitude_m AS altitude, temperature
          FROM position_samples
         WHERE dive_id IN (:diveIds) AND latitude IS NOT NULL AND longitude IS NOT NULL
           AND MOD(EXTRACT(EPOCH FROM recorded_at)::bigint, :step) = 0
         ORDER BY dive_id, recorded_at`, { diveIds, step });
}

/**
 * A GeoJSON LineString with each vertex's time and readings alongside.
 *
 * @param {Array<Object>} pts
 * @param {Object} properties
 * @returns {Object|null} null for fewer than two points.
 */
function line(pts, properties) {
    if (pts.length < 2) return null;
    return {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: pts.map((p) => [p.lon, p.lat]) },
        properties: {
            ...properties,
            times: pts.map((p) => p.t),
            depths: pts.map((p) => p.depth),
            altitudes: pts.map((p) => p.altitude),
            temperatures: pts.map((p) => p.temperature),
        },
    };
}

/**
 * One dive's track, and each of its transects drawn from the same points.
 *
 * @param {number} diveId
 * @param {number} step
 * @returns {Promise<Object|null>} A FeatureCollection, or null for an unknown dive.
 */
async function diveTrack(diveId, step) {
    const [dive] = await select('SELECT id, dive_number AS "diveNumber" FROM dives WHERE id = :diveId', { diveId });
    if (!dive) return null;
    const pts = await points([diveId], step);
    const transects = await select(`
        SELECT x.id, x.label, x.kind, x.start_utc AS "startUtc", x.end_utc AS "endUtc", x.do_not_process AS "doNotProcess",
               s.code AS "siteCode", s.name AS "siteName", s.designation, ${VIDEO_COLUMNS}
          FROM transects x LEFT JOIN sites s ON s.id = x.site_id ${videoCounts('x')}
         WHERE x.dive_id = :diveId AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
         ORDER BY x.kind <> 'line', x.start_utc`, { diveId });

    const features = [line(pts, { kind: 'dive', diveId, diveNumber: dive.diveNumber })];
    for (const x of transects) {
        const inside = pts.filter((p) => p.t >= x.startUtc && p.t <= x.endUtc);
        features.push(line(inside, { kind: 'transect', transectId: x.id, label: x.label, transectKind: x.kind,
            siteCode: x.siteCode, siteName: x.siteName, designation: x.designation, doNotProcess: x.doNotProcess,
            startUtc: x.startUtc, endUtc: x.endUtc, videoMissing: x.videoMissing, videoRecords: x.videoRecords }));
    }
    // Stops, pulls and offs, so the Dive map can hide what happened in them (2026-12-23).
    const segments = await select(`
        SELECT g.type, g.start_utc AS "startUtc", COALESCE(g.end_utc, g.start_utc) AS "endUtc", x.label AS line
          FROM transect_segments g JOIN transects x ON x.id = g.transect_id
         WHERE x.dive_id = :diveId AND g.start_utc IS NOT NULL ORDER BY g.start_utc`, { diveId });
    return { type: 'FeatureCollection', step, features: features.filter(Boolean), segments };
}

/**
 * Every dive of a project as one line each, plus a point per site where its transects ran.
 *
 * @param {number} projectId
 * @param {number} step
 * @returns {Promise<Object|null>} A FeatureCollection, or null when the project has no dives.
 */
async function projectTracks(projectId, step) {
    const dives = await select(
        `SELECT d.id, d.dive_number AS "diveNumber" FROM dives d WHERE d.project_id = :projectId ORDER BY ${DIVE_ORDER}`,
        { projectId });
    if (!dives.length) return null;

    const pts = await points(dives.map((d) => d.id), step);
    const byDive = new Map(dives.map((d) => [d.id, []]));
    for (const p of pts) byDive.get(p.diveId).push(p);
    const features = dives.map((d) => line(byDive.get(d.id), { kind: 'dive', diveId: d.id, diveNumber: d.diveNumber }));

    // A site sits where its transects ran: the mean of their thinned points.
    const sites = await select(`
        SELECT s.code, s.name, s.designation, s.protection_type AS "protectionType",
               AVG(p.latitude) AS lat, AVG(p.longitude) AS lon, COUNT(DISTINCT x.id)::int AS transects
          FROM transects x
          JOIN dives d ON d.id = x.dive_id
          JOIN sites s ON s.id = x.site_id
          JOIN position_samples p ON p.dive_id = x.dive_id AND p.recorded_at BETWEEN x.start_utc AND x.end_utc
         WHERE d.project_id = :projectId AND p.latitude IS NOT NULL
           AND MOD(EXTRACT(EPOCH FROM p.recorded_at)::bigint, :step) = 0
         GROUP BY s.id`, { projectId, step });
    for (const s of sites) {
        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [Number(s.lon), Number(s.lat)] },
            properties: { kind: 'site', code: s.code, name: s.name, designation: s.designation,
                protectionType: s.protectionType, transects: s.transects },
        });
    }
    return { type: 'FeatureCollection', step, features: features.filter(Boolean) };
}

/**
 * A `tc` or `etc` as an interval past midnight. The annotation GUI writes .NET TimeSpan
 * text: `HH:MM:SS`, or `D.HH:MM:SS` once a line runs past midnight (`1.00:00:38`).
 * Anything else is null.
 *
 * @param {string} column - SQL expression holding the text.
 * @returns {string} SQL expression.
 */
const clockOf = (column) => `CASE
    WHEN ${column} ~ '^\\d{2}:\\d{2}:\\d{2}$' THEN ${column}::time::interval
    WHEN ${column} ~ '^\\d+\\.\\d{2}:\\d{2}:\\d{2}$' THEN split_part(${column}, '.', 1)::int * interval '1 day' + split_part(${column}, '.', 2)::time::interval
  END`;

/**
 * Every observation on a dive's transects, placed where the ROV was.
 *
 * Observations carry no date of their own yet (#76), so a time is the transect's UTC
 * date plus `tc`, a day later when a plain `tc` is earlier than the transect's start (it
 * crossed midnight). Habitat is a range, not a point: its end is `etc`, read the same
 * way and never before its start. Each end gets the sample at that second, or the
 * nearest within 5 seconds; an observation with neither is returned without a position
 * and counted, not dropped.
 *
 * @param {number} diveId
 * @returns {Promise<Array<Object>|null>} null for an unknown dive.
 */
async function diveObservations(diveId) {
    const [dive] = await select('SELECT id FROM dives WHERE id = :diveId', { diveId });
    if (!dive) return null;
    return observationsOn('x.dive_id = :diveId', { diveId });
}

/**
 * A query from the Dive map's query panel, as SQL. Transect conditions read `x` (transects) and
 * `s` (sites); observation conditions read `o` (observations) and `se` (sessions). Depth is the
 * ROV's at the observation's second, so it needs the observation placed first.
 *
 * @param {Object} [f] - { species, types, models, users, designation, from, to, minDepth, maxDepth }; all optional.
 *     `models` are the models that found an observation; `users` the people who recorded it --
 *     the observation's own user, or its session's when the observation names none.
 * @returns {{transect: Array<string>, obs: Array<string>, depth: Array<string>, repl: Object, onObservations: boolean}}
 */
function filterSql(f = {}) {
    const transect = [], obs = [], depth = [], repl = {};
    if (f.designation === 'none') transect.push('s.designation IS NULL');
    else if (f.designation) { transect.push('s.designation = :designation'); repl.designation = f.designation; }
    // Dates are UTC days, as the transect times are.
    if (f.from) { transect.push("x.start_utc >= CAST(:fromDate AS timestamp) AT TIME ZONE 'UTC'"); repl.fromDate = f.from; }
    if (f.to) { transect.push("x.start_utc < (CAST(:toDate AS date) + 1)::timestamp AT TIME ZONE 'UTC'"); repl.toDate = f.to; }
    if (f.species?.length && f.types?.length) {
        // A species narrows the ticked types it is recorded in, and no others: Habitat with
        // Lingcod is the habitat and the lingcod, not habitat records that are lingcod (there
        // are none). A ticked type the species is not in is shown whole; the species is shown
        // from its own types when none of them is ticked.
        const speciesTypes = `SELECT DISTINCT ss.type FROM observations so JOIN sessions ss ON ss.session_id = so.session_id
                               WHERE so.species_id IN (:species) AND ss.type IS NOT NULL`;
        obs.push(`((se.type IN (:types) AND se.type NOT IN (${speciesTypes}))
                   OR (o.species_id IN (:species) AND (se.type IN (:types)
                       OR NOT EXISTS (SELECT 1 FROM (${speciesTypes}) st WHERE st.type IN (:types)))))`);
        repl.species = f.species; repl.types = f.types;
    } else {
        if (f.species?.length) { obs.push('o.species_id IN (:species)'); repl.species = f.species; }
        if (f.types?.length) { obs.push('se.type IN (:types)'); repl.types = f.types; }
    }
    if (f.models?.length || f.noModel) {
        const found = [...(f.models?.length ? ['o.ml_model_id IN (:models)'] : []), ...(f.noModel ? ['o.ml_model_id IS NULL'] : [])];
        obs.push(found.length > 1 ? `(${found.join(' OR ')})` : found[0]);
        if (f.models?.length) repl.models = f.models;
    }
    if (f.transects?.length) { transect.push('x.id IN (:transects)'); repl.transects = f.transects; }
    if (f.users?.length) { obs.push('COALESCE(o.user_id, se.user_id) IN (:users)'); repl.users = f.users; }
    if (f.minDepth !== null && f.minDepth !== undefined) { depth.push('p.depth_m >= :minDepth'); repl.minDepth = f.minDepth; }
    if (f.maxDepth !== null && f.maxDepth !== undefined) { depth.push('p.depth_m <= :maxDepth'); repl.maxDepth = f.maxDepth; }
    if (f.mosaic) obs.push(`o.observation_id IN (${mosaicSql(f.mosaic)})`);
    if (f.video) obs.push("COALESCE(o.video_source, '') <> ''");
    if (f.sized) obs.push('EXISTS (SELECT 1 FROM stereo_sizes zz WHERE zz.observation_id = o.observation_id)');
    return { transect, obs, depth, repl, onObservations: obs.length > 0 || depth.length > 0 };
}

/**
 * The observations a Mosaic question shows, as a subquery with its values written in -- so a
 * query opened from the Mosaic draws exactly its tiles. The Mosaic's own predicates, so the two
 * pages cannot disagree about what the question means. Required here rather than at the top:
 * the Mosaic's `map` filter reads this module in turn.
 *
 * @param {Object} filters - The `filters` object the Mosaic's page query takes.
 * @returns {string} SQL selecting `observation_id`.
 */
function mosaicSql(filters) {
    const mosaic = require('./mosaic.repository');
    const bind = mosaic.binder();
    const where = mosaic.predicates(filters, bind);
    const sql = `SELECT o.observation_id FROM observations o
          LEFT JOIN sessions s ON s.session_id = o.session_id
          LEFT JOIN projects p ON p.project_id = o.project_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    // Arrays as ARRAY[...]: each placeholder is followed by its own cast, `::int[]` and the like.
    const literal = (v) => (Array.isArray(v) ? `ARRAY[${v.map(literal).join(', ')}]` : db.sequelize.escape(v));
    return sql.replace(/\$(\d+)/g, (_, n) => literal(bind.values[Number(n) - 1]));
}

/**
 * The observations a Dive map query holds, as a subquery with its values written in: the
 * Mosaic's `map` filter, a Dive map query carried over whole. The same transects and
 * observations the map's own query draws and counts.
 *
 * @param {{projectIds: (Array<number>|null), siteCode: (string|null)}} scope - No projects is every project.
 * @param {Object} filters - See {@link filterSql}.
 * @returns {string} SQL selecting `observation_id`.
 */
function mapQuerySql({ projectIds, siteCode }, filters) {
    const f = filterSql(filters);
    const all = !projectIds || !projectIds.length;
    const scoped = `SELECT x.id FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE (CAST(:all AS boolean) OR d.project_id IN (:projectIds))
           AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL${and(f.transect)}`;
    // A depth needs each observation placed, as the map's own count does; without one a join is enough.
    const sql = f.depth.length
        ? `SELECT "observationId" FROM (${placedSql(`x.id IN (${scoped})`, { filter: f })}) placed`
        : `SELECT o.observation_id FROM sessions se JOIN observations o ON o.session_id = se.session_id
            WHERE se.transect_id IN (${scoped})${and(f.obs)}`;
    return injectReplacements(sql, db.sequelize.dialect,
        { all, projectIds: all ? [0] : projectIds, siteCode: siteCode ?? null, ...f.repl });
}

/**
 * One observation, placed as a dive's are, with its dive and project; null when it is not on a
 * transect with times. What the Dive map opens when it is asked to show one observation.
 *
 * @param {number} observationId
 * @returns {Promise<Object|null>}
 */
async function placedObservation(observationId) {
    const [row] = await observationsOn('o.observation_id = :observationId', { observationId });
    if (!row) return null;
    const [dive] = await select('SELECT project_id AS "projectId" FROM dives WHERE id = :diveId', { diveId: row.diveId });
    return { ...row, projectId: dive ? dive.projectId : null };
}

const and = (conds) => conds.map((c) => ` AND ${c}`).join('');

/** Seconds since 2000-01-01 UTC, as the positional pages and the video window count a dive. */
const EPOCH_2000_S = 946684800;
const secondOf = (t) => Math.floor(new Date(t).getTime() / 1000) - EPOCH_2000_S;

/**
 * Every second of a dive with a position, for the Dive map's data table: where the ROV was, the
 * transect it was on, the habitat ranges covering it, and the fish and inverts recorded at that second,
 * with their stereo lengths -- and the stereo lengths at that second that match no recorded fish.
 *
 * @param {number} diveId
 * @returns {Promise<Object|null>} `{ dive, project, rows }`, or null for an unknown dive.
 */
async function diveSeconds(diveId) {
    const [dive] = await select(`SELECT d.id, d.dive_number AS dive, p.name AS project FROM dives d
                                   JOIN projects p ON p.project_id = d.project_id WHERE d.id = :diveId`, { diveId });
    if (!dive) return null;
    const [samples, transects, observations, unmatched] = await Promise.all([
        select(`SELECT recorded_at AS t, latitude AS lat, longitude AS lon, depth_m AS depth, altitude_m AS altitude, temperature
                  FROM position_samples WHERE dive_id = :diveId ORDER BY recorded_at`, { diveId }),
        select(`SELECT label, kind, start_utc AS "startUtc", end_utc AS "endUtc" FROM transects
                 WHERE dive_id = :diveId AND start_utc IS NOT NULL AND end_utc IS NOT NULL ORDER BY kind = 'line', start_utc`, { diveId }),
        diveObservations(diveId),
        // Stereo lengths that match no counted fish: still a fish measured at that second.
        select(`SELECT ss.observed_at AS t, ss.comname AS name, ss.length_cm AS cm, ss.processor AS by
                  FROM stereo_sizes ss JOIN transects x ON x.id = ss.transect_id
                 WHERE x.dive_id = :diveId AND ss.observation_id IS NULL AND ss.length_cm IS NOT NULL AND ss.observed_at IS NOT NULL
                 ORDER BY ss.observed_at, ss.id`, { diveId }),
    ]);
    const stereoOnly = new Map();
    for (const u of unmatched) {
        const s = secondOf(u.t);
        if (!stereoOnly.has(s)) stereoOnly.set(s, []);
        stereoOnly.get(s).push({ name: u.name, cm: Number(u.cm), by: u.by });
    }
    // What was recorded, by second: "Fish: Painted Greenling ×1". A habitat range is not a moment:
    // it goes in the habitat column, on every second it covers.
    const recorded = new Map();
    const ranges = [];
    const habitatNotes = new Map();
    for (const o of observations || []) {
        if (!o.observedUtc) continue;
        if (/habitat/i.test(o.sessionType || '') && o.endUtc) {
            ranges.push({ from: secondOf(o.observedUtc), to: secondOf(o.endUtc), name: o.comname || 'habitat' });
            // A habitat range's note is a note at its first second.
            if (o.note) {
                const s = secondOf(o.observedUtc);
                if (!habitatNotes.has(s)) habitatNotes.set(s, []);
                habitatNotes.get(s).push(`${o.comname || 'Habitat'}: ${o.note}`);
            }
            continue;
        }
        const s = secondOf(o.observedUtc);
        if (!recorded.has(s)) recorded.set(s, []);
        recorded.get(s).push({ id: o.observationId, type: o.sessionType, name: o.comname, count: o.count, note: o.note || null,
            sizes: (o.sizes || []).map((z) => ({ cm: Number(z.cm), by: z.by })) });
    }
    // A transect before the longer line it sits inside, so a second names the narrower one.
    const spans = transects.map((x) => ({ label: x.label, from: secondOf(x.startUtc), to: secondOf(x.endUtc) }));
    return {
        dive: dive.dive, project: dive.project,
        rows: samples.map((p) => {
            const second = secondOf(p.t);
            const habitat = [...new Set(ranges.filter((h) => second >= h.from && second <= h.to).map((h) => h.name))];
            return { second, lat: p.lat, lon: p.lon, depth: p.depth, altitude: p.altitude, temperature: p.temperature,
                line: spans.find((x) => second >= x.from && second <= x.to)?.label ?? null, habitat, records: recorded.get(second) || [],
                stereoOnly: stereoOnly.get(second) || [],
                notes: [...(recorded.get(second) || []).filter((r) => r.note).map((r) => `${r.name || r.type}: ${r.note}`), ...(habitatNotes.get(second) || [])] };
        }),
    };
}

/**
 * The SQL placing the observations on some transects, as {@link diveObservations} places them.
 *
 * @param {string} where - SQL condition on `x` (transects).
 * @param {Object} [options] - `box`: keep only those placed inside :west/:south/:east/:north
 *     (either end of a habitat range); `filter`: a {@link filterSql}, whose depth keeps only
 *     observations placed at that depth.
 * @returns {string}
 */
function placedSql(where, { box = false, filter = null } = {}) {
    const inBox = (a) => `(${a}.latitude BETWEEN :south AND :north AND ${a}.longitude BETWEEN :west AND :east)`;
    const day = `date_trunc('day', x.start_utc AT TIME ZONE 'UTC')`;
    const startTod = `(x.start_utc AT TIME ZONE 'UTC')::time`;
    /* A time of day before the line's start is the next day only when it is over twelve hours before:
       a line that runs past midnight. A record made a second before the line starts is the same day
       (Isaac, 2026-12-30: a Rock stretch at 23:35:28 on a line starting 23:35:29 was put a day late,
       where there is no position, and was missing from the map). */
    const position = (at) => `LEFT JOIN LATERAL (
              SELECT latitude, longitude, depth_m, altitude_m FROM position_samples ps
               WHERE ps.dive_id = obs.dive_id AND ps.latitude IS NOT NULL
                 AND ps.recorded_at BETWEEN obs.${at} - interval '5 seconds' AND obs.${at} + interval '5 seconds'
               ORDER BY abs(EXTRACT(EPOCH FROM ps.recorded_at - obs.${at})) LIMIT 1)`;
    const kept = [...(box ? [`(${inBox('p')} OR ${inBox('e')})`] : []), ...(filter?.depth || [])];
    return `
        WITH raw AS (
            SELECT o.observation_id, o.comname, o.count, o.taxserial, sp.species AS scientific, o.species_id, NULLIF(TRIM(o.note), '') AS note,
                   sp.report_group,
                   o.ml_model_id, o.confidence, COALESCE(o.user_id, se.user_id) AS user_id,
                   se.type AS "sessionType", se.session_id, x.label AS transect, x.id AS transect_id, x.dive_id,
                   ${day} + ${clockOf('o.tc')}
                     + CASE WHEN o.tc ~ '^\\d{2}:' AND ${startTod} - o.tc::time > interval '12 hours' THEN interval '1 day'
                            WHEN o.tc ~ '^\\d{2}:' AND o.tc::time - ${startTod} > interval '12 hours' THEN interval '-1 day' ELSE interval '0' END AS t0,
                   ${day} + ${clockOf('o.etc')}
                     + CASE WHEN o.etc ~ '^\\d{2}:' AND ${startTod} - o.etc::time > interval '12 hours' THEN interval '1 day'
                            WHEN o.etc ~ '^\\d{2}:' AND o.etc::time - ${startTod} > interval '12 hours' THEN interval '-1 day' ELSE interval '0' END AS t1
              FROM transects x
              JOIN sessions se ON se.transect_id = x.id
              JOIN observations o ON o.session_id = se.session_id
              LEFT JOIN species sp ON sp.id = o.species_id
             WHERE ${where}${and(filter?.obs || [])}),
        obs AS (
            SELECT raw.*, t0 AT TIME ZONE 'UTC' AS observed,
                   CASE WHEN t1 >= t0 THEN t1 AT TIME ZONE 'UTC' END AS ended
              FROM raw WHERE t0 IS NOT NULL)
        SELECT obs.observation_id AS "observationId", obs.comname, obs.count, obs.taxserial, obs.scientific, obs.species_id AS "speciesId", obs.note,
               obs.report_group AS "reportGroup",
               obs."sessionType", obs.session_id AS "sessionId", obs.transect, obs.transect_id AS "transectId", obs.dive_id AS "diveId",
               obs.observed AS "observedUtc", obs.ended AS "endUtc",
               obs.ml_model_id AS "modelId", m.name AS "modelName", obs.confidence,
               obs.user_id AS "userId", COALESCE(NULLIF(u.name, ''), u.username) AS "recordedBy",
               p.latitude AS lat, p.longitude AS lon, p.depth_m AS depth, p.altitude_m AS altitude,
               e.latitude AS "endLat", e.longitude AS "endLon", e.depth_m AS "endDepth",
               -- Its stereo lengths: a count of several fish can have several, and most records none.
               (SELECT json_agg(json_build_object('cm', ss.length_cm, 'by', ss.processor) ORDER BY ss.id)
                  FROM stereo_sizes ss WHERE ss.observation_id = obs.observation_id AND ss.length_cm IS NOT NULL) AS sizes
          FROM obs
          LEFT JOIN ml_models m ON m.id = obs.ml_model_id
          LEFT JOIN users u ON u.user_id = obs.user_id
          ${position('observed')} p ON true
          ${position('ended')} e ON obs.ended IS NOT NULL
         ${kept.length ? `WHERE ${kept.join(' AND ')}` : ''}`;
}

/**
 * The observations on some transects, placed as {@link diveObservations} places them.
 *
 * @param {string} where - SQL condition on `x` (transects).
 * @param {Object} replacements
 * @param {Object} [box] - Only observations placed inside it (either end of a habitat range).
 * @param {Object} [filter] - A {@link filterSql}.
 * @returns {Promise<Array<Object>>}
 */
async function observationsOn(where, replacements, box = null, filter = null) {
    return select(`${placedSql(where, { box: Boolean(box), filter })} ORDER BY "observedUtc", "observationId"`,
        { ...replacements, ...(box || {}), ...(filter?.repl || {}) });
}

/**
 * The transects of some projects, or of one site within them -- what the map opens when a
 * site or a project is clicked, as it opens a dive, or when a query is run. Only transects with
 * times. Each says how many observations on it match (`hits`, all of them without a query) and
 * how many individuals those count (`individuals`: each observation's count, 1 when it records
 * none); a query on observations keeps only transects with a match.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @param {Object} [filters] - See {@link filterSql}.
 * @returns {Promise<Array<Object>>}
 */
async function scopeTransects({ projectIds, siteCode }, filters = {}) {
    const f = filterSql(filters);
    const scoped = `SELECT x.id FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE d.project_id IN (:projectIds) AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL${and(f.transect)}`;
    // A depth needs each observation placed; without one a count is enough, and much quicker.
    const hits = f.depth.length
        ? `SELECT "transectId" AS id, COUNT(*)::int AS hits, ROUND(COALESCE(SUM(COALESCE(count, 1)), 0))::int AS individuals
             FROM (${placedSql('x.id IN (SELECT id FROM scoped)', { filter: f })}) placed GROUP BY 1`
        : `SELECT se.transect_id AS id, COUNT(*)::int AS hits, ROUND(COALESCE(SUM(COALESCE(o.count, 1)), 0))::int AS individuals
             FROM scoped JOIN sessions se ON se.transect_id = scoped.id
             JOIN observations o ON o.session_id = se.session_id
            WHERE true${and(f.obs)} GROUP BY se.transect_id`;
    return select(`
        WITH scoped AS (${scoped}), hit AS (${hits})
        SELECT x.id, x.dive_id AS "diveId", d.dive_number AS "diveNumber", d.project_id AS "projectId", p.name AS "projectName",
               x.label, x.kind, x.start_utc AS "startUtc", x.end_utc AS "endUtc", x.do_not_process AS "doNotProcess",
               s.code AS "siteCode", s.name AS "siteName", s.designation,
               (SELECT COUNT(*)::int FROM sessions se WHERE se.transect_id = x.id) AS sessions, ${VIDEO_COLUMNS},
               COALESCE(h.hits, 0) AS hits, COALESCE(h.individuals, 0) AS individuals
          FROM scoped
          JOIN transects x ON x.id = scoped.id
          JOIN dives d ON d.id = x.dive_id
          JOIN projects p ON p.project_id = d.project_id
          LEFT JOIN sites s ON s.id = x.site_id
          LEFT JOIN hit h ON h.id = x.id
          ${videoCounts('x')}
         ${f.onObservations ? 'WHERE h.hits > 0' : ''}
         ORDER BY p.name, ${DIVE_ORDER}, x.start_utc, x.kind <> 'line'`,
    { projectIds, siteCode: siteCode ?? null, ...f.repl });
}

/** Most points a scope's lines carry; past it the step is raised, so a query over every survey still draws. */
const SCOPE_POINTS = 150000;

/**
 * Every transect in a scope as a line from its dive's points, with the transects listed.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @param {number} step - Raised when the transects together would carry more than SCOPE_POINTS points.
 * @param {Object} [filters] - See {@link filterSql}.
 * @returns {Promise<Object|null>} A FeatureCollection with `transects` and the `step` used, or null when the scope has none.
 */
async function scopeTrack(scope, step, filters = {}) {
    const transects = await scopeTransects(scope, filters);
    if (!transects.length) return null;
    const seconds = transects.reduce((n, x) => n + (Date.parse(x.endUtc) - Date.parse(x.startUtc)) / 1000, 0);
    step = Math.min(3600, Math.max(step, Math.ceil(seconds / SCOPE_POINTS)));
    // Only the seconds inside the transects: a query can reach hundreds of dives.
    const pts = await select(`
        SELECT x.id AS "transectId", p.recorded_at AS t, p.latitude AS lat, p.longitude AS lon,
               p.depth_m AS depth, p.altitude_m AS altitude, p.temperature
          FROM transects x
          JOIN position_samples p ON p.dive_id = x.dive_id AND p.recorded_at BETWEEN x.start_utc AND x.end_utc
         WHERE x.id IN (:ids) AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
           AND MOD(EXTRACT(EPOCH FROM p.recorded_at)::bigint, :step) = 0
         ORDER BY x.id, p.recorded_at`, { ids: transects.map((x) => x.id), step });
    const byTransect = new Map();
    for (const p of pts) {
        if (!byTransect.has(p.transectId)) byTransect.set(p.transectId, []);
        byTransect.get(p.transectId).push(p);
    }
    const features = transects.map((x) => line(byTransect.get(x.id) || [],
        { kind: 'transect', transectId: x.id, label: x.label, transectKind: x.kind, diveId: x.diveId, diveNumber: x.diveNumber,
            projectId: x.projectId, projectName: x.projectName, siteCode: x.siteCode, siteName: x.siteName,
            designation: x.designation, doNotProcess: x.doNotProcess, startUtc: x.startUtc, endUtc: x.endUtc,
            hits: x.hits, individuals: x.individuals, videoMissing: x.videoMissing, videoRecords: x.videoRecords }));
    return { type: 'FeatureCollection', step, transects, features: features.filter(Boolean) };
}

/**
 * The observations on a scope's transects that pass through a box. The box keeps a whole
 * project's worth from being placed at once: the map asks only for what is in view.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @param {{west: number, south: number, east: number, north: number}} box
 * @param {Object} [filters] - See {@link filterSql}: only the observations that match.
 * @returns {Promise<Array<Object>>}
 */
async function scopeObservations({ projectIds, siteCode }, box, filters = {}) {
    const f = filterSql(filters);
    const ids = (await select(`
        SELECT x.id FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE d.project_id IN (:projectIds) AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL${and(f.transect)}
           AND EXISTS (SELECT 1 FROM position_samples ps
                        WHERE ps.dive_id = x.dive_id AND ps.recorded_at BETWEEN x.start_utc AND x.end_utc
                          AND ps.latitude BETWEEN :south AND :north AND ps.longitude BETWEEN :west AND :east)`,
        { projectIds, siteCode: siteCode ?? null, ...box, ...f.repl })).map((r) => r.id);
    if (!ids.length) return [];
    return observationsOn('x.id IN (:ids)', { ids }, box, f);
}

/**
 * The observations among `ids` that are on a scope's transects and match a query, placed as
 * {@link diveObservations} places them -- what the live map is sent when they are written.
 *
 * @param {Array<number>} ids - Observation ids, newly written.
 * @param {{projectIds: (Array<number>|null), siteCode: (string|null)}} scope - No projects is every project.
 * @param {Object} [filters] - See {@link filterSql}.
 * @returns {Promise<Array<Object>>}
 */
async function observationsAmong(ids, { projectIds, siteCode }, filters = {}) {
    if (!ids.length) return [];
    const f = filterSql(filters);
    const all = !projectIds || !projectIds.length;
    return observationsOn(`o.observation_id IN (:ids) AND x.id IN (
        SELECT x.id FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE (CAST(:all AS boolean) OR d.project_id IN (:projectIds))
           AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL${and(f.transect)})`,
    { ids, all, projectIds: all ? [0] : projectIds, siteCode: siteCode ?? null }, null, f);
}

/**
 * Every piece a GPU worker is working on now that is on a transect: its frame, its video and
 * clock, and where the transect is. The frame is the worker's last heartbeat, every ten seconds.
 * Placing it is {@link module:service/live-map}'s, because the clock is the video's.
 *
 * @param {number} [attemptId] - Only this attempt.
 * @returns {Promise<Array<Object>>}
 */
async function runningPieces(attemptId = null) {
    const id = (path) => `CASE WHEN j.spec#>>'{${path}}' ~ '^\\d+$' THEN (j.spec#>>'{${path}}')::int END`;
    return select(`
        SELECT a.id AS "attemptId", a.job_id AS "jobId", a.state, a.progress_done AS done, a.progress_unit AS unit,
               a.last_heartbeat_at AS "heartbeatAt", a.slot_index AS slot, w.name AS worker, j.name AS "jobName",
               ${id('range,start_frame')} AS "startFrame", ${id('range,end_frame')} AS "endFrame",
               j.spec#>>'{video,jellyfin_item_id}' AS "itemId", j.spec#>>'{video,source_name}' AS "sourceName",
               m.id AS "modelId", COALESCE(m.name, j.spec#>>'{model,name}') AS "modelName",
               x.id AS "transectId", x.label AS transect, x.start_utc AS "transectStart", x.end_utc AS "transectEnd",
               x.dive_id AS "diveId", d.dive_number AS "diveNumber", d.project_id AS "projectId", p.name AS "projectName",
               s.code AS "siteCode", se.type AS "sessionType"
          FROM gpu_job_attempts a
          JOIN gpu_jobs j ON j.id = a.job_id
          JOIN gpu_workers w ON w.id = a.worker_id
          JOIN sessions se ON se.session_id = ${id('session,session_id')}
          JOIN transects x ON x.id = se.transect_id
          JOIN dives d ON d.id = x.dive_id
          JOIN projects p ON p.project_id = d.project_id
          LEFT JOIN sites s ON s.id = x.site_id
          LEFT JOIN ml_models m ON m.id = ${id('model,ml_model_id')}
         WHERE a.state IN ('preparing', 'running', 'uploading') AND j.kind IN ('inference', 'tracking')
           AND (CAST(:attemptId AS int) IS NULL OR a.id = :attemptId)
         ORDER BY x.id, ${id('range,start_frame')}, a.id`, { attemptId });
}

/**
 * The inference and tracking jobs on transects that a model has finished, or is part-way through:
 * what the Dive map draws as where each model has run. A finished job covers its whole range; a
 * running one covers up to the frame its worker has reached, `reached`. Failed and cancelled jobs
 * cover nothing -- their rows may be incomplete.
 *
 * @param {{modelIds: Array<number>, diveIds: (Array<number>|null), projectIds: (Array<number>|null)}} where
 * @returns {Promise<Array<Object>>} One row a job, `running` true for one still being processed.
 */
async function coveredJobs({ modelIds, diveIds = null, projectIds = null }) {
    const id = (path) => `CASE WHEN j.spec#>>'{${path}}' ~ '^\\d+$' THEN (j.spec#>>'{${path}}')::int END`;
    return select(`
        SELECT j.id AS "jobId", j.state = 'leased' AS running,
               ${id('range,start_frame')} AS "startFrame", ${id('range,end_frame')} AS "endFrame",
               -- A resumed job's worker counts from where the job was resumed.
               COALESCE(j.resume_from_frame, ${id('range,start_frame')})
                 + CASE WHEN a.progress_unit = 'frames' THEN GREATEST(a.progress_done, 0) ELSE 0 END AS reached,
               j.spec#>>'{video,jellyfin_item_id}' AS "itemId", j.spec#>>'{video,source_name}' AS "sourceName",
               ${id('model,ml_model_id')} AS "modelId", COALESCE(m.name, j.spec#>>'{model,name}') AS "modelName",
               x.id AS "transectId", x.label AS transect, x.start_utc AS "transectStart",
               x.dive_id AS "diveId", d.dive_number AS "diveNumber", d.project_id AS "projectId"
          FROM gpu_jobs j
          JOIN sessions se ON se.session_id = ${id('session,session_id')}
          JOIN transects x ON x.id = se.transect_id
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN ml_models m ON m.id = ${id('model,ml_model_id')}
          LEFT JOIN LATERAL (
                SELECT progress_done, progress_unit FROM gpu_job_attempts
                 WHERE job_id = j.id AND state IN ('preparing', 'running', 'uploading') ORDER BY id DESC LIMIT 1) a ON true
         WHERE j.kind IN ('inference', 'tracking') AND ${id('model,ml_model_id')} IN (:modelIds)
           AND (j.state = 'succeeded' OR (j.state = 'leased' AND a.progress_unit IS NOT NULL))
           AND ${id('range,start_frame')} IS NOT NULL AND x.start_utc IS NOT NULL
           ${diveIds ? 'AND x.dive_id IN (:diveIds)' : ''} ${projectIds ? 'AND d.project_id IN (:projectIds)' : ''}
         ORDER BY x.id, ${id('range,start_frame')}`, { modelIds, diveIds, projectIds });
}

/**
 * How many observations each model has written on each transect.
 *
 * @param {Array<number>} modelIds
 * @param {Array<number>} transectIds
 * @returns {Promise<Array<{modelId: number, transectId: number, observations: number}>>}
 */
async function observationsByModelLine(modelIds, transectIds) {
    if (!modelIds.length || !transectIds.length) return [];
    return select(`
        SELECT o.ml_model_id AS "modelId", se.transect_id AS "transectId", COUNT(*)::int AS observations
          FROM sessions se JOIN observations o ON o.session_id = se.session_id
         WHERE se.transect_id IN (:transectIds) AND o.ml_model_id IN (:modelIds)
         GROUP BY 1, 2`, { modelIds, transectIds });
}

/**
 * Where the ROV went in each of several stretches of time, thinned to one reading every `step`
 * seconds: a stretch's first and last readings are kept whatever the step, so a short one still
 * draws.
 *
 * @param {Array<{diveId: number, from: Date, to: Date}>} spans
 * @param {number} step
 * @returns {Promise<Array<{k: number, lat: number, lon: number}>>} `k` is the span's index, from 0; oldest first.
 */
async function positionsInSpans(spans, step) {
    if (!spans.length) return [];
    return select(`
        WITH s AS (
            SELECT (k - 1)::int AS k, dive, f, t
              FROM unnest(ARRAY[:dives]::int[], ARRAY[:froms]::timestamptz[], ARRAY[:tos]::timestamptz[])
                   WITH ORDINALITY AS u(dive, f, t, k))
        SELECT s.k, p.latitude AS lat, p.longitude AS lon
          FROM s JOIN position_samples p ON p.dive_id = s.dive AND p.recorded_at BETWEEN s.f AND s.t
         WHERE p.latitude IS NOT NULL AND p.longitude IS NOT NULL
           AND (MOD(EXTRACT(EPOCH FROM p.recorded_at)::bigint, :step) = 0
                OR p.recorded_at < s.f + interval '1 second' OR p.recorded_at > s.t - interval '1 second')
         ORDER BY s.k, p.recorded_at`, {
        dives: spans.map((s) => s.diveId),
        froms: spans.map((s) => s.from.toISOString()),
        tos: spans.map((s) => s.to.toISOString()),
        step,
    });
}

/**
 * Where the ROV went between two moments of a dive, a reading a second, oldest first.
 *
 * @param {number} diveId
 * @param {Date} from
 * @param {Date} to
 * @returns {Promise<Array<{t: string, lat: number, lon: number}>>}
 */
async function positionsBetween(diveId, from, to) {
    return select(`
        SELECT recorded_at AS t, latitude AS lat, longitude AS lon FROM position_samples
         WHERE dive_id = :diveId AND latitude IS NOT NULL
           AND recorded_at BETWEEN CAST(:from AS timestamptz) AND CAST(:to AS timestamptz)
         ORDER BY recorded_at`, { diveId, from: from.toISOString(), to: to.toISOString() });
}

/**
 * Where the ROV was at a moment of a dive: the sample at that second, or the nearest within 5
 * seconds, as an observation is placed. Null when there is none.
 *
 * @param {number} diveId
 * @param {Date} at
 * @returns {Promise<Object|null>} `{lat, lon, depth, altitude}`.
 */
async function positionAt(diveId, at) {
    const [p] = await select(`
        SELECT latitude AS lat, longitude AS lon, depth_m AS depth, altitude_m AS altitude FROM position_samples
         WHERE dive_id = :diveId AND latitude IS NOT NULL
           AND recorded_at BETWEEN CAST(:at AS timestamptz) - interval '5 seconds' AND CAST(:at AS timestamptz) + interval '5 seconds'
         ORDER BY abs(EXTRACT(EPOCH FROM recorded_at - CAST(:at AS timestamptz))) LIMIT 1`, { diveId, at: at.toISOString() });
    return p || null;
}

/** The newest observation id, which the live map starts watching from. */
async function newestObservationId() {
    const [r] = await select('SELECT COALESCE(MAX(observation_id), 0)::bigint AS id FROM observations');
    return Number(r.id);
}

/** Observation ids above `after`, oldest first, at most `limit`. */
async function observationIdsAfter(after, limit) {
    return (await select('SELECT observation_id AS id FROM observations WHERE observation_id > :after ORDER BY 1 LIMIT :limit',
        { after, limit })).map((r) => Number(r.id));
}

/**
 * What the query panel offers: the observation types, species, sites, models and people that are
 * on transects, with how much of each there is, and the span of transect dates.
 *
 * @returns {Promise<Object>}
 */
async function queryOptions() {
    const onTransects = 'FROM sessions se JOIN observations o ON o.session_id = se.session_id WHERE se.transect_id IS NOT NULL';
    const jobId = (path) => `CASE WHEN j.spec#>>'{${path}}' ~ '^\\d+$' THEN (j.spec#>>'{${path}}')::int END`;
    const [types, species, sites, models, people, [span], processed] = await Promise.all([
        select(`SELECT se.type, COUNT(*)::int AS observations ${onTransects} AND se.type IS NOT NULL GROUP BY se.type ORDER BY 2 DESC`),
        select(`SELECT sp.id, sp.comname, sp.species AS scientific, sp.species_list AS list, COUNT(*)::int AS observations
                  ${onTransects.replace('WHERE', 'JOIN species sp ON sp.id = o.species_id WHERE')}
                 GROUP BY sp.id ORDER BY sp.comname, sp.species_list`),
        select(`SELECT s.code, s.name, s.designation, COUNT(x.id)::int AS transects
                  FROM sites s JOIN transects x ON x.site_id = s.id GROUP BY s.id ORDER BY s.code`),
        select(`SELECT m.id, m.name, COUNT(*)::int AS observations
                  ${onTransects.replace('WHERE', 'JOIN ml_models m ON m.id = o.ml_model_id WHERE')}
                 GROUP BY m.id ORDER BY m.name`),
        select(`SELECT u.user_id AS id, COALESCE(NULLIF(u.name, ''), u.username) AS name, p.observations
                  FROM (SELECT COALESCE(o.user_id, se.user_id) AS id, COUNT(*)::int AS observations
                          ${onTransects} GROUP BY 1) p
                  JOIN users u ON u.user_id = p.id ORDER BY 2`),
        select('SELECT MIN(start_utc) AS first, MAX(start_utc) AS last FROM transects'),
        // The models that have run on transects, finished or running, for where each has run.
        select(`SELECT ${jobId('model,ml_model_id')} AS id, MAX(COALESCE(m.name, j.spec#>>'{model,name}')) AS name,
                       COUNT(DISTINCT se.transect_id)::int AS transects
                  FROM gpu_jobs j
                  JOIN sessions se ON se.session_id = ${jobId('session,session_id')} AND se.transect_id IS NOT NULL
                  LEFT JOIN ml_models m ON m.id = ${jobId('model,ml_model_id')}
                 WHERE j.kind IN ('inference', 'tracking') AND j.state IN ('succeeded', 'leased')
                   AND ${jobId('model,ml_model_id')} IS NOT NULL
                 GROUP BY 1 ORDER BY 2`),
    ]);
    return { types, species, sites, models, people, first: span.first, last: span.last, processed };
}

module.exports = {
    listProjects, listDives, diveTrack, projectTracks, diveObservations, diveSeconds, scopeTransects, scopeTrack, scopeObservations, queryOptions,
    observationsAmong, runningPieces, coveredJobs, observationsByModelLine, positionsInSpans, positionAt, positionsBetween, newestObservationId, observationIdsAfter,
    placedObservation, mapQuerySql,
};
