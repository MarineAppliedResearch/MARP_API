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
               (SELECT COUNT(*)::int FROM sessions se WHERE se.transect_id = x.id) AS sessions
          FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
          LEFT JOIN transects c ON c.id = x.continues_transect_id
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
               s.code AS "siteCode", s.name AS "siteName", s.designation
          FROM transects x LEFT JOIN sites s ON s.id = x.site_id
         WHERE x.dive_id = :diveId AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
         ORDER BY x.kind <> 'line', x.start_utc`, { diveId });

    const features = [line(pts, { kind: 'dive', diveId, diveNumber: dive.diveNumber })];
    for (const x of transects) {
        const inside = pts.filter((p) => p.t >= x.startUtc && p.t <= x.endUtc);
        features.push(line(inside, { kind: 'transect', transectId: x.id, label: x.label, transectKind: x.kind,
            siteCode: x.siteCode, siteName: x.siteName, designation: x.designation, doNotProcess: x.doNotProcess,
            startUtc: x.startUtc, endUtc: x.endUtc }));
    }
    return { type: 'FeatureCollection', step, features: features.filter(Boolean) };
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
 * The observations on some transects, placed as {@link diveObservations} places them.
 *
 * @param {string} where - SQL condition on `x` (transects).
 * @param {Object} replacements
 * @param {Object} [box] - Only observations placed inside it (either end of a habitat range).
 * @returns {Promise<Array<Object>>}
 */
async function observationsOn(where, replacements, box = null) {
    const inBox = (a) => `(${a}.latitude BETWEEN :south AND :north AND ${a}.longitude BETWEEN :west AND :east)`;
    const day = `date_trunc('day', x.start_utc AT TIME ZONE 'UTC')`;
    const startTod = `(x.start_utc AT TIME ZONE 'UTC')::time`;
    const position = (at) => `LEFT JOIN LATERAL (
              SELECT latitude, longitude, depth_m, altitude_m FROM position_samples ps
               WHERE ps.dive_id = obs.dive_id AND ps.latitude IS NOT NULL
                 AND ps.recorded_at BETWEEN obs.${at} - interval '5 seconds' AND obs.${at} + interval '5 seconds'
               ORDER BY abs(EXTRACT(EPOCH FROM ps.recorded_at - obs.${at})) LIMIT 1)`;
    return select(`
        WITH raw AS (
            SELECT o.observation_id, o.comname, o.count, o.taxserial, sp.species AS scientific,
                   se.type AS "sessionType", x.label AS transect, x.id AS transect_id, x.dive_id,
                   ${day} + ${clockOf('o.tc')}
                     + CASE WHEN o.tc ~ '^\\d{2}:' AND o.tc::time < ${startTod} THEN interval '1 day' ELSE interval '0' END AS t0,
                   ${day} + ${clockOf('o.etc')}
                     + CASE WHEN o.etc ~ '^\\d{2}:' AND o.etc::time < ${startTod} THEN interval '1 day' ELSE interval '0' END AS t1
              FROM transects x
              JOIN sessions se ON se.transect_id = x.id
              JOIN observations o ON o.session_id = se.session_id
              LEFT JOIN species sp ON sp.id = o.species_id
             WHERE ${where}),
        obs AS (
            SELECT raw.*, t0 AT TIME ZONE 'UTC' AS observed,
                   CASE WHEN t1 >= t0 THEN t1 AT TIME ZONE 'UTC' END AS ended
              FROM raw WHERE t0 IS NOT NULL)
        SELECT obs.observation_id AS "observationId", obs.comname, obs.count, obs.taxserial, obs.scientific,
               obs."sessionType", obs.transect, obs.transect_id AS "transectId", obs.dive_id AS "diveId",
               obs.observed AS "observedUtc", obs.ended AS "endUtc",
               p.latitude AS lat, p.longitude AS lon, p.depth_m AS depth, p.altitude_m AS altitude,
               e.latitude AS "endLat", e.longitude AS "endLon", e.depth_m AS "endDepth"
          FROM obs
          ${position('observed')} p ON true
          ${position('ended')} e ON obs.ended IS NOT NULL
         ${box ? `WHERE ${inBox('p')} OR ${inBox('e')}` : ''}
         ORDER BY obs.observed, obs.observation_id`, { ...replacements, ...(box || {}) });
}

/**
 * The transects of some projects, or of one site within them -- what the map opens when a
 * site or a project is clicked, as it opens a dive. Only transects with times.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @returns {Promise<Array<Object>>}
 */
async function scopeTransects({ projectIds, siteCode }) {
    return select(`
        SELECT x.id, x.dive_id AS "diveId", d.dive_number AS "diveNumber", d.project_id AS "projectId", p.name AS "projectName",
               x.label, x.kind, x.start_utc AS "startUtc", x.end_utc AS "endUtc", x.do_not_process AS "doNotProcess",
               s.code AS "siteCode", s.name AS "siteName", s.designation,
               (SELECT COUNT(*)::int FROM sessions se WHERE se.transect_id = x.id) AS sessions
          FROM transects x
          JOIN dives d ON d.id = x.dive_id
          JOIN projects p ON p.project_id = d.project_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE d.project_id IN (:projectIds) AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
         ORDER BY p.name, ${DIVE_ORDER}, x.start_utc, x.kind <> 'line'`, { projectIds, siteCode: siteCode ?? null });
}

/**
 * Every transect in a scope as a line from its dive's points, with the transects listed.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @param {number} step
 * @returns {Promise<Object|null>} A FeatureCollection with `transects`, or null when the scope has none.
 */
async function scopeTrack(scope, step) {
    const transects = await scopeTransects(scope);
    if (!transects.length) return null;
    const pts = await points([...new Set(transects.map((x) => x.diveId))], step);
    const byDive = new Map();
    for (const p of pts) {
        if (!byDive.has(p.diveId)) byDive.set(p.diveId, []);
        byDive.get(p.diveId).push(p);
    }
    const features = transects.map((x) => line(
        (byDive.get(x.diveId) || []).filter((p) => p.t >= x.startUtc && p.t <= x.endUtc),
        { kind: 'transect', transectId: x.id, label: x.label, transectKind: x.kind, diveId: x.diveId, diveNumber: x.diveNumber,
            projectId: x.projectId, projectName: x.projectName, siteCode: x.siteCode, siteName: x.siteName,
            designation: x.designation, doNotProcess: x.doNotProcess, startUtc: x.startUtc, endUtc: x.endUtc }));
    return { type: 'FeatureCollection', step, transects, features: features.filter(Boolean) };
}

/**
 * The observations on a scope's transects that pass through a box. The box keeps a whole
 * project's worth from being placed at once: the map asks only for what is in view.
 *
 * @param {{projectIds: Array<number>, siteCode: (string|null)}} scope
 * @param {{west: number, south: number, east: number, north: number}} box
 * @returns {Promise<Array<Object>>}
 */
async function scopeObservations({ projectIds, siteCode }, box) {
    const ids = (await select(`
        SELECT x.id FROM transects x
          JOIN dives d ON d.id = x.dive_id
          LEFT JOIN sites s ON s.id = x.site_id
         WHERE d.project_id IN (:projectIds) AND (CAST(:siteCode AS text) IS NULL OR s.code = :siteCode)
           AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
           AND EXISTS (SELECT 1 FROM position_samples ps
                        WHERE ps.dive_id = x.dive_id AND ps.recorded_at BETWEEN x.start_utc AND x.end_utc
                          AND ps.latitude BETWEEN :south AND :north AND ps.longitude BETWEEN :west AND :east)`,
        { projectIds, siteCode: siteCode ?? null, ...box })).map((r) => r.id);
    if (!ids.length) return [];
    return observationsOn('x.id IN (:ids)', { ids }, box);
}

module.exports = { listProjects, listDives, diveTrack, projectTracks, diveObservations, scopeTransects, scopeTrack, scopeObservations };
