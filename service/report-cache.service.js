'use strict';

/**
 * The test reports' per-second cache (#408): each survey line's seconds worked out once, the
 * way the MARE/CDFW reports describe their method (statewide 2014-16 report, Methods).
 *
 * - Distance: planar, between consecutive position seconds.
 * - Swath width: forward range x the ROV version's screen-width constant (mid-screen for fish,
 *   bottom of the screen for invertebrates). A dive with no ROV recorded uses Beagle's version
 *   for its date; North Coast 2014-15 reproduces the published 19 ha that way.
 * - Habitat: hard is rock and/or boulder (or old asphalt), soft is cobble, gravel, sand and/or
 *   mud, mixed is both at once, from the overlapping Habitat-session stretches.
 * - Usable: not in a pull, stop or off segment, and not marked off the line in the habitat.
 * - Fish transects: the usable line cut into 25 m² subunits; subunits under 50% hard or mixed
 *   are dropped; four in a row make a 100 m² transect, and the next subunit is a spacer. The
 *   unusable seconds are taken out and what is left joined up, rather than starting again at
 *   each gap: that reproduces the statewide report's transect counts (Table 3) for four of its
 *   five cruises to within 2%; restarting at gaps falls 5-15% short.
 * - Invertebrate transects: the usable line cut into 30 m² of bottom-screen area.
 *
 * @module service/report-cache.service
 */

const fs = require('fs');
const path = require('path');
const db = require('../model');

const SELECT = { type: db.Sequelize.QueryTypes.SELECT };
const q = (sql, replacements, t) => db.sequelize.query(sql, { ...SELECT, replacements, transaction: t });

const SUB = 25;
const FISH_SUBS = 4;
const INV = 30;
const HARD = ['rock', 'boulder', 'old asphalt'];
const SOFT = ['cobble', 'gravel', 'sand', 'mud'];
const NOT_ON_LINE = ['off transect', 'off bottom', 'backside', 'stop', 'pull'];
const SUBSTRATE_BITS = { rock: 1, boulder: 2, cobble: 4, gravel: 8, sand: 16, mud: 32 };

// ----------------------------------------------------------------------------- MPA boundaries

// When each region's MPAs took effect. The northern Channel Islands reserves are older (2003),
// and the federal ones there 2007.
const REGION_YEAR = { NCSR: 2012, NCCSR: 2010, SFBSR: 2011, CCSR: 2007, SCSR: 2012 };
const NCI_2003 = /^(Harris Point|Carrington Point|Gull Island|Scorpion|Anacapa Island|Judith Rock|Painted Cave|Skunk Point|South Point|Richardson Rock|Santa Barbara Island|Footprint)\b/;
// Where boundaries overlap (a federal reserve over a state one), the state one names the line.
const TYPE_RANK = ['SMR', 'SMCA (No-Take)', 'SMCA', 'SMRMA', 'SMP', 'FMR', 'FMCA', 'Special Closure'];

let mpas = null;
function loadMpas() {
    if (mpas) return mpas;
    const file = path.join(__dirname, '..', 'frontend', 'shared', 'data', 'ca-mpa-boundaries.geojson');
    const g = JSON.parse(fs.readFileSync(file, 'utf8'));
    mpas = g.features.map((f) => {
        const polys = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [f.geometry.coordinates];
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        for (const ring of polys.flat()) for (const [x, y] of ring) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const p = f.properties;
        const year = /^F/.test(p.Type) ? 2007 : NCI_2003.test(p.NAME) ? 2003 : REGION_YEAR[p.Study_Regi] ?? null;
        return { name: p.NAME, type: p.Type, region: p.Study_Regi, year, polys, box: [x0, y0, x1, y1] };
    });
    return mpas;
}
function inRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}
/** The MPA a point lies in, or null. */
function mpaAt(lat, lon) {
    if (lat === null || lon === null || lat === undefined || lon === undefined) return null;
    const hits = loadMpas().filter((m) => lon >= m.box[0] && lon <= m.box[2] && lat >= m.box[1] && lat <= m.box[3]
        && m.polys.some(([outer, ...holes]) => inRing(lon, lat, outer) && !holes.some((h) => inRing(lon, lat, h))));
    hits.sort((a, b) => rank(a.type) - rank(b.type));
    return hits[0] || null;
}
const rank = (t) => { const i = TYPE_RANK.indexOf(t); return i < 0 ? 99 : i; };

// ----------------------------------------------------------------------------- building

/** The screen-width constants for a dive: its ROV's version for the date, or Beagle's. */
function constantsFor(versions, beagleId, vehicleId, date) {
    const own = vehicleId ?? beagleId;
    const list = versions.filter((v) => v.vehicle_id === own)
        .filter((v) => !v.effective_from || new Date(v.effective_from) <= date)
        .sort((a, b) => (a.effective_from ? new Date(a.effective_from) : 0) - (b.effective_from ? new Date(b.effective_from) : 0));
    const v = list[list.length - 1];
    return v ? { mid: v.width_midscreen, bottom: v.width_bottomscreen, assumed: vehicleId === null || vehicleId === undefined } : null;
}

/**
 * The units one line's seconds fall in. `rows` are the line's seconds in time order, each with
 * usable, hab, area_mid, area_bottom; sub25, fish100 and inv30 are set on them.
 */
function cutUnits(rows) {
    // 25 m² subunits over the usable seconds, joined up across what was taken out.
    const subs = [];
    let cur = null;
    for (const r of rows) {
        if (!r.usable) continue;
        if (!(r.area_mid > 0)) { if (cur) { cur.rows.push(r); r.sub25 = cur.idx; } continue; }
        if (!cur) cur = { idx: subs.length, rows: [], area: 0, hard: 0 };
        cur.rows.push(r); r.sub25 = cur.idx;
        cur.area += r.area_mid;
        if (r.hab === 1 || r.hab === 2) cur.hard += r.area_mid;
        if (cur.area >= SUB) { cur.kept = cur.hard / cur.area >= 0.5; subs.push(cur); cur = null; }
    }
    if (cur) for (const x of cur.rows) x.sub25 = null;
    // Four kept subunits in a row make a transect; the subunit after one is a spacer.
    let run = [];
    let spacer = false;
    let n = 0;
    for (const s of subs) {
        if (spacer) { spacer = false; run = []; continue; }
        if (!s.kept) run = [];
        if (!s.kept) continue;
        run.push(s);
        if (run.length === FISH_SUBS) {
            for (const u of run) for (const r of u.rows) r.fish100 = n;
            n += 1; run = []; spacer = true;
        }
    }
    // 30 m² of bottom-screen area for invertebrates, every usable second, no habitat rule.
    let inv = null;
    let m = 0;
    for (const r of rows) {
        if (!r.usable) continue;
        if (!inv) inv = { rows: [], area: 0 };
        inv.rows.push(r); r.inv30 = m;
        inv.area += r.area_bottom || 0;
        if (inv.area >= INV) { m += 1; inv = null; }
    }
    if (inv) for (const x of inv.rows) x.inv30 = null;
}

const COLUMNS = [['line_id', 'int'], ['t', 'timestamptz'], ['dist', 'real'], ['dm', 'real'], ['depth', 'real'], ['altitude', 'real'],
    ['fr', 'real'], ['area_mid', 'real'], ['area_bottom', 'real'], ['hab', 'smallint'], ['subs', 'smallint'], ['usable', 'boolean'],
    ['sub25', 'int'], ['fish100', 'int'], ['inv30', 'int']];

async function buildProject(projectId) {
    const list = (xs) => xs.map((x) => `'${x}'`).join(', ');
    const lines = await q(`SELECT t.id, t.dive_id, d.vehicle_id, coalesce(d.start_utc, t.start_utc) AS dived
                             FROM transects t JOIN dives d ON d.id = t.dive_id
                            WHERE d.project_id = :projectId AND t.kind = 'survey' ORDER BY t.id`, { projectId });
    const versions = await q('SELECT vehicle_id, effective_from, width_midscreen, width_bottomscreen FROM vehicle_versions');
    const [beagle] = await q("SELECT id FROM vehicles WHERE name = 'Beagle'");
    const secs = await q(`
        WITH l AS (SELECT t.id, t.dive_id, t.start_utc, t.end_utc FROM transects t JOIN dives d ON d.id = t.dive_id
                    WHERE d.project_id = :projectId AND t.kind = 'survey'),
        h AS (SELECT se.transect_id AS line_id, lower(o.comname) AS kind, o.observed_at AS s0,
                     o.observed_at + make_interval(secs => mod((extract(epoch FROM o.etc::interval - o.tc::interval) + 86400)::numeric, 86400)::float) AS s1
                FROM observations o JOIN sessions se ON se.session_id = o.session_id
               WHERE se.transect_id IN (SELECT id FROM l) AND se.type = 'Habitat' AND o.ml_model_id IS NULL AND o.coarsesize IS NULL
                 AND o.etc ~ '^\\d{1,2}:\\d{2}:\\d{2}$' AND o.tc ~ '^\\d{1,2}:\\d{2}:\\d{2}$'),
        g AS (SELECT s.transect_id AS line_id, s.start_utc, s.end_utc FROM transect_segments s WHERE s.transect_id IN (SELECT id FROM l))
        SELECT l.id AS line_id, ps.recorded_at AS t, ps.easting AS x, ps.northing AS y, ps.latitude AS lat, ps.longitude AS lon,
               ps.depth_m AS depth, ps.altitude_m AS altitude, ps.forward_range_m AS fr,
               coalesce(bool_or(h.kind IN (${list(HARD)})), false) AS hard,
               coalesce(bool_or(h.kind IN (${list(SOFT)})), false) AS soft,
               coalesce(bool_or(h.kind IN (${list(NOT_ON_LINE)})), false) AS off,
               (${Object.entries(SUBSTRATE_BITS).map(([k, b]) => `CASE WHEN bool_or(h.kind = '${k}') THEN ${b} ELSE 0 END`).join(' + ')}) AS subs,
               EXISTS (SELECT 1 FROM g WHERE g.line_id = l.id AND ps.recorded_at BETWEEN g.start_utc AND g.end_utc) AS cut
          FROM l JOIN position_samples ps ON ps.dive_id = l.dive_id AND ps.recorded_at BETWEEN l.start_utc AND l.end_utc
          LEFT JOIN h ON h.line_id = l.id AND ps.recorded_at >= h.s0 AND ps.recorded_at < h.s1
         GROUP BY l.id, ps.recorded_at, ps.easting, ps.northing, ps.latitude, ps.longitude, ps.depth_m, ps.altitude_m, ps.forward_range_m
         ORDER BY l.id, ps.recorded_at`, { projectId });
    const byLine = new Map();
    for (const s of secs) { if (!byLine.has(s.line_id)) byLine.set(s.line_id, []); byLine.get(s.line_id).push(s); }

    const lineRows = [];
    const out = [];
    for (const l of lines) {
        const rows = byLine.get(l.id) || [];
        const k = constantsFor(versions, beagle?.id, l.vehicle_id, new Date(l.dived));
        let dist = 0;
        rows.forEach((r, i) => {
            const p = rows[i - 1];
            r.dm = p && r.x !== null && p.x !== null ? Math.hypot(r.x - p.x, r.y - p.y) : 0;
            dist += r.dm; r.dist = dist;
            r.area_mid = k && r.fr !== null ? r.dm * r.fr * k.mid : 0;
            r.area_bottom = k && r.fr !== null ? r.dm * r.fr * k.bottom : 0;
            r.hab = r.off ? 4 : r.hard && r.soft ? 2 : r.hard ? 1 : r.soft ? 3 : 0;
            r.usable = !r.cut && !r.off;
            r.sub25 = null; r.fish100 = null; r.inv30 = null;
        });
        cutUnits(rows);
        const mid = rows[Math.floor(rows.length / 2)];
        const first = rows.find((r) => r.lat !== null);
        const last = [...rows].reverse().find((r) => r.lat !== null);
        const mpa = mid ? mpaAt(mid.lat, mid.lon) : null;
        lineRows.push({ line_id: l.id, lat: mid?.lat ?? null, lon: mid?.lon ?? null,
            start_lat: first?.lat ?? null, start_lon: first?.lon ?? null, end_lat: last?.lat ?? null, end_lon: last?.lon ?? null,
            mpa_name: mpa?.name ?? null, mpa_type: mpa?.type ?? null, mpa_region: mpa?.region ?? null, mpa_year: mpa?.year ?? null,
            k_mid: k?.mid ?? null, k_bottom: k?.bottom ?? null, constants_assumed: Boolean(k?.assumed) });
        for (const r of rows) out.push({ ...r, line_id: l.id });
    }

    await db.sequelize.transaction(async (t) => {
        await q('DELETE FROM report_lines WHERE project_id = :projectId OR line_id IN (:ids)', { projectId, ids: lines.length ? lines.map((l) => l.id) : [0] }, t);
        for (const r of lineRows) {
            await db.sequelize.query(`INSERT INTO report_lines (line_id, project_id, lat, lon, start_lat, start_lon, end_lat, end_lon,
                    mpa_name, mpa_type, mpa_region, mpa_year, k_mid, k_bottom, constants_assumed)
                VALUES (:line_id, :projectId, :lat, :lon, :start_lat, :start_lon, :end_lat, :end_lon,
                    :mpa_name, :mpa_type, :mpa_region, :mpa_year, :k_mid, :k_bottom, :constants_assumed)`,
            { replacements: { ...r, projectId }, transaction: t });
        }
        for (let i = 0; i < out.length; i += 5000) {
            const part = out.slice(i, i + 5000);
            await db.sequelize.query(`INSERT INTO report_seconds (${COLUMNS.map(([c]) => c).join(', ')})
                SELECT * FROM unnest(${COLUMNS.map(([, ty], j) => `$${j + 1}::${ty}[]`).join(', ')})`,
            { bind: COLUMNS.map(([c]) => part.map((r) => (r[c] === undefined ? null : r[c]))), transaction: t });
        }
    });
    return { lines: lines.length, seconds: out.length };
}

const building = new Map();
/** Builds a project's cache, once at a time. */
function build(projectId) {
    if (!building.has(projectId)) {
        building.set(projectId, buildProject(projectId).finally(() => building.delete(projectId)));
    }
    return building.get(projectId);
}

/** Builds whichever of these projects have survey lines the cache does not hold yet. */
async function ensure(projectIds) {
    const missing = await q(`SELECT DISTINCT d.project_id FROM transects t JOIN dives d ON d.id = t.dive_id
                              WHERE d.project_id IN (:projectIds) AND t.kind = 'survey'
                                AND NOT EXISTS (SELECT 1 FROM report_lines r WHERE r.line_id = t.id)`, { projectIds });
    for (const m of missing) await build(m.project_id);
    return missing.map((m) => m.project_id);
}

/** Throws the cache away for these projects and builds it again. */
async function rebuild(projectIds) {
    for (const p of projectIds) await build(p);
    return projectIds;
}

module.exports = { ensure, rebuild, build, cutUnits, mpaAt, constantsFor };
