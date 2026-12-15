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
 * - `mbnms` -- MBNMS 2013. Dive, line; time is `sec` (UTC seconds since 2000); a CTD table.
 * - `noaa` -- NOAA Express 2018. Lines with transects inside them; time is a date plus a
 *   time of day (UTC); a CTD table.
 * - `ocnms` -- OCNMS 2019. Dives, lines and transects; a date plus a time of day; a CTD
 *   table. Its latitude and longitude were converted from UTM in the wrong zone and are
 *   recalculated here from its UTM coordinates (zone 10).
 *
 * A project the file names that MARP does not have is created (MBNMS 2013, OCNMS 2019).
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
 *   node scripts/load-position-data.js --layout mbnms|noaa|ocnms --project "<name>" --csv <dir> [--apply]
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

/**
 * A date column and a time-of-day column as one UTC moment. Access writes a date as
 * `M/D/YYYY 0:00:00` and a time as `12/30/1899 H:MM:SS` (or `H:MM:SS`); the date comes from
 * the first, the time from the second.
 *
 * @param {string} date
 * @param {string} time
 * @returns {Date|null}
 */
function fromDateAndTime(date, time) {
    const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec((date ?? '').trim());
    const t = /(\d{1,2}):(\d{2}):(\d{2})\s*$/.exec((time ?? '').trim());
    if (!d || !t) return null;
    return new Date(Date.UTC(+d[3], +d[1] - 1, +d[2], +t[1], +t[2], +t[3]));
}

/** An end that reads earlier than its start crossed midnight: the next day. */
const endAfter = (start, end) => (start && end && end < start ? new Date(end.getTime() + 86400000) : end);

/**
 * UTM easting and northing (WGS84, northern hemisphere) to latitude and longitude.
 * Snyder's inverse series, accurate to well under a metre across a zone -- far finer than
 * the positions it converts.
 *
 * @param {number} easting
 * @param {number} northing
 * @param {number} zone
 * @returns {{lat: number, lon: number}|null}
 */
function utmToLatLon(easting, northing, zone) {
    if (easting === null || northing === null || !zone) return null;
    const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996;
    const e2 = f * (2 - f), ep2 = e2 / (1 - e2);
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const x = easting - 500000, y = northing;
    const mu = y / k0 / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256));
    const phi1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
        + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
        + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
    const sin = Math.sin(phi1), cos = Math.cos(phi1), tan = Math.tan(phi1);
    const n1 = a / Math.sqrt(1 - e2 * sin ** 2), t1 = tan ** 2, c1 = ep2 * cos ** 2;
    const r1 = a * (1 - e2) / (1 - e2 * sin ** 2) ** 1.5, d = x / (n1 * k0);
    const lat = phi1 - (n1 * tan / r1) * (d ** 2 / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4 / 24
        + (61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6 / 720);
    const lon = (d - (1 + 2 * t1 + c1) * d ** 3 / 6
        + (5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5 / 120) / cos;
    return { lat: lat * 180 / Math.PI, lon: (zone * 6 - 183) + lon * 180 / Math.PI };
}

/** The UTM zone a longitude falls in; CAMPA stores eastings without one. */
const utmZone = (lon) => (lon === null ? null : Math.floor((lon + 180) / 6) + 1);

/** Other spellings of a segment type. NOAA and OCNMS write "Off Transect" where the others write "Off". */
const SEGMENT_ALIASES = { 'off transect': 'off' };

/** `Pull/Off`, `Stop/Pull` ... one segment type per part. */
const segmentTypes = (v) => [...new Set(String(v ?? '').split('/').map((s) => s.trim().toLowerCase())
    .filter(Boolean).map((s) => SEGMENT_ALIASES[s] || s))];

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

/** A project by name, created when MARP does not have it (R13). */
async function projectOrCreate(t, name) {
    const found = await projectByName(t, name);
    if (found) return found;
    const [row] = await q(t,
        'INSERT INTO projects (name, "createdAt", "updatedAt") VALUES (:name, NOW(), NOW()) RETURNING project_id', { name });
    report.add('projects created');
    report.problem(`created project "${name}", which MARP did not have`);
    return row.project_id;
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
        `INSERT INTO transects (dive_id, label, kind, site_id, start_utc, end_utc, do_not_process, notes, import_id, source_id, parent_transect_id)
         VALUES (:dive, :label, :kind, :site, :start, :end, :dnp, :notes, :import, :source, :parent)
         ON CONFLICT (dive_id, kind, label) DO UPDATE SET site_id = EXCLUDED.site_id,
            start_utc = EXCLUDED.start_utc, end_utc = EXCLUDED.end_utc, do_not_process = EXCLUDED.do_not_process,
            notes = EXCLUDED.notes, import_id = EXCLUDED.import_id, source_id = EXCLUDED.source_id,
            parent_transect_id = EXCLUDED.parent_transect_id
         RETURNING id, (xmax = 0) AS inserted`,
        {
            dive: x.dive, label: x.label, kind: x.kind, site: x.site, start: x.start, end: x.end,
            dnp: Boolean(x.doNotProcess), notes: x.notes ?? null, import: x.import, source: x.source ?? null, parent: x.parent ?? null,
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

/** CTD columns, in insert order. */
const CTD_COLUMNS = [
    ['dive_id', 'int'], ['recorded_at', 'timestamptz'], ['temperature', 'float8'], ['conductivity', 'float8'],
    ['pressure', 'float8'], ['depth_m', 'float8'], ['dissolved_oxygen', 'float8'], ['oxygen_saturation', 'float8'],
    ['oxygen_percent', 'float8'], ['salinity', 'float8'], ['import_id', 'int'], ['source_id', 'int'],
];

/**
 * Buffers per-second rows and writes them in batches. A second within a dive already
 * present is skipped, so a re-run adds nothing; a second repeated within one source
 * file is counted separately.
 */
class PositionWriter {
    constructor(t, table = 'position_samples', columns = POSITION_COLUMNS, what = 'positions') {
        this.t = t; this.rows = []; this.seen = new Set(); this.table = table; this.columns = columns; this.what = what;
    }

    async add(r) {
        if (!r.dive_id || !r.recorded_at) { report.add(`${this.what} without dive or time; skipped`); return; }
        const k = `${r.dive_id}|${r.recorded_at.getTime()}`;
        if (this.seen.has(k)) { report.add(`${this.what} repeating a second in the source; skipped`); return; }
        this.seen.add(k);
        this.rows.push(r);
        if (this.rows.length >= BATCH) await this.flush();
    }

    async flush() {
        if (!this.rows.length) return;
        const bind = this.columns.map(([c]) => this.rows.map((r) => (r[c] === undefined ? null : r[c])));
        const cols = this.columns.map(([c]) => c).join(', ');
        const arrays = this.columns.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ');
        const [, meta] = await sequelize.query(
            `INSERT INTO ${this.table} (${cols}) SELECT * FROM unnest(${arrays})
             ON CONFLICT (dive_id, recorded_at) DO NOTHING`,
            { transaction: this.t, bind });
        const inserted = typeof meta === 'number' ? meta : (meta?.rowCount ?? 0);
        report.add(`${this.what} added`, inserted);
        report.add(`${this.what} already present`, this.rows.length - inserted);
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

// ----------------------------------------------------------------------------- MBNMS, NOAA, OCNMS

/**
 * Stops, pulls and samples in these files name a dive and a time but no transect: each
 * goes on the transect running at its start -- a survey or transit transect before a line.
 */
function containing(transects, diveId, at) {
    if (!at) return null;
    const on = transects.filter((x) => x.diveId === diveId && x.start && x.end && x.start <= at && at <= x.end);
    return (on.find((x) => x.kind !== 'line') || on[0] || null)?.id ?? null;
}

async function placeSegments(t, transects, rows, imp) {
    for (const r of rows) {
        const tid = containing(transects, r.diveId, r.start);
        if (!tid) { report.problem(`${r.types.join('/')} at ${r.start?.toISOString() ?? 'no time'} on dive ${r.dive}: no transect running then; skipped`); continue; }
        await insertSegments(t, tid, r.types, { start: r.start, end: r.end, notes: r.notes ?? null, import: imp, source: r.source ?? null });
    }
}

/** A dive spans its first to its last recorded second or transect, where its file gives no dive times. */
async function fillDiveSpans(t, project) {
    await q(t,
        `UPDATE dives d SET start_utc = COALESCE(d.start_utc, LEAST(x.p0, x.c0, x.t0)), end_utc = COALESCE(d.end_utc, GREATEST(x.p1, x.c1, x.t1))
           FROM (SELECT d2.id,
                        (SELECT MIN(recorded_at) FROM position_samples p WHERE p.dive_id = d2.id) p0,
                        (SELECT MAX(recorded_at) FROM position_samples p WHERE p.dive_id = d2.id) p1,
                        (SELECT MIN(recorded_at) FROM ctd_samples c WHERE c.dive_id = d2.id) c0,
                        (SELECT MAX(recorded_at) FROM ctd_samples c WHERE c.dive_id = d2.id) c1,
                        (SELECT MIN(start_utc) FROM transects x WHERE x.dive_id = d2.id) t0,
                        (SELECT MAX(end_utc) FROM transects x WHERE x.dive_id = d2.id) t1
                   FROM dives d2 WHERE d2.project_id = :project) x
          WHERE d.id = x.id`, { project });
}

/** One loader-side record of a transect, for placing segments and parents without a query. */
const remember = (list, id, diveId, kind, start, end, label) => { list.push({ id, diveId, kind, start, end, label }); return id; };

async function loadMbnms(t, dir, projectName, source, lookup) {
    const project = await projectOrCreate(t, projectName);
    const imp = await importId(t, source, 'mbnms');
    const dives = new Map(); const siteOf = new Map(); const transects = [];
    const dive = async (n) => {
        const key = String(n).trim();
        if (!dives.has(key)) dives.set(key, await upsertDive(t, { project, dive: key, import: imp }));
        return dives.get(key);
    };
    for await (const r of readCsv(findCsv(dir, ['List_DiveInfo']))) {
        siteOf.set(String(r.dive).trim(), resolveSite(lookup, 'mbnms', r.siteid, null));
        await dive(r.dive);
    }
    for await (const r of readCsv(findCsv(dir, ['List_LineTCs']))) {
        const diveId = await dive(r.dive);
        const label = text(r.line);
        const start = fromSec(r.bsec), end = endAfter(fromSec(r.bsec), fromSec(r.esec));
        // A transit leg is named for the line it leaves, with a trailing t ("PP07t").
        const kind = /\dt$/.test(label) || /transit/i.test(r.note ?? '') ? 'transit' : 'survey';
        remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind, site: siteOf.get(String(r.dive).trim()) ?? null, start, end,
            notes: text(r.note), import: imp, source: num(r.id),
        }), diveId, kind, start, end, label);
    }
    const stops = [];
    for await (const r of readCsv(findCsv(dir, ['List_StopsPulls']))) {
        stops.push({ dive: r.dive, diveId: await dive(r.dive), types: segmentTypes(r.type), start: fromSec(r.bsec),
            end: endAfter(fromSec(r.bsec), fromSec(r.esec)), notes: text(r.note), source: num(r.id) });
    }
    await placeSegments(t, transects, stops, imp);

    const writer = new PositionWriter(t);
    for await (const r of readCsv(findCsv(dir, ['Data_ROVposition']))) {
        report.add('position rows read');
        const lon = num(r.lon);
        await writer.add({
            dive_id: await dive(r.dive), recorded_at: fromSec(r.sec), latitude: num(r.lat), longitude: lon, utm_zone: utmZone(lon),
            easting: num(r.x), northing: num(r.y), depth_m: num(r.depth), heading: num(r.heading), pitch: num(r.pitch),
            altitude_m: num(r.altimeter_down), forward_range_m: num(r.range), temperature: num(r.temperature), import_id: imp,
        });
    }
    await writer.flush();
    const ctd = new PositionWriter(t, 'ctd_samples', CTD_COLUMNS, 'CTD readings');
    for await (const r of readCsv(findCsv(dir, ['Data_CTD']))) {
        report.add('CTD rows read');
        await ctd.add({
            dive_id: await dive(r.dive), recorded_at: fromSec(r.sec), temperature: num(r.temp_degc),
            conductivity: num(r.conductivity_secpermeter), pressure: num(r.pressure_straingauge_db), depth_m: num(r.depth_m),
            dissolved_oxygen: num(r.oxygen_sbe_mll), oxygen_percent: num(r.oxygen_sbe), oxygen_saturation: num(r.oxygen_saturation_mll),
            salinity: num(r.salinity_psu), import_id: imp,
        });
    }
    await ctd.flush();
    await fillDiveSpans(t, project);
    return [project];
}

async function loadNoaa(t, dir, projectName, source, lookup) {
    const project = await projectOrCreate(t, projectName);
    const imp = await importId(t, source, 'noaa');
    const dives = new Map(); const transects = [];
    const dive = async (n) => {
        const key = String(n).trim();
        if (!dives.has(key)) dives.set(key, await upsertDive(t, { project, dive: key, import: imp }));
        return dives.get(key);
    };
    // Lines first: each transect names the line it sits inside.
    const lineOf = new Map();
    for await (const r of readCsv(findCsv(dir, ['List_LineTCs']))) {
        const label = text(r.line);
        if (!label) { report.problem(`dive ${r.dive}: a line with no name; skipped`); continue; }
        const diveId = await dive(r.dive);
        const start = fromDateAndTime(r.b_date, r.btc), end = endAfter(start, fromDateAndTime(r.e_date || r.b_date, r.etc));
        const id = remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind: 'line', site: resolveSite(lookup, 'noaa', r.site, null), start, end,
            notes: text(r.note), import: imp,
        }), diveId, 'line', start, end, label);
        lineOf.set(`${String(r.dive).trim()}|${label}`, id);
    }
    for await (const r of readCsv(findCsv(dir, ['List_TransectTCs']))) {
        const diveId = await dive(r.dive);
        // Labelled as MARP's sessions name it: "1_T1" is dive 1, transect T1.
        const label = text((r.lineid || '').split('_').slice(1).join('_')) || text(r.transect)?.replace(/\s+/g, '');
        const start = fromDateAndTime(r.b_date, r.btc), end = endAfter(start, fromDateAndTime(r.e_date || r.b_date, r.etc));
        remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind: 'survey', site: resolveSite(lookup, 'noaa', r.site, null), start, end, import: imp,
            parent: lineOf.get(`${String(r.dive).trim()}|${text(r.line)}`) ?? null,
        }), diveId, 'survey', start, end, label);
    }
    const stops = [];
    for await (const r of readCsv(findCsv(dir, ['List_StopsPulls']))) {
        const start = fromDateAndTime(r.b_date, r.btc);
        stops.push({ dive: r.dive, diveId: await dive(r.dive), types: segmentTypes(r.type), start,
            end: endAfter(start, fromDateAndTime(r.e_date || r.b_date, r.etc)), source: num(r.id) });
    }
    await placeSegments(t, transects, stops, imp);

    const writer = new PositionWriter(t);
    for await (const r of readCsv(findCsv(dir, ['Data_ROVposition']))) {
        report.add('position rows read');
        const lon = num(r.longitude);
        await writer.add({
            dive_id: await dive(r.dive), recorded_at: fromDateAndTime(r.date, r.tc), latitude: num(r.lattitude), longitude: lon,
            utm_zone: utmZone(lon), easting: num(r.x), northing: num(r.y), depth_m: num(r.depth), heading: num(r.heading),
            pitch: num(r.pitch), altitude_m: num(r.down_range), forward_range_m: num(r.forward_range),
            temperature: num(r.temperature), import_id: imp,
        });
    }
    await writer.flush();
    const ctd = new PositionWriter(t, 'ctd_samples', CTD_COLUMNS, 'CTD readings');
    for await (const r of readCsv(findCsv(dir, ['Data_CTD']))) {
        report.add('CTD rows read');
        await ctd.add({
            dive_id: await dive(r.dive), recorded_at: fromDateAndTime(r.date, r.tc), temperature: num(r.temperature),
            conductivity: num(r.conductivity), depth_m: num(r.depth), dissolved_oxygen: num(r.oxygen),
            oxygen_saturation: num(r.oxygensaturation), oxygen_percent: num(r.oxygenpercent), salinity: num(r.salinity), import_id: imp,
        });
    }
    await ctd.flush();
    await fillDiveSpans(t, project);
    return [project];
}

/** OCNMS 2019's eastings and northings are UTM zone 10; its latitude and longitude were converted in zone 11. */
const OCNMS_ZONE = 10;

async function loadOcnms(t, dir, projectName, source, lookup) {
    const project = await projectOrCreate(t, projectName);
    const imp = await importId(t, source, 'ocnms');
    await q(t, 'UPDATE imports SET notes = :notes WHERE id = :imp', { imp, notes:
        'Latitude and longitude recalculated from the file\'s UTM easting and northing in zone 10. The file\'s own '
        + 'values were converted in zone 11 (about 6 degrees too far east, inland Washington); converting the stored '
        + 'easting and northing in zone 11 gives them back. Decided 2026-12-15, MARP_API#393 R16.' });
    const dives = new Map(); const siteOf = new Map(); const transects = [];
    const dive = async (n, extra = {}) => {
        const key = String(n).trim();
        if (!dives.has(key) || Object.keys(extra).length) dives.set(key, await upsertDive(t, { project, dive: key, import: imp, ...extra }));
        return dives.get(key);
    };
    const diveRows = [];
    for await (const r of readCsv(findCsv(dir, ['Dive_TCs']))) diveRows.push(r);
    const lineRows = [];
    for await (const r of readCsv(findCsv(dir, ['Line_TCs']))) lineRows.push(r);
    const transectRows = [];
    for await (const r of readCsv(findCsv(dir, ['Transect_TCs']))) transectRows.push(r);
    const withPasses = new Set([...lineRows, ...transectRows].map((r) => String(r.dive).trim()));

    for (const r of diveRows) {
        const start = fromDateAndTime(r.date, r.btc);
        const site = resolveSite(lookup, 'ocnms', r.site, null);
        siteOf.set(String(r.dive).trim(), site);
        await dive(r.dive, { start, end: endAfter(start, fromDateAndTime(r.date, r.etc)), notes: text(r.note),
            site: withPasses.has(String(r.dive).trim()) ? null : site });
    }
    for (const r of lineRows) {
        const diveId = await dive(r.dive);
        const start = fromDateAndTime(r.date, r.btc), end = endAfter(start, fromDateAndTime(r.date, r.etc));
        const label = text(r.line);
        remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind: 'line', site: resolveSite(lookup, 'ocnms', r.site, null) ?? siteOf.get(String(r.dive).trim()) ?? null,
            start, end, notes: text(r.note), import: imp,
        }), diveId, 'line', start, end, label);
    }
    for (const r of transectRows) {
        const diveId = await dive(r.dive);
        const start = fromDateAndTime(r.date, r.btc), end = endAfter(start, fromDateAndTime(r.date, r.etc));
        const parent = transects.find((x) => x.kind === 'line' && x.diveId === diveId && x.start <= start && start <= x.end);
        const label = text(r.transect);
        remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind: 'survey', site: siteOf.get(String(r.dive).trim()) ?? null, start, end,
            notes: text(r.note), import: imp, source: num(r.id), parent: parent?.id ?? null,
        }), diveId, 'survey', start, end, label);
    }
    const segments = [];
    for await (const r of readCsv(findCsv(dir, ['Stops_Pulls']))) {
        const start = fromDateAndTime(r.date, r.btc);
        segments.push({ dive: r.dive, diveId: await dive(r.dive), types: segmentTypes(r.type), start, end: endAfter(start, fromDateAndTime(r.date, r.etc)) });
    }
    for await (const r of readCsv(findCsv(dir, ['Collection_TCs']))) {
        const start = fromDateAndTime(r.date, r.btc);
        segments.push({ dive: r.dive, diveId: await dive(r.dive), types: ['sample'], start, end: endAfter(start, fromDateAndTime(r.date, r.etc)),
            notes: [text(r.sample) && `sample ${text(r.sample)}`, text(r.note)].filter(Boolean).join('; ') || null });
    }
    await placeSegments(t, transects, segments, imp);

    const writer = new PositionWriter(t);
    for await (const r of readCsv(findCsv(dir, ['ROV_Position']))) {
        report.add('position rows read');
        const fixed = utmToLatLon(num(r.x), num(r.y), OCNMS_ZONE);
        if (fixed) report.add('positions recalculated from UTM zone 10');
        await writer.add({
            dive_id: await dive(r.dive), recorded_at: fromDateAndTime(r.date, r.tc), latitude: fixed?.lat ?? null,
            longitude: fixed?.lon ?? null, utm_zone: OCNMS_ZONE, easting: num(r.x), northing: num(r.y), depth_m: num(r.depth),
            heading: num(r.heading), pitch: num(r.pitch), roll: num(r.roll), camera_tilt: num(r.tilt),
            altitude_m: num(r.down_range), forward_range_m: num(r.forward_range), temperature: num(r.temperature),
            import_id: imp, source_id: num(r.id),
        });
    }
    await writer.flush();
    const ctd = new PositionWriter(t, 'ctd_samples', CTD_COLUMNS, 'CTD readings');
    for await (const r of readCsv(findCsv(dir, ['CTD']))) {
        report.add('CTD rows read');
        await ctd.add({
            dive_id: await dive(r.dive), recorded_at: fromSec(r.sec) ?? fromDateAndTime(r.date, r.tc), temperature: num(r.temperature),
            conductivity: num(r.conductivity), pressure: num(r.pressure), depth_m: num(r.depth), dissolved_oxygen: num(r.oxygen),
            oxygen_percent: num(r.oxygenpercent), oxygen_saturation: num(r.oxygensaturation), salinity: num(r.salinity),
            import_id: imp, source_id: num(r.id),
        });
    }
    await ctd.flush();
    await fillDiveSpans(t, project);
    return [project];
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
          WHERE d.project_id = s.project_id AND d.dive_number = s.dive AND x.label = s.line AND x.kind <> 'line'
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
                    AND d.dive_number = :tdive AND x.label = :label AND x.kind <> 'line'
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
              JOIN transects x ON x.dive_id = d.id AND x.kind <> 'line' AND x.start_utc IS NOT NULL AND x.end_utc IS NOT NULL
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
            if (!['campa', 'gulf', 'mbnms', 'noaa', 'ocnms'].includes(args.layout)) throw new Error('--layout campa|gulf|mbnms|noaa|ocnms is required');
            if (!args.csv) throw new Error('--csv <export directory> is required');
            const source = JSON.parse(fs.readFileSync(path.join(args.csv, 'source.json'), 'utf8').replace(/^﻿/, ''));
            lookup.siteIds = await seedSites(t, seed);
            const loaders = { campa: loadCampa, mbnms: loadMbnms, noaa: loadNoaa, ocnms: loadOcnms };
            if (args.layout === 'gulf') {
                projects = await loadGulf(t, args.csv, source, lookup);
            } else {
                if (!args.project) throw new Error(`--project is required for a ${args.layout} file`);
                projects = await loaders[args.layout](t, args.csv, args.project, source, lookup);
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

module.exports = { readCsv, headerKey, fromSec, fromAccessDate, fromDateAndTime, endAfter, segmentTypes, gulfProjectName, utmZone, utmToLatLon };
