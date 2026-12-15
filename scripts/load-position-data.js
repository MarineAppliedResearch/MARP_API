/**
 * Loads processed ROV position data from the biologists' Access deliverables (#393).
 *
 * The second half of the load: `scripts/export-access-tables.ps1` turns an Access file
 * into one CSV per table, and this puts those rows into sites, dives, transects,
 * transect_segments and position_samples, then links each session to its transect.
 *
 * Two source layouts, one set of tables:
 *
 * - `campa` -- CAMPA 2024, CAMPA 2025. One project per file (`--project`). Dive and
 *   line; time is `Sec`, UTC seconds since 2000-01-01; position on-line only.
 * - `gulf` -- SALT_MERCI. Cruise, dive (`EventID`), transect (`TransectID`); time is
 *   `Date_Time` (UTC); position for the whole dive (`Position_All`).
 *
 * The site list comes from `seed-data/position-data/sites.json`, the reviewed list in
 * which every site and label spelling found in these files maps to one site code.
 *
 * **Dry by default.** Without `--apply` it does the whole load inside a transaction and
 * rolls it back, so the counts it reports are the real ones. **Runs twice safely**:
 * every table is keyed on its natural key (site code, project + dive, dive + label,
 * dive + second) and a second run adds nothing.
 *
 * Every loaded row names the import (file + checksum) and its source row's `ID`, so a
 * value can be traced back to the deliverable.
 *
 * Usage (from the repository root):
 *   node scripts/load-position-data.js --layout campa --project "CAMPA 2024" --csv <dir> [--apply]
 *   node scripts/load-position-data.js --layout gulf --csv <dir> [--apply]
 *   node scripts/load-position-data.js --link-sessions [--apply]
 *
 * `<dir>` is what the export script wrote, `source.json` included. A load links
 * sessions itself afterwards; `--link-sessions` on its own re-runs only that step.
 *
 * @fileoverview Loader for processed ROV position data.
 * @module scripts/load-position-data
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const db = require('../model');

const { QueryTypes } = db.Sequelize;
const { sequelize } = db;

const SITES_FILE = path.join(__dirname, '..', 'seed-data', 'position-data', 'sites.json');
/** Sessions linked to a transect by a person's decision, where dive and line cannot say. */
const LINKS_FILE = path.join(__dirname, '..', 'seed-data', 'position-data', 'session-links.json');

/** Rows per INSERT for position samples. */
const BATCH = 5000;

// ----------------------------------------------------------------------------- arguments

/**
 * Read `--name value` and `--flag` arguments.
 *
 * @param {Array<string>} argv - process.argv.slice(2).
 * @returns {Object} Parsed options.
 */
function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
        const key = a.slice(2);
        if (['apply', 'link-sessions'].includes(key)) out[key] = true;
        else out[key] = argv[++i];
    }
    return out;
}

// ----------------------------------------------------------------------------- CSV

/**
 * Normalise a header: lower case, anything not a letter or digit becomes `_`.
 * `Height Off Bottom` -> `height_off_bottom`, `Line_ID` -> `line_id`.
 *
 * @param {string} h - Header as Access wrote it.
 * @returns {string}
 */
function headerKey(h) {
    return h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/**
 * Stream the records of an Access CSV export.
 *
 * Access writes Windows-1252, quotes text, doubles a quote inside one, and can put a
 * line break inside a quoted note -- so this reads character by character rather than
 * by line. Yields one object per row, keyed by {@link headerKey}.
 *
 * @param {string} file - Path to the CSV.
 * @yields {Object}
 */
async function* readCsv(file) {
    const decoder = new TextDecoder('windows-1252');
    let header = null;
    let field = '';
    let row = [];
    let quoted = false;
    let pendingQuote = false;

    const finishRow = () => {
        row.push(field);
        field = '';
        const r = row;
        row = [];
        if (!header) { header = r.map(headerKey); return null; }
        if (r.length === 1 && r[0] === '') return null;
        const o = {};
        header.forEach((k, i) => { o[k] = r[i] ?? ''; });
        return o;
    };

    for await (const chunk of fs.createReadStream(file)) {
        const text = decoder.decode(chunk, { stream: true });
        const ready = [];
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (pendingQuote) {
                pendingQuote = false;
                if (c === '"') { field += '"'; continue; }
                quoted = false;
            }
            if (quoted) {
                // A line break inside a note is kept, as \n rather than Windows' \r\n.
                if (c === '"') pendingQuote = true;
                else if (c !== '\r') field += c;
                continue;
            }
            if (c === '"') { quoted = true; continue; }
            if (c === ',') { row.push(field); field = ''; continue; }
            if (c === '\r') continue;
            if (c === '\n') { const r = finishRow(); if (r) ready.push(r); continue; }
            field += c;
        }
        for (const r of ready) yield r;
    }
    if (field !== '' || row.length) { const r = finishRow(); if (r) yield r; }
}

/**
 * Find a table's CSV by any of its names (Access names differ between deliverables).
 *
 * @param {string} dir - Export directory.
 * @param {Array<string>} names - Candidate file stems.
 * @returns {string|null}
 */
function findCsv(dir, names) {
    for (const n of names) {
        const f = path.join(dir, `${n}.csv`);
        if (fs.existsSync(f)) return f;
    }
    return null;
}

// ----------------------------------------------------------------------------- values

const num = (v) => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
};
const text = (v) => {
    const s = (v ?? '').trim();
    return s === '' ? null : s;
};
const bool = (v) => ['1', '-1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());

/** UTC seconds since 2000-01-01 (CAMPA's `Sec`) as a Date. */
const EPOCH_2000 = Date.UTC(2000, 0, 1);
const fromSec = (v) => {
    const n = num(v);
    return n === null ? null : new Date(EPOCH_2000 + Math.round(n) * 1000);
};

/** Access's `M/D/YYYY H:MM:SS`, read as UTC. */
function fromAccessDate(v) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}):(\d{2}))?$/.exec((v ?? '').trim());
    if (!m) return null;
    return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
}

/** The UTM zone a longitude falls in; CAMPA stores eastings without one. */
const utmZone = (lon) => (lon === null ? null : Math.floor((lon + 180) / 6) + 1);

/** `Pull/Off`, `Stop/Pull` ... one segment type per part. */
const segmentTypes = (v) => [...new Set(String(v ?? '').split('/').map((s) => s.trim().toLowerCase()).filter(Boolean))];

/** `SALT7` -> `SALT 7`: the project name a Gulf cruise is recorded under in MARP. */
const gulfProjectName = (cruise) => String(cruise).replace(/\s+/g, '').replace(/^([A-Za-z]+)(\d+)$/, (_, a, d) => `${a.toUpperCase()} ${d}`);

// ----------------------------------------------------------------------------- report

const report = {
    counts: {},
    problems: [],
    add(key, n = 1) { this.counts[key] = (this.counts[key] || 0) + n; },
    problem(msg) { if (this.problems.length < 200) this.problems.push(msg); else this.add('problems not listed'); },
};

// ----------------------------------------------------------------------------- database

/**
 * Run a statement inside the load's transaction.
 *
 * @param {Object} t - Transaction.
 * @param {string} sql - SQL with :named replacements.
 * @param {Object} [replacements]
 * @returns {Promise<Array<Object>>}
 */
const q = (t, sql, replacements = {}) => sequelize.query(sql, { transaction: t, type: QueryTypes.SELECT, replacements });

/**
 * Seed sites, areas and site_areas from the reviewed list. Idempotent.
 *
 * Gulf: site -> locality -> region. CAMPA: site -> location -> MPA group ->
 * implementation region, and separately -> long-term region. A site links to the
 * lowest area of each chain.
 *
 * @param {Object} t - Transaction.
 * @param {Object} seed - Parsed sites.json.
 * @returns {Promise<Map<string, number>>} Site code -> site id.
 */
async function seedSites(t, seed) {
    const kinds = new Map((await q(t, 'SELECT id, key FROM area_kinds')).map((k) => [k.key, k.id]));
    const areaIds = new Map();

    async function area(kind, name, parentId = null, year = null) {
        if (!name) return parentId;
        const k = `${kind}|${name}`;
        if (areaIds.has(k)) return areaIds.get(k);
        const [row] = await q(t,
            `INSERT INTO areas (area_kind_id, name, parent_area_id, implementation_year)
             VALUES (:kind, :name, :parent, :year)
             ON CONFLICT (area_kind_id, name) DO UPDATE SET name = EXCLUDED.name
             RETURNING id, parent_area_id, (xmax = 0) AS inserted`,
            { kind: kinds.get(kind), name, parent: parentId, year });
        if (row.inserted) report.add('areas added');
        if (!row.inserted && parentId !== null && row.parent_area_id !== parentId) {
            report.problem(`area ${kind} "${name}" already has a different parent; kept the first`);
        }
        areaIds.set(k, row.id);
        return row.id;
    }

    const siteIds = new Map();
    for (const s of seed.sites) {
        const [row] = await q(t,
            `INSERT INTO sites (code, name, designation, protection_type)
             VALUES (:code, :name, :designation, :protection)
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, designation = EXCLUDED.designation,
                    protection_type = EXCLUDED.protection_type, updated_at = NOW()
             RETURNING id, (xmax = 0) AS inserted`,
            { code: s.code, name: s.name, designation: s.designation, protection: s.protection_type });
        report.add(row.inserted ? 'sites added' : 'sites already present');
        siteIds.set(s.code, row.id);

        const lowest = [];
        if (s.program === 'gulf') {
            const region = await area('region', s.region);
            lowest.push(await area('locality', s.locality, region));
        } else {
            const impl = await area('implementation_region', s.implementation_region, null, s.implementation_year);
            const group = await area('mpa_group', s.mpa_group, impl);
            lowest.push(await area('locality', s.locality, group));
            lowest.push(await area('long_term_region', s.long_term_region));
        }
        for (const areaId of lowest.filter((x) => x !== null && x !== undefined)) {
            await q(t, 'INSERT INTO site_areas (site_id, area_id) VALUES (:site, :area) ON CONFLICT DO NOTHING',
                { site: row.id, area: areaId });
        }
    }
    return siteIds;
}

/**
 * Resolve a site as written in a source file to its site id.
 *
 * @param {Object} lookup - { byKey: Map, siteIds: Map }.
 * @param {string} program - 'campa' | 'gulf'.
 * @param {string} site - Site as written.
 * @param {string|null} label - Label as written (Gulf only).
 * @returns {number|null}
 */
function resolveSite(lookup, program, site, label) {
    const key = `${program}|${(site ?? '').trim()}|${(label ?? '').trim()}`;
    if (!lookup.byKey.has(key)) {
        report.problem(`no reviewed spelling for ${program} site "${site}" label "${label ?? ''}"`);
        return null;
    }
    const code = lookup.byKey.get(key);
    return code ? lookup.siteIds.get(code) ?? null : null;
}

async function vehicleId(t, name) {
    if (!name) return null;
    const [row] = await q(t,
        `INSERT INTO vehicles (name) VALUES (:name) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        { name });
    return row.id;
}

async function importId(t, source, layout) {
    const [row] = await q(t,
        `INSERT INTO imports (source_file, source_sha256, layout) VALUES (:file, :sha, :layout)
         ON CONFLICT (source_sha256) DO UPDATE SET source_file = EXCLUDED.source_file
         RETURNING id, (xmax = 0) AS inserted`,
        { file: source.source_file, sha: source.source_sha256, layout });
    report.add(row.inserted ? 'imports added' : 'imports already present');
    return row.id;
}

async function projectByName(t, name) {
    const [p] = await q(t,
        `SELECT project_id FROM projects WHERE name = :name
         UNION ALL SELECT project_id FROM project_aliases WHERE alias = :name LIMIT 1`, { name });
    return p ? p.project_id : null;
}

async function upsertDive(t, d) {
    const [row] = await q(t,
        `INSERT INTO dives (project_id, dive_number, vehicle_id, vehicle_dive_number, site_id, start_utc, end_utc, notes, import_id, source_id)
         VALUES (:project, :dive, :vehicle, :vdn, :site, :start, :end, :notes, :import, :source)
         ON CONFLICT (project_id, dive_number) DO UPDATE SET
            vehicle_id = COALESCE(EXCLUDED.vehicle_id, dives.vehicle_id),
            vehicle_dive_number = COALESCE(EXCLUDED.vehicle_dive_number, dives.vehicle_dive_number),
            site_id = COALESCE(EXCLUDED.site_id, dives.site_id),
            start_utc = COALESCE(EXCLUDED.start_utc, dives.start_utc),
            end_utc = COALESCE(EXCLUDED.end_utc, dives.end_utc),
            notes = COALESCE(EXCLUDED.notes, dives.notes),
            import_id = EXCLUDED.import_id, source_id = COALESCE(EXCLUDED.source_id, dives.source_id)
         RETURNING id, (xmax = 0) AS inserted`,
        {
            project: d.project, dive: d.dive, vehicle: d.vehicle ?? null, vdn: d.vehicleDiveNumber ?? null,
            site: d.site ?? null, start: d.start ?? null, end: d.end ?? null, notes: d.notes ?? null,
            import: d.import, source: d.source ?? null,
        });
    report.add(row.inserted ? 'dives added' : 'dives already present');
    return row.id;
}

async function upsertTransect(t, x) {
    const [row] = await q(t,
        `INSERT INTO transects (dive_id, label, kind, site_id, start_utc, end_utc, do_not_process, notes, import_id, source_id)
         VALUES (:dive, :label, :kind, :site, :start, :end, :dnp, :notes, :import, :source)
         ON CONFLICT (dive_id, label) DO UPDATE SET kind = EXCLUDED.kind, site_id = EXCLUDED.site_id,
            start_utc = EXCLUDED.start_utc, end_utc = EXCLUDED.end_utc, do_not_process = EXCLUDED.do_not_process,
            notes = EXCLUDED.notes, import_id = EXCLUDED.import_id, source_id = EXCLUDED.source_id
         RETURNING id, (xmax = 0) AS inserted`,
        {
            dive: x.dive, label: x.label, kind: x.kind, site: x.site, start: x.start, end: x.end,
            dnp: x.doNotProcess, notes: x.notes, import: x.import, source: x.source,
        });
    report.add(row.inserted ? 'transects added' : 'transects already present');
    return row.id;
}

async function insertSegments(t, transectId, types, s) {
    if (!s.start) { report.problem(`segment ${s.source} has no start time; skipped`); return; }
    for (const type of types) {
        if (!['stop', 'pull', 'off', 'sample'].includes(type)) {
            report.problem(`segment ${s.source}: unknown type "${type}"; skipped`);
            continue;
        }
        const [row] = await q(t,
            `INSERT INTO transect_segments (transect_id, type, start_utc, end_utc, notes, import_id, source_id)
             VALUES (:transect, :type, :start, :end, :notes, :import, :source)
             ON CONFLICT (transect_id, type, start_utc) DO NOTHING RETURNING id`,
            { transect: transectId, type, start: s.start, end: s.end, notes: s.notes, import: s.import, source: s.source });
        report.add(row ? 'segments added' : 'segments already present');
    }
}

/** Position columns, in insert order, with their PostgreSQL array types. */
const POSITION_COLUMNS = [
    ['dive_id', 'int'], ['recorded_at', 'timestamptz'], ['latitude', 'float8'], ['longitude', 'float8'],
    ['utm_zone', 'int2'], ['easting', 'float8'], ['northing', 'float8'], ['easting_raw', 'float8'],
    ['northing_raw', 'float8'], ['depth_m', 'float8'], ['heading', 'float8'], ['pitch', 'float8'],
    ['roll', 'float8'], ['camera_tilt', 'float8'], ['altitude_m', 'float8'], ['forward_range_m', 'float8'],
    ['temperature', 'float8'], ['conductivity', 'float8'], ['total_dissolved_solids', 'float8'],
    ['salinity', 'float8'], ['specific_gravity', 'float8'], ['dissolved_oxygen', 'float8'],
    ['o2_saturation', 'float8'], ['import_id', 'int'], ['source_id', 'int'],
];

/**
 * Buffers position rows and writes them in batches. A second within a dive already
 * present is skipped, so a re-run adds nothing; a second repeated within one source
 * file is counted separately.
 */
class PositionWriter {
    constructor(t) { this.t = t; this.rows = []; this.seen = new Set(); }

    async add(r) {
        if (!r.dive_id || !r.recorded_at) { report.add('positions without dive or time; skipped'); return; }
        const k = `${r.dive_id}|${r.recorded_at.getTime()}`;
        if (this.seen.has(k)) { report.add('positions repeating a second in the source; skipped'); return; }
        this.seen.add(k);
        this.rows.push(r);
        if (this.rows.length >= BATCH) await this.flush();
    }

    async flush() {
        if (!this.rows.length) return;
        const bind = POSITION_COLUMNS.map(([c]) => this.rows.map((r) => (r[c] === undefined ? null : r[c])));
        const cols = POSITION_COLUMNS.map(([c]) => c).join(', ');
        const arrays = POSITION_COLUMNS.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ');
        const [, meta] = await sequelize.query(
            `INSERT INTO position_samples (${cols}) SELECT * FROM unnest(${arrays})
             ON CONFLICT (dive_id, recorded_at) DO NOTHING`,
            { transaction: this.t, bind });
        const inserted = typeof meta === 'number' ? meta : (meta?.rowCount ?? 0);
        report.add('positions added', inserted);
        report.add('positions already present', this.rows.length - inserted);
        this.rows = [];
    }
}

// ----------------------------------------------------------------------------- CAMPA

async function loadCampa(t, dir, projectName, source, lookup) {
    const project = await projectByName(t, projectName);
    if (!project) throw new Error(`project "${projectName}" is not in this database`);
    const imp = await importId(t, source, 'campa');
    const beagle = await vehicleId(t, 'Beagle');

    const linesCsv = findCsv(dir, ['Line_TCs', 'List_Line_TCs']);
    const stopsCsv = findCsv(dir, ['Stops_Pulls_Offs']);
    const posCsv = findCsv(dir, ['Data_ROVpositionAnalysis']);
    if (!linesCsv || !posCsv) throw new Error(`${dir} has no line or position table`);

    const lines = [];
    for await (const r of readCsv(linesCsv)) lines.push(r);
    const dives = new Map();
    const dive = async (n) => {
        const key = String(n).trim();
        if (!dives.has(key)) dives.set(key, await upsertDive(t, { project, dive: key, vehicle: beagle, import: imp }));
        return dives.get(key);
    };

    const transects = new Map(); // "dive_line" -> transect id
    for (const r of lines) {
        const diveId = await dive(r.dive);
        const label = text(r.line);
        transects.set(`${String(r.dive).trim()}_${label}`, await upsertTransect(t, {
            dive: diveId, label, kind: 'survey', site: resolveSite(lookup, 'campa', r.site, null),
            start: fromSec(r.bsec), end: fromSec(r.esec), doNotProcess: bool(r.do_not_process),
            notes: text(r.note), import: imp, source: num(r.id),
        }));
    }
    // "25_4B is a continuation of 24_4": link the later pass to the one it continues.
    for (const r of lines) {
        const m = /(\S+)\s+is a continuation of\s+(\S+)/i.exec(r.note ?? '');
        if (!m) continue;
        const later = transects.get(m[1]);
        const earlier = transects.get(m[2]);
        if (later && earlier) {
            await q(t, 'UPDATE transects SET continues_transect_id = :e WHERE id = :l', { e: earlier, l: later });
            report.add('transects linked to the one they continue');
        } else report.problem(`continuation "${m[0]}" names a line not in the file`);
    }

    if (stopsCsv) {
        for await (const r of readCsv(stopsCsv)) {
            const lid = text(r.line_id) ?? `${String(r.dive).trim()}_${text(r.line)}`;
            const tid = transects.get(lid);
            if (!tid) { report.problem(`stop ${r.id} on line ${lid}, which is not in the line table`); continue; }
            await insertSegments(t, tid, segmentTypes(r.type),
                { start: fromSec(r.bsec), end: fromSec(r.esec), notes: text(r.note), import: imp, source: num(r.id) });
        }
    }

    const writer = new PositionWriter(t);
    for await (const r of readCsv(posCsv)) {
        const lon = num(r.lon);
        await writer.add({
            dive_id: await dive(r.dive), recorded_at: fromSec(r.sec), latitude: num(r.lat), longitude: lon,
            utm_zone: utmZone(lon), easting: num(r.x), northing: num(r.y), depth_m: num(r.depth),
            heading: num(r.heading), pitch: num(r.pitch), altitude_m: num(r.down_range),
            forward_range_m: num(r.forward_range), temperature: num(r.temperature),
            conductivity: num(r.conductivity), total_dissolved_solids: num(r.tds), salinity: num(r.salinity),
            specific_gravity: num(r.specificgravity), dissolved_oxygen: num(r.do), o2_saturation: num(r.o2saturation),
            import_id: imp, source_id: num(r.id),
        });
        report.add('position rows read');
    }
    await writer.flush();

    // CAMPA has no dive table: a dive spans its first to its last recorded second or line.
    await q(t,
        `UPDATE dives d SET start_utc = LEAST(x.p0, x.t0), end_utc = GREATEST(x.p1, x.t1)
           FROM (SELECT d2.id,
                        (SELECT MIN(recorded_at) FROM position_samples p WHERE p.dive_id = d2.id) p0,
                        (SELECT MAX(recorded_at) FROM position_samples p WHERE p.dive_id = d2.id) p1,
                        (SELECT MIN(start_utc) FROM transects x WHERE x.dive_id = d2.id) t0,
                        (SELECT MAX(end_utc) FROM transects x WHERE x.dive_id = d2.id) t1
                   FROM dives d2 WHERE d2.project_id = :project) x
          WHERE d.id = x.id`, { project });
    return [project];
}

// ----------------------------------------------------------------------------- Gulf

async function loadGulf(t, dir, source, lookup) {
    const imp = await importId(t, source, 'gulf');
    const divesCsv = findCsv(dir, ['Dive_TCs']);
    const transectsCsv = findCsv(dir, ['Transect_TCs']);
    const stopsCsv = findCsv(dir, ['Stops_Pulls_Off_Transect']);
    const posCsv = findCsv(dir, ['Position_All']);
    if (!divesCsv || !transectsCsv || !posCsv) throw new Error(`${dir} is missing Dive_TCs, Transect_TCs or Position_All`);

    const transectRows = [];
    for await (const r of readCsv(transectsCsv)) transectRows.push(r);
    const divesWithTransects = new Set(transectRows.map((r) => text(r.eventid)));

    const projects = new Map(); // cruise name -> project id
    const project = async (cruise) => {
        const name = gulfProjectName(cruise);
        if (!projects.has(name)) {
            const id = await projectByName(t, name);
            if (!id) report.problem(`cruise ${cruise}: no project "${name}" in this database; its dives are skipped`);
            projects.set(name, id);
        }
        return projects.get(name);
    };

    const dives = new Map(); // EventID -> dive id
    for await (const r of readCsv(divesCsv)) {
        const pid = await project(r.cruisename);
        if (!pid) continue;
        await q(t, 'UPDATE projects SET cruise_id = :c, vessel = :v WHERE project_id = :p',
            { c: text(r.cruiseid), v: text(r.vessel), p: pid });
        const ev = text(r.eventid);
        dives.set(ev, await upsertDive(t, {
            project: pid, dive: text(r.cruisedivenumber), vehicle: await vehicleId(t, text(r.vehiclename)),
            vehicleDiveNumber: num(r.rovdivenumber),
            // Site on the dive only when no transect says where it was.
            site: divesWithTransects.has(ev) ? null : resolveSite(lookup, 'gulf', r.site, r.label),
            start: fromAccessDate(r.startdate_time), end: fromAccessDate(r.enddate_time),
            notes: text(r.notes), import: imp, source: num(r.id),
        }));
    }

    const transects = new Map(); // TransectID -> transect id
    for (const r of transectRows) {
        const diveId = dives.get(text(r.eventid));
        if (!diveId) { report.problem(`transect ${r.transectid}: dive ${r.eventid} not loaded`); continue; }
        const label = text(r.transectnumber);
        transects.set(text(r.transectid), await upsertTransect(t, {
            dive: diveId, label, kind: /^transit/i.test(label) ? 'transit' : 'survey',
            site: resolveSite(lookup, 'gulf', r.site, r.label),
            start: fromAccessDate(r.startdate_time), end: fromAccessDate(r.enddate_time),
            doNotProcess: false, notes: text(r.notes), import: imp, source: num(r.id),
        }));
    }

    if (stopsCsv) {
        for await (const r of readCsv(stopsCsv)) {
            const tid = transects.get(text(r.transectid));
            if (!tid) { report.problem(`stop ${r.id} on transect ${r.transectid}, which is not loaded`); continue; }
            await insertSegments(t, tid, segmentTypes(r.stops_pulls_off_transect), {
                start: fromAccessDate(r.startdate_time), end: fromAccessDate(r.enddate_time),
                notes: text(r.notes), import: imp, source: num(r.id),
            });
        }
    }

    const writer = new PositionWriter(t);
    for await (const r of readCsv(posCsv)) {
        report.add('position rows read');
        const diveId = dives.get(text(r.eventid));
        if (!diveId) { report.add('positions on a dive not loaded; skipped'); continue; }
        await writer.add({
            dive_id: diveId, recorded_at: fromAccessDate(r.date_time), latitude: num(r.latitude),
            longitude: num(r.longitude), utm_zone: num(r.zone_utm), easting: num(r.eastings), northing: num(r.northings),
            easting_raw: num(r.eastings_raw), northing_raw: num(r.northings_raw), depth_m: num(r.depthinmeters),
            heading: num(r.heading), pitch: num(r.rov_pitch), roll: num(r.rov_roll),
            camera_tilt: num(r.forward_camera_tilt), altitude_m: num(r.height_off_bottom),
            forward_range_m: num(r.rangeforward), temperature: num(r.temp), import_id: imp, source_id: num(r.id),
        });
    }
    await writer.flush();
    return [...projects.values()].filter(Boolean);
}

// ----------------------------------------------------------------------------- sessions

/**
 * Link sessions to their transect (R6).
 *
 * Recomputed from scratch on every run, so a corrected rule corrects old links too.
 *
 * First by project + dive + line, exactly as written. Then by the decisions recorded in
 * `seed-data/position-data/session-links.json`. Then, for sessions that still
 * have none, by time: the session's observations carry a UTC time of day (`tc`), and
 * a transect whose window holds at least 90% of them -- and no other transect holding
 * as many -- is its transect. The search stays inside the session's own dive when that
 * dive exists; it crosses dives only when the video's file name gives a date
 * (`20240727_154643 Fwd.mp4`), because a time of day alone also fits other days.
 * Marine debris is recorded per dive, not per transect, and is never linked.
 * Anything left is reported, never guessed.
 *
 * @param {Object} t - Transaction.
 * @param {Array<number>} projectIds - Projects to link; empty means every project with dives.
 */
async function linkSessions(t, projectIds) {
    const scope = projectIds.length ? 'AND s.project_id IN (:projects)' : 'AND s.project_id IN (SELECT project_id FROM dives)';
    const r = { projects: projectIds.length ? projectIds : [0] };

    await q(t, `UPDATE sessions s SET transect_id = NULL WHERE s.transect_id IS NOT NULL ${scope} RETURNING s.session_id`, r);

    const exact = await q(t,
        `UPDATE sessions s SET transect_id = x.id
           FROM transects x JOIN dives d ON d.id = x.dive_id
          WHERE d.project_id = s.project_id AND d.dive_number = s.dive AND x.label = s.line
            AND s.type <> 'MarineDebris' ${scope}
         RETURNING s.session_id`, r);
    report.add('sessions linked by dive and line', exact.length);

    // Decided links, recorded in seed data so a re-run keeps them.
    const decided = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
    for (const group of decided.links) {
        for (const l of group.sessions) {
            const linked = await q(t,
                `UPDATE sessions s SET transect_id = x.id
                   FROM transects x JOIN dives d ON d.id = x.dive_id JOIN projects p ON p.project_id = d.project_id
                  WHERE p.name = :project AND s.project_id = p.project_id
                    AND trim(s.dive) = :dive AND trim(s.line) = :line
                    AND d.dive_number = :tdive AND x.label = :label
                    AND s.transect_id IS NULL AND s.type <> 'MarineDebris' ${scope}
                 RETURNING s.session_id`,
                { ...r, project: group.project, dive: l.dive, line: l.line, tdive: l.transect_dive, label: l.transect });
            report.add('sessions linked by a recorded decision', linked.length);
        }
    }

    const byTime = await q(t,
        `WITH obs AS (
            SELECT s.session_id, s.project_id, s.dive, o.tc::time AS tod,
                   to_date(substring(o.video_source FROM '^(\\d{8})'), 'YYYYMMDD') AS vdate,
                   EXISTS (SELECT 1 FROM dives d0 WHERE d0.project_id = s.project_id AND d0.dive_number = s.dive) AS own_dive
              FROM sessions s JOIN observations o ON o.session_id = s.session_id
             WHERE s.transect_id IS NULL AND s.type <> 'MarineDebris'
               AND o.tc ~ '^\\d{2}:\\d{2}:\\d{2}$' ${scope}),
         n AS (SELECT session_id, COUNT(*) total FROM obs GROUP BY 1),
         hits AS (
            SELECT obs.session_id, x.id AS transect_id, COUNT(*) AS inside
              FROM obs
              JOIN dives d ON d.project_id = obs.project_id
              JOIN transects x ON x.dive_id = d.id AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
             WHERE (CASE WHEN obs.own_dive THEN d.dive_number = obs.dive ELSE obs.vdate IS NOT NULL END)
               AND (obs.vdate IS NULL OR obs.vdate IN ((x.start_utc AT TIME ZONE 'UTC')::date, (x.end_utc AT TIME ZONE 'UTC')::date))
               AND CASE WHEN (x.start_utc AT TIME ZONE 'UTC')::time <= (x.end_utc AT TIME ZONE 'UTC')::time
                        THEN obs.tod BETWEEN (x.start_utc AT TIME ZONE 'UTC')::time AND (x.end_utc AT TIME ZONE 'UTC')::time
                        ELSE obs.tod >= (x.start_utc AT TIME ZONE 'UTC')::time OR obs.tod <= (x.end_utc AT TIME ZONE 'UTC')::time END
             GROUP BY 1, 2),
         ranked AS (
            SELECT h.*, n.total, ROW_NUMBER() OVER (PARTITION BY h.session_id ORDER BY h.inside DESC) rk,
                   LEAD(h.inside) OVER (PARTITION BY h.session_id ORDER BY h.inside DESC) runner_up
              FROM hits h JOIN n USING (session_id))
         UPDATE sessions s SET transect_id = ranked.transect_id
           FROM ranked
          WHERE ranked.session_id = s.session_id AND ranked.rk = 1
            AND ranked.inside >= 0.9 * ranked.total AND COALESCE(ranked.runner_up, 0) < ranked.inside
         RETURNING s.session_id`, r);
    report.add('sessions linked by observation time', byTime.length);

    const left = await q(t,
        `SELECT p.name, s.session_id, s.dive, s.line, s.type,
                (SELECT COUNT(*) FROM observations o WHERE o.session_id = s.session_id) AS observations
           FROM sessions s JOIN projects p ON p.project_id = s.project_id
          WHERE s.transect_id IS NULL AND s.type <> 'MarineDebris' ${scope}
          ORDER BY 1, 3, 4`, r);
    report.add('sessions left without a transect', left.length);
    report.unlinked = left;
}

// ----------------------------------------------------------------------------- main

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const apply = Boolean(args.apply);
    // The report is the output; a line per statement would bury it.
    sequelize.options.logging = false;
    const seed = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'));
    const lookup = { byKey: new Map(seed.spellings.map((s) => [`${s.program}|${s.site ?? ''}|${s.label ?? ''}`, s.code])) };

    const started = Date.now();
    const t = await sequelize.transaction();
    try {
        let projects = [];
        if (!args['link-sessions'] || args.layout) {
            if (!['campa', 'gulf'].includes(args.layout)) throw new Error('--layout campa|gulf is required');
            if (!args.csv) throw new Error('--csv <export directory> is required');
            const source = JSON.parse(fs.readFileSync(path.join(args.csv, 'source.json'), 'utf8').replace(/^﻿/, ''));
            lookup.siteIds = await seedSites(t, seed);
            if (args.layout === 'campa') {
                if (!args.project) throw new Error('--project is required for a CAMPA file');
                projects = await loadCampa(t, args.csv, args.project, source, lookup);
            } else {
                projects = await loadGulf(t, args.csv, source, lookup);
            }
        }
        await linkSessions(t, projects);

        if (apply) await t.commit();
        else await t.rollback();
    } catch (err) {
        await t.rollback();
        throw err;
    }

    console.log(apply ? '\nApplied.' : '\nDry run: everything below was done and then rolled back. Add --apply to keep it.');
    for (const [k, v] of Object.entries(report.counts)) console.log(`  ${k.padEnd(52)} ${v}`);
    if (report.problems.length) {
        console.log('\nProblems:');
        for (const p of report.problems) console.log(`  - ${p}`);
    }
    if (report.unlinked?.length) {
        console.log('\nSessions with no transect:');
        for (const s of report.unlinked) {
            console.log(`  ${s.name.padEnd(12)} session ${String(s.session_id).padEnd(6)} dive ${String(s.dive).padEnd(6)} line ${String(s.line).padEnd(10)} ${s.type.padEnd(14)} ${s.observations} observations`);
        }
    }
    console.log(`\n${((Date.now() - started) / 1000).toFixed(1)} s`);
}

if (require.main === module) {
    main()
        .then(() => sequelize.close())
        .catch(async (err) => {
            console.error(err.stack || err.message);
            await sequelize.close();
            process.exit(1);
        });
}

module.exports = { readCsv, headerKey, fromSec, fromAccessDate, segmentTypes, gulfProjectName, utmZone };
