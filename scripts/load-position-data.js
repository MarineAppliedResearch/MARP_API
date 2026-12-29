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
 * - `persecond` -- the Stingray survey's one CSV, a row per second of video. See {@link loadPerSecond}.
 *
 * - `archive` -- CCMPA 2007-2009, CIAP 2014A-2016E, NCMPA 2014-15. Dive, line; time is `Sec`;
 *   a CTD table; and the video observations: fish, invertebrates, habitat, invertebrate patches.
 * - `cimpa` -- CIMPA 2005-2006 invertebrates and the CIMPA gorgonian video (2005-2014): video
 *   observations only, one project per year.
 *
 * A project the file names that MARP does not have is created (MBNMS 2013, OCNMS 2019).
 *
 * Observations read from a file become sessions and observations (one session per project,
 * dive, line, kind and processor), each recording in `observation_imports` the file, table
 * and row it came from. A processor who is not a MARP user becomes one, disabled, with no
 * way to sign in.
 *
 * `--package <dir>` imports a whole folder's exports, as `seed-data/position-data/
 * import-manifest.json` describes each file; that is the command for production. See
 * `scripts/export-access-tables.ps1 -Folder`.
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
 *   node scripts/load-position-data.js --rematch [--apply]
 *   node scripts/load-position-data.js --package <dir> [--only <file>] [--apply]
 *
 * `<dir>` is what the export script wrote, `source.json` included. A load links
 * sessions itself afterwards; `--link-sessions` on its own re-runs only that step.
 * `--rematch` gives imported observations a species once MARP has gained the one they name.
 *
 * @fileoverview Loader for processed ROV position data.
 * @module scripts/load-position-data
 */

'use strict';

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../model');
const videoClock = require('../service/video-clock.service');

const { QueryTypes } = db.Sequelize;
const { sequelize } = db;

const SITES_FILE = path.join(__dirname, '..', 'seed-data', 'position-data', 'sites.json');
/** Sessions linked to a transect by a person's decision, where dive and line cannot say. */
const LINKS_FILE = path.join(__dirname, '..', 'seed-data', 'position-data', 'session-links.json');
/** Every file in the biologists' folder and how it is imported (R17). */
const MANIFEST_FILE = path.join(__dirname, '..', 'seed-data', 'position-data', 'import-manifest.json');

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
        if (['apply', 'link-sessions', 'rematch'].includes(key)) out[key] = true;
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

/**
 * The zone a row's easting and northing are actually in. A survey keeps one zone across a
 * boundary -- CIMPA and CINMS write zone 11 west of 120 W, NOAA Express 2018 zone 10 east of
 * it -- so the zone the longitude falls in is wrong there. The neighbouring zone whose
 * conversion lands within 50 m of the row's own latitude and longitude is the one; with
 * nothing to check against, the longitude's zone.
 */
function utmZoneOf(easting, northing, lat, lon) {
    const own = utmZone(lon);
    if (own === null || easting === null || northing === null || lat === null) return own;
    const off = (z) => {
        const p = utmToLatLon(easting, northing, z);
        return p ? Math.hypot((p.lat - lat) * 111320, (p.lon - lon) * 111320 * Math.cos(lat * Math.PI / 180)) : Infinity;
    };
    if (off(own) < 50) return own;
    return [own - 1, own + 1].find((z) => off(z) < 50) ?? own;
}

/**
 * The time of day in an Access time field, as MARP's `tc` writes it: `12/30/1899 18:15:16`
 * (Access's date for a time with no date) -> `18:15:16`.
 */
function timeOfDay(v) {
    const m = /(\d{1,2}):(\d{2}):(\d{2})\s*$/.exec(String(v ?? '').trim());
    return m ? `${m[1].padStart(2, '0')}:${m[2]}:${m[3]}` : null;
}

/** Other spellings of a segment type. NOAA, OCNMS and CCMPA write "Off Transect" where the others write "Off". */
const SEGMENT_ALIASES = { 'off transect': 'off', snagged: 'snag' };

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
        if (!['stop', 'pull', 'off', 'sample', 'snag'].includes(type)) {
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
    // A third entry is the value a row that does not say takes: a reading is not suspect unless marked.
    ['suspect', 'bool', false],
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
        const bind = this.columns.map(([c, , unsaid = null]) => this.rows.map((r) => r[c] ?? unsaid));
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
            utm_zone: utmZoneOf(num(r.x), num(r.y), num(r.lat), lon), easting: num(r.x), northing: num(r.y), depth_m: num(r.depth),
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

async function loadGulf(t, dir, source, lookup, entry = null, aliases = {}) {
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
    await loadGulfObservations(t, dir, entry, imp, source, aliases);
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
            dive_id: await dive(r.dive), recorded_at: fromSec(r.sec), latitude: num(r.lat), longitude: lon, utm_zone: utmZoneOf(num(r.x), num(r.y), num(r.lat), lon),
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
            utm_zone: utmZoneOf(num(r.x), num(r.y), num(r.lattitude), lon), easting: num(r.x), northing: num(r.y), depth_m: num(r.depth), heading: num(r.heading),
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

// ----------------------------------------------------------------------------- tracks

/**
 * `tracks` -- surveys delivered as positions, dives, lines and stops with no video
 * observations (CINMS 2013-2019, GFNMS 2012-2021, MBNMS 2012, NOAA Express 2022, SCI 2012,
 * SCMPA 2011-2012, SCIMPA 2013, Trawl 2015, OSUWE 2011-2012, Gulf Stream 2022). One reader
 * for all of them: each table is found by any of the names these files give it, and each
 * value by any of the column spellings they use.
 */
const TRACK_TABLES = {
    positions: ['Data_ROVposition', 'ROV_Position', 'ROVdata_Final', 'ROVdata', 'Position_Analysis', 'ROV_PositionAnalysis', 'ROVtrackline_Final'],
    dives: ['List_DiveTCs', 'Date_Dive', 'Dive_TCs', 'List_of_Dive_TCs', 'List_DiveInfo', 'List_DiveDate', 'List_SiteDiveDate'],
    lines: ['List_LineTCs', 'Line_TCs'],
    transects: ['List_TransectTCs', 'Transect_Tcs', 'List_of_Transect_TCs', 'List_TransectID', 'List_TransectIDs'],
    siteLines: ['List_SiteDiveLine'],
    stops: ['List_StopsPulls', 'Stops_Pulls'],
    ctd: ['Data_CTD', 'CTD'],
};

/**
 * The video tables of the surveys that have them (BVI 2021, Hawaii 2021, Dudek 2022 ...), read
 * as the archived surveys' are. Only the tables a person recorded: the per-second tables
 * (`_1sec`, `_per_second`) are derived from these. A file can give its own list.
 */
const TRACK_OBSERVATIONS = [
    { type: 'Fish', csv: ['Data_VideoFish', 'VideoFish', 'Fish_Observations_raw'] },
    { type: 'Fish', csv: ['VideoFish_Small'] },
    { type: 'Invert', csv: ['Data_VideoInvert', 'VideoInvert', 'Video_Invert', 'Data_InvertObservations', 'Invertebrate_Observations_raw'] },
    { type: 'Habitat', habitat: true, csv: ['Data_VideoHabitat', 'VideoHabitat', 'Video_Habitat', 'Habitat_Observations', 'Data_Substrate', 'VideoSubstrate'] },
    { type: 'Habitat', patch: true, csv: ['Data_VideoInvertSeg'] },
];

/**
 * A leg between two lines, by its label: a bare t, or a line number followed by t ("6t",
 * MBNMS 2012's "IP_3t4"). Not a transect that happens to begin with T ("T1").
 */
const isTransitLabel = (label) => /^t$|\dt\d*$/i.test(String(label ?? ''));

/**
 * A debris note as an entry on MARP's MarineDebris list, by code. The note itself is kept on the
 * observation, so the file's words are never lost: where no entry fits closely the code is a
 * general one (Other, Unidentified). Dudek 2022 found most of its debris around oil platforms.
 */
const DEBRIS_CODES = {
    'large chain': 44, 'crab/lobster pot': 33, pipe: 53, 'oil rig debris': 56, 'large structure': 100, 'ui debris': 101,
};

/** The first of several column spellings a row has a value in. */
const pick = (r, ...keys) => { for (const k of keys) { const v = text(r[k]); if (v !== null) return v; } return null; };

/**
 * Seconds since 2000 where the file counts that way. OSUWE 2011 and SCMPA 2011 write seconds
 * since midnight in the same column, which would read as January 2000; those rows fall back
 * to their date and time of day.
 */
const realSec = (v) => { const t = fromSec(v); return t && t.getUTCFullYear() > 2000 ? t : null; };

/**
 * A row's moment: its seconds, else its date and time of day. A dive that runs past
 * midnight keeps its start date in these files, so a time more than twelve hours earlier
 * than the dive has already reached is the next day.
 */
class DayRollover {
    constructor() { this.latest = new Map(); }
    at(dive, date, tc) {
        let t = fromDateAndTime(date, tc);
        if (!t) return null;
        const last = this.latest.get(dive);
        while (last && t.getTime() < last.getTime() - 12 * 3600000) t = new Date(t.getTime() + 86400000);
        if (!last || t > last) this.latest.set(dive, t);
        return t;
    }
}

/**
 * A row's begin and end: seconds, else date and time of day, the end after the begin.
 * `place`, given a moment read from a date and time of day, may move it to the day its dive
 * was recorded on: these files' dates are sometimes the local date beside a UTC time.
 */
function span(r, place = (t) => t) {
    const date = pick(r, 'gmt_date', 'utcdate', 'bdate', 'b_date', 'begindate', 'date', 'surveydate', 'local_date', 'date_');
    // Dudek 2022's line list writes its begin as Sec and TC.
    const start = realSec(r.bsec ?? r.sec) ?? place(fromDateAndTime(date, r.btc ?? r.tc));
    const end = realSec(r.esec) ?? place(fromDateAndTime(pick(r, 'edate', 'e_date', 'enddate') ?? date, r.etc));
    return { start, end: endAfter(start, end) };
}

/**
 * Move a moment read from a date and a time of day onto the day its dive was recorded: the
 * day before, the day itself or the day after, whichever puts it inside the dive's recorded
 * seconds (with an hour's margin). Unchanged when none does, or the dive has no seconds.
 *
 * @param {Date|null} t
 * @param {{min: Date, max: Date}|undefined} recorded - The dive's first and last second.
 * @returns {Date|null}
 */
function ontoDive(t, recorded) {
    if (!t || !recorded) return t;
    const hour = 3600000;
    for (const shift of [0, -86400000, 86400000]) {
        const c = t.getTime() + shift;
        if (c >= recorded.min.getTime() - hour && c <= recorded.max.getTime() + hour) return shift ? new Date(c) : t;
    }
    return t;
}

/** The note on a transect built from the positions that name its line. */
const FROM_POSITIONS = 'No line record in the file: start and end are the first and last second the positions name this line.';

async function loadTracks(t, dir, entry, source, lookup, aliases = {}) {
    const project = await projectOrCreate(t, entry.project);
    const imp = await importId(t, source, 'tracks');
    // A file names its own table where it has two candidates (BVI's analysis table over its raw one).
    const tables = Object.fromEntries(Object.entries(TRACK_TABLES).map(([k, names]) =>
        [k, entry.tables && k in entry.tables ? (entry.tables[k] ? findCsv(dir, [entry.tables[k]]) : null) : findCsv(dir, names)]));
    if (entry.tables?.positions && !tables.positions) throw new Error(`${entry.file}: no table ${entry.tables.positions}`);
    if (!tables.positions) throw new Error(`${entry.file}: no position table`);
    // A family of surveys can read its site codes separately (OSUWE's SC is not SCI 2012's).
    const program = entry.siteProgram ?? 'tracks';
    const site = (code) => (text(code) ? resolveSite(lookup, program, text(code), null) : null);
    const dives = new Map(); const siteOf = new Map(); const dateOf = new Map(); const transects = []; const labels = new Set();
    const recorded = new Map();   // dive number -> its first and last recorded second
    const dive = async (n, extra = {}) => {
        const key = String(n ?? '').trim();
        if (!key) return null;
        if (!dives.has(key) || Object.keys(extra).length) dives.set(key, await upsertDive(t, { project, dive: key, import: imp, ...extra }));
        return dives.get(key);
    };
    const seen = (key, at) => {
        if (!at) return;
        const r = recorded.get(key);
        if (!r) recorded.set(key, { min: at, max: at });
        else { if (at < r.min) r.min = at; if (at > r.max) r.max = at; }
    };
    // A row's line. Church Rock 2011's line column is coarser than its LineID ("149_6b"), which is
    // what its observations use, and they write it in either case: such a file names its line by
    // LineID without the dive, in lower case.
    const lineOf = (r, key) => {
        const raw = entry.lineLabel === 'lineid' && text(r.lineid)
            ? text(r.lineid).replace(new RegExp(`^${key}_`), '') : text(r.line) ?? text(r.transect);
        return raw && entry.lineCase === 'lower' ? raw.toLowerCase() : raw;
    };
    const transect = async (x) => {
        const k = `${x.dive}|${x.kind}|${x.label}`;
        if (labels.has(k)) report.problem(`dive ${x.diveNumber}: two ${x.kind} records labelled "${x.label}"; the later one kept`);
        labels.add(k);
        return remember(transects, await upsertTransect(t, x), x.dive, x.kind, x.start, x.end, x.label);
    };

    // Dives: their site and date. A dive's times come from its own seconds where it has them,
    // and otherwise from its positions and transects (fillDiveSpans) -- a "Local Date" with a
    // UTC time of day can name the wrong day.
    // A dive can have several rows (WSCA 2018's list is one per line): it spans the earliest
    // begin to the latest end among them, rather than whichever row came last.
    const diveRows = new Map();
    if (tables.dives) for await (const r of readCsv(tables.dives)) {
        const key = String(r.dive ?? '').trim();
        if (!key) continue;
        if (!siteOf.get(key)) siteOf.set(key, site(pick(r, 'site', 'siteid')));
        if (!dateOf.get(key)) dateOf.set(key, pick(r, 'bdate', 'begindate', 'surveydate', 'date', 'date_', 'local_date'));
        const d = diveRows.get(key) ?? { start: null, end: null, notes: null };
        const b = realSec(r.bsec), e = realSec(r.esec);
        if (b && (!d.start || b < d.start)) d.start = b;
        if (e && (!d.end || e > d.end)) d.end = e;
        d.notes = d.notes ?? text(r.note);
        diveRows.set(key, d);
    }
    for (const [key, d] of diveRows) await dive(key, d);

    // Sites per line. A dive with one site in this list lends it to the lines the list leaves
    // out (SCMPA 2011), and a list that names no lines is a site per dive (OSUWE 2012).
    const lineSite = new Map(); const diveSites = new Map();
    if (tables.siteLines) for await (const r of readCsv(tables.siteLines)) {
        const key = String(r.dive).trim();
        const line = text(r.line) ?? text(r.transect) ?? text(r.lineid);
        const id = site(r.site);
        if (!dateOf.get(key)) dateOf.set(key, pick(r, 'date', 'date_', 'surveydate'));
        if (line) lineSite.set(`${key}|${line}`, id);
        if (!diveSites.has(key)) diveSites.set(key, new Set());
        diveSites.get(key).add(id);
    }
    for (const [key, ids] of diveSites) if (ids.size === 1 && !siteOf.get(key)) siteOf.set(key, [...ids][0]);
    // (Read before the positions: PRNS 2009's positions leave some dates blank, and this list has them.)

    // Positions first: they are the record of when each dive was in the water, which places
    // the lines, transects and stops that give only a time of day.
    const writer = new PositionWriter(t);
    const clock = new DayRollover();
    const lastDate = new Map();   // a blank date continues the dive's last one (Church Rock 2011)
    for await (const r of readCsv(tables.positions)) {
        report.add('position rows read');
        const key = String(r.dive ?? '').trim();
        const date = pick(r, 'date_utc', 'date', 'surveydate', 'date_') ?? lastDate.get(key) ?? dateOf.get(key);
        if (date) lastDate.set(key, date);
        const at = realSec(r.sec ?? r.second) ?? clock.at(key, date, r.tc);
        seen(key, at);
        const line = lineOf(r, key);
        if (line && at) seen(`${key}\u0000${line}`, at);
        // BVI and Hawaii 2021 were towed (BATFish): their position columns say so.
        let lat = num(r.lat ?? r.latitude ?? r.lattitude ?? r.batfish_lat), lon = num(r.lon ?? r.long ?? r.longitude ?? r.batfish_lon);
        const x = num(r.x ?? r.batfish_x), y = num(r.y ?? r.batfish_y);
        if ((lat === null || lon === null) && entry.utmZone && x !== null && y !== null) {
            const p = utmToLatLon(x, y, entry.utmZone);
            lat = p.lat; lon = p.lon;
            report.add(`positions converted from UTM zone ${entry.utmZone}`);
        }
        await writer.add({
            dive_id: await dive(key), recorded_at: at, latitude: lat, longitude: lon,
            utm_zone: entry.utmZone ?? utmZoneOf(x, y, lat, lon), easting: x, northing: y,
            depth_m: num(r.depth ?? r.depthrov), heading: num(r.heading ?? r.rov_heading), pitch: num(r.pitch ?? r.pich),
            roll: num(r.roll), camera_tilt: num(r.cameratilt ?? r.tilt), altitude_m: num(r.altimeter_down ?? r.down_range ?? r.range_down),
            forward_range_m: num(r.range ?? r.forward_range ?? r.range_forward),
            temperature: num(r.temperature ?? r.temp_degc ?? r.ctd_temperature ?? r.ctd_temp),
            conductivity: num(r.conductivity_secpermeter ?? r.ctd_conductivity), salinity: num(r.salinity_psu ?? r.ctd_salinity),
            dissolved_oxygen: num(r.ctd_oxygen), o2_saturation: num(r.ctd_oxygensaturation), import_id: imp, source_id: num(r.id),
        });
    }
    await writer.flush();

    if (tables.ctd) {
        const ctd = new PositionWriter(t, 'ctd_samples', CTD_COLUMNS, 'CTD readings');
        const ctdClock = new DayRollover();
        for await (const r of readCsv(tables.ctd)) {
            report.add('CTD rows read');
            const key = String(r.dive ?? '').trim();
            await ctd.add({
                dive_id: await dive(key), recorded_at: realSec(r.sec) ?? ctdClock.at(key, pick(r, 'date') ?? dateOf.get(key), r.tc),
                temperature: num(r.temperature ?? r.temp_degc), conductivity: num(r.conductivity ?? r.conductivity_secpermeter),
                pressure: num(r.pressure ?? r.pressure_db), depth_m: num(r.depth ?? r.depth_m),
                dissolved_oxygen: num(r.oxygen ?? r.oxygensbe_ml_l), oxygen_percent: num(r.oxygenpercent ?? r.percentoxygen ?? r.oxygensbe),
                oxygen_saturation: num(r.oxygensaturation ?? r.oxygensaturation_ml_l), salinity: num(r.salinity ?? r.salinity_psu),
                import_id: imp, source_id: num(r.id),
            });
        }
        await ctd.flush();
    }

    const timesOf = (r, key) => span({ ...r, date: r.date ?? dateOf.get(key) }, (at) => ontoDive(at, recorded.get(key)));

    // Lines are surveys, unless the file also has transects: then the transects are the
    // surveys and each sits inside the line running at its start.
    const lineKind = tables.transects ? 'line' : 'survey';
    const lineDive = new Map();   // site|line -> dive, for rows that give no dive (Dudek's debris)
    if (tables.lines) for await (const r of readCsv(tables.lines)) {
        const key = String(r.dive ?? '').trim();
        // NOAA SK 2014's line list writes "PL-4" where its observations write "PL4": its LineID
        // ("1_PL4") without the dive is the label the observations use.
        const label = entry.lineLabel === 'lineid' && text(r.lineid)
            ? text(r.lineid).replace(new RegExp(`^${key}_`), '') : text(r.line) ?? text(r.transect) ?? text(r.lineid);
        if (!key || !label) { report.problem(`a line with no dive or name (${JSON.stringify(r).slice(0, 80)}); skipped`); continue; }
        const s = timesOf(r, key);
        const station = text(r.station);
        if (text(r.site)) lineDive.set(`${text(r.site)}|${label}`, key);
        // A leg between lines ends in t (MBNMS 2012's "IP_3t4", GFNMS 2012's "6t" and "t"), and has no site.
        const transit = isTransitLabel(label) || /transit/i.test(text(r.memo) ?? text(r.note) ?? '');
        await transect({
            dive: await dive(key), diveNumber: key, label: station ? `${station}_${label}` : label, kind: transit ? 'transit' : lineKind,
            // OSUWE 2012's station is its site code; where it is one, it places a line its dive cannot.
            site: transit ? null : site(r.site) ?? lineSite.get(`${key}|${label}`)
                ?? (station && lookup.byKey.has(`${program}|${station}|`) ? site(station) : null) ?? siteOf.get(key) ?? null,
            start: s.start, end: s.end,
            notes: text(r.memo) ?? text(r.note), import: imp, source: num(r.id),
        });
    }
    if (tables.transects) for await (const r of readCsv(tables.transects)) {
        const key = String(r.dive ?? '').trim();
        // CINMS 2016 names its transects in the Line column ("SS-A3-b").
        const label = pick(r, 'transect', 'transectid', 'transect_sample', 'lineid', 'line');
        if (!key || !label) { report.problem(`a transect with no dive or name (${JSON.stringify(r).slice(0, 80)}); skipped`); continue; }
        const s = timesOf(r, key);
        const diveId = await dive(key);
        const parent = transects.find((x) => x.kind === 'line' && x.diveId === diveId && x.start && s.start && x.start <= s.start && s.start <= x.end);
        await transect({
            dive: diveId, diveNumber: key, label, kind: 'survey', site: site(r.site) ?? siteOf.get(key) ?? null,
            start: s.start, end: s.end, notes: text(r.note), import: imp, source: num(r.id), parent: parent?.id ?? null,
        });
    }
    // A file with no line times whose positions name their line (SCMPA 2011): each line is a
    // transect, from the first to the last second the positions give it. A line number is a
    // transect (decided 2026-12-16).
    if (!tables.lines && !tables.transects) {
        for (const [k, span] of recorded) {
            const [key, line] = k.split('\u0000');
            if (line === undefined) continue;
            await transect({
                dive: await dive(key), diveNumber: key, label: line, kind: 'survey',
                site: lineSite.get(`${key}|${line}`) ?? siteOf.get(key) ?? null, start: span.min, end: span.max,
                notes: FROM_POSITIONS, import: imp,
            });
            report.add('transects built from positions');
        }
    }
    const stops = [];
    if (tables.stops) for await (const r of readCsv(tables.stops)) {
        const key = String(r.dive ?? '').trim();
        const s = timesOf(r, key);
        stops.push({ dive: key, diveId: await dive(key), types: segmentTypes(r.type), start: s.start, end: s.end, notes: text(r.note), source: num(r.id) });
    }
    await placeSegments(t, transects, stops, imp);

    // Observations. A row's moment is its seconds, else its date and time of day placed on the
    // day its dive was recorded; a row with no date at all takes the day of its dive's first second.
    if (!await observationsBlocked(t, source)) {
        const obs = new ObservationImporter(t, imp, aliases);
        await obs.prepare();
        const momentOf = (r, key) => {
            const sec = realSec(r.sec ?? r.bsec);
            if (sec) return sec;
            const rec = recorded.get(key);
            const date = pick(r, 'surveydate', 'bdate', 'b_date', 'date') ?? dateOf.get(key)
                ?? (rec ? `${rec.min.getUTCMonth() + 1}/${rec.min.getUTCDate()}/${rec.min.getUTCFullYear()}` : null);
            return ontoDive(fromDateAndTime(date, r.tc ?? r.btc), rec);
        };
        for (const spec of entry.observations ?? TRACK_OBSERVATIONS) {
            const csv = findCsv(dir, spec.csv);
            if (!csv) continue;
            const table = path.basename(csv, '.csv');
            for await (const r of readCsv(csv)) {
                const key = String(r.dive ?? '').trim() || lineDive.get(`${text(r.site)}|${text(r.line)}`) || '';
                const row = {
                    ...r, substrate: r.substrate ?? r.habitat, speciesname: r.speciesname ?? r.species_name ?? r.scientificname,
                    // NOAA SK 2014 heads its patch cover "%".
                    invert_patch_cover: r.invert_patch_cover ?? r.invertpatch_cover ?? r[''],
                };
                const o = archiveObservation(row, spec, null);
                let type = entry.speciesLists?.[spec.type] ?? spec.type;
                if (spec.debris) {
                    // A debris row is its note: the list entry it is, and the note as written.
                    Object.assign(o, { taxserial: DEBRIS_CODES[String(text(r.note) ?? '').toLowerCase()] ?? 101, comname: null, count: 1 });
                } else if (spec.habitatPrimary && /rugosity/i.test(text(r.type) ?? '')) {
                    // NOAA SK 2014's rugosity stretches read against the Rugosity list.
                    type = 'Rugosity';
                    Object.assign(o, { comname: text(r.habrugositycode), taxserial: null, count: 1 });
                } else if (spec.habitatPrimary) {
                    // A stretch's primary substrate is its habitat; the secondary, any other feature
                    // (Wall, Ledge) and the file's code for them stay on the row.
                    Object.assign(o, { comname: text(r.primary), taxserial: null, count: 1 });
                    o.extra = { ...o.extra, secondary: text(r.secondary), other: text(r.other), habitat_code: text(r.habrugositycode) };
                }
                await obs.add({
                    // A region with lists of its own types its sessions by them (Hawaii, BVI).
                    ...o, observedAt: momentOf(r, key), table, sourceId: r.obsid ?? r.id, raw: r, type,
                    project, dive: key || null, line: lineOf(r, key), processor: r.processor ?? r.processor_name,
                });
            }
        }
        await obs.finish();
    }

    // Still photos (Dudek 2022): a photo, what was counted in it, its size and area. No time, so
    // no dive -- they belong to the project and the site.
    const photosCsv = entry.stillPhotos ? findCsv(dir, [entry.stillPhotos]) : null;
    if (entry.stillPhotos && !photosCsv) throw new Error(`${entry.file}: no table ${entry.stillPhotos}`);
    if (photosCsv) for await (const r of readCsv(photosCsv)) {
        report.add('still photos read');
        const [row] = await q(t,
            `INSERT INTO still_photos (project_id, site_id, photo_id, habitat, length_cm, width_cm, area_m2, counts, note, extra, import_id, source_id)
             VALUES (:project, :site, :photo, :habitat, :length, :width, :area, :counts, :note, :extra, :imp, :source)
             ON CONFLICT (import_id, source_id) DO NOTHING RETURNING id`,
            {
                project, site: site(r.site), photo: text(r.photo_id), habitat: text(r.habtiat ?? r.habitat),
                length: num(r.photo_length_cm), width: num(r.photo_width_cm), area: num(r.photo_area_m2),
                counts: JSON.stringify({ holes: num(r.number_holes), tracks: num(r.number_tracks),
                    feeding_disturbances: num(r.number_feeding_disturbances), shells: num(r.number_of_shells) }),
                note: text(r.note),
                extra: JSON.stringify({ photo_laser_mm: num(r.photo_laser_measurment_mm), photo_laser_cm: num(r.photo_laser_measurment_cm),
                    batfish_laser_cm: num(r.batfish_laser_measurment_cm) }),
                imp, source: String(r.id),
            });
        report.add(row ? 'still photos added' : 'still photos already present');
    }

    // A dive's own site only where no transect says where it was (Project Recover 2022 has no lines).
    for (const [key, siteId] of siteOf) {
        const diveId = dives.get(key);
        if (siteId && diveId && !transects.some((x) => x.diveId === diveId)) {
            await q(t, 'UPDATE dives SET site_id = :siteId WHERE id = :diveId RETURNING id', { siteId, diveId });
        }
    }
    await fillDiveSpans(t, project);

    // A transect that does not sit inside its dive's positions has been given the wrong day
    // or the wrong dive; say so rather than guess.
    const outside = await q(t,
        `SELECT d.dive_number, x.label, x.start_utc FROM transects x JOIN dives d ON d.id = x.dive_id
          WHERE d.project_id = :project AND x.start_utc IS NOT NULL
            AND EXISTS (SELECT 1 FROM position_samples p WHERE p.dive_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM position_samples p WHERE p.dive_id = d.id
                             AND p.recorded_at BETWEEN x.start_utc - interval '1 hour' AND x.start_utc + interval '1 hour')`,
        { project });
    for (const o of outside) report.problem(`dive ${o.dive_number} transect ${o.label} starts ${o.start_utc.toISOString()}, with no position within an hour of it`);
    return [project];
}

// ----------------------------------------------------------------------------- observations

/** The MARP species list each session type draws from. */
const SPECIES_LIST = { Fish: 'Fish', Invert: 'Inverts', Habitat: 'Habitat', GULF_Fish: 'GULF_Fish', GULF_Inverts: 'GULF_Inverts' };

/**
 * A file's name for a species MARP already has under another name, by list. An alias wins
 * over the file's code. Rock scallop is the giant rock scallop under its old code (79763).
 * NCMPA has market squid's two codes the other way round from MARP -- 106 for the adults,
 * 82371 for the eggs -- so by code its adults would be counted as eggs.
 */
const SPECIES_ALIASES = {
    Inverts: { 'Rock scallop': 'Giant rock-scallop', 'Market squid (adult)': 'California market squid' },
    Habitat: { 'Market squid eggs': 'California market squid eggs' },
};

/** A name compared loosely: case, spaces and punctuation ignored ("OffTransect" is "Off Transect"). */
const loose = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** A person's name as written, with stray spaces and line breaks taken out. */
const personName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Observation columns, in insert order, with their PostgreSQL array types. */
const OBSERVATION_COLUMNS = [
    ['observation_id', 'int'], ['project_id', 'int'], ['session_id', 'int'], ['user_id', 'int'],
    ['tc', 'varchar'], ['etc', 'varchar'], ['frame', 'varchar'], ['taxserial', 'int'], ['comname', 'varchar'],
    ['count', 'int'], ['sex', 'varchar'], ['coarsesize', 'int'], ['note', 'varchar'], ['taxReview', 'varchar'],
    ['downcamera', 'varchar'], ['sizereview', 'int'], ['timelog', 'varchar'], ['obsID', 'int'],
    ['species_id', 'int'], ['observed_at', 'timestamptz'],
];

/**
 * Turns rows read from a file into MARP sessions and observations (R19-R22).
 *
 * One session per project, dive, line, kind and processor. Species by code within the
 * kind's MARP list, then by common name (codes renumbered since); the file's own code and
 * name are kept in `observation_imports.extra` where they differ. A row already imported
 * (same import, table and row) is skipped, so a re-run adds nothing.
 */
class ObservationImporter {
    constructor(t, imp, aliases = {}) {
        this.t = t; this.imp = imp; this.aliases = aliases;
        this.rows = []; this.sessions = new Map(); this.done = new Map(); this.users = null; this.species = null;
        this.unmatched = new Map();
    }

    async prepare() {
        if (this.species) return;
        this.species = new Map();
        for (const s of await q(this.t, 'SELECT id, taxserial, comname, species_list FROM species WHERE species_list IS NOT NULL')) {
            if (!this.species.has(s.species_list)) this.species.set(s.species_list, { byCode: new Map(), byName: new Map() });
            const list = this.species.get(s.species_list);
            list.byCode.set(s.taxserial, s);
            if (s.comname && !list.byName.has(loose(s.comname))) list.byName.set(loose(s.comname), s);
        }
        this.users = new Map((await q(this.t, 'SELECT user_id, name FROM users')).map((u) => [loose(personName(u.name)), u.user_id]));
    }

    /** A processor's MARP user: an alias first, then by name; created, disabled, when MARP has none. */
    async user(processor) {
        let name = personName(processor);
        if (!name) return null;
        // A processor with no letters is not a person (Church Rock 2011 writes "1"): no user, and
        // the row keeps what the file wrote (`extra.file_processor`).
        if (!/[a-z]/i.test(name)) {
            if (!this.notPeople) this.notPeople = new Set();
            if (!this.notPeople.has(name)) { this.notPeople.add(name); report.problem(`processor "${name}" is not a name: no user, kept on the rows`); }
            return null;
        }
        name = personName(this.aliases[name] ?? name);
        const key = loose(name);
        if (this.users.has(key)) return this.users.get(key);
        const [row] = await q(this.t,
            `INSERT INTO users (name, status, "createdAt", "updatedAt") VALUES (:name, 'disabled', NOW(), NOW())
             RETURNING user_id`, { name });
        report.add('processors added as disabled users');
        report.problem(`processor "${name}" is not a MARP user: added, disabled, with no way to sign in`);
        this.users.set(key, row.user_id);
        return row.user_id;
    }

    /** A species within its list: by code, else by common name; null when MARP has neither. */
    match(type, code, name) {
        // A session type that is itself a list's name reads against that list (HAWAII_Fish).
        const listName = SPECIES_LIST[type] ?? type;
        const list = this.species.get(listName);
        const alias = name ? SPECIES_ALIASES[listName]?.[personName(name)] : null;
        const byAlias = alias ? list?.byName.get(loose(alias)) : null;
        if (byAlias) { report.add('observations matched by a named alias'); return byAlias; }
        const byCode = code !== null ? list?.byCode.get(code) : null;
        if (byCode) { report.add('observations matched by species code'); return byCode; }
        const byName = name ? list?.byName.get(loose(name)) : null;
        if (byName) { report.add('observations matched by common name'); return byName; }
        report.add('observations with no MARP species');
        const k = `${type} ${code ?? '-'} ${name ?? ''}`;
        this.unmatched.set(k, (this.unmatched.get(k) || 0) + 1);
        return null;
    }

    /**
     * A row's key within its table. The files' own ids are not unique -- NCMPA numbers each
     * year's rows from 1, CIMPA each line's -- so the key is the id plus a fingerprint of the
     * whole row, and a row repeated exactly is numbered (#2, #3). The same file always gives
     * the same keys, whatever order it is read in.
     */
    rowKey(o) {
        const print = crypto.createHash('sha1').update(JSON.stringify(o.raw ?? o)).digest('hex').slice(0, 16);
        const base = `${o.sourceId ?? ''}:${print}`;
        if (!this.seenRows) this.seenRows = new Map();
        const k = `${o.table}|${base}`;
        const n = (this.seenRows.get(k) || 0) + 1;
        this.seenRows.set(k, n);
        return n === 1 ? base : `${base}#${n}`;
    }

    async session(project, dive, line, type, userId) {
        const key = [project, dive, line, type, userId].join('|');
        if (this.sessions.has(key)) return this.sessions.get(key);
        let [row] = await q(this.t,
            `SELECT session_id FROM sessions WHERE project_id = :project AND dive = :dive AND line = :line AND type = :type
                AND user_id IS NOT DISTINCT FROM :user ORDER BY session_id LIMIT 1`,
            { project, dive, line, type, user: userId });
        if (!row) {
            [row] = await q(this.t,
                `INSERT INTO sessions (project_id, user_id, created_by, dive, line, "lineId", type, "createdAt", "updatedAt")
                 VALUES (:project, :user, :user, :dive, :line, :lineId, :type, NOW(), NOW()) RETURNING session_id`,
                { project, user: userId, dive, line, lineId: `${dive}_${line}`, type });
            report.add('sessions added');
        }
        this.sessions.set(key, row.session_id);
        return row.session_id;
    }

    /**
     * Queue one observation.
     *
     * @param {Object} o - { table, sourceId, project, dive, line, type, processor, tc, etc, taxserial,
     *   comname, count, observedAt, ... any other observation column, extra }.
     */
    async add(o) {
        if (!this.done.has(o.table)) {
            this.done.set(o.table, new Set((await q(this.t,
                'SELECT source_id FROM observation_imports WHERE import_id = :imp AND source_table = :table',
                { imp: this.imp, table: o.table })).map((r) => r.source_id)));
        }
        report.add(`${o.type} rows read`);
        const sourceId = this.rowKey(o);
        if (this.done.get(o.table).has(sourceId)) { report.add('observations already present'); return; }
        if (!o.project || o.dive === null || o.dive === undefined) { report.add('observations with no project or dive; skipped'); return; }
        this.done.get(o.table).add(sourceId);

        // Two people written as one ("Centoni/Nativo", NOAA SK 2014): the session is the first-named
        // person's (decided 2026-12-16), and the row keeps the pair as the file wrote it.
        const pair = personName(o.processor).includes('/');
        const userId = await this.user(pair ? personName(o.processor).split('/')[0] : o.processor);
        const species = this.match(o.type, o.taxserial ?? null, o.comname ?? null);
        const extra = { ...(o.extra || {}) };
        if ((!userId || pair) && personName(o.processor)) extra.file_processor = personName(o.processor);
        if (species && o.taxserial !== null && o.taxserial !== undefined && species.taxserial !== o.taxserial) extra.file_taxserial = o.taxserial;
        if (species && o.comname && loose(species.comname) !== loose(o.comname)) extra.file_commonname = o.comname;
        if (o.count !== null && o.count !== undefined && !Number.isInteger(o.count)) extra.file_count = o.count;
        for (const k of Object.keys(extra)) if (extra[k] === null || extra[k] === '') delete extra[k];

        this.rows.push({
            ...o,
            project_id: o.project,
            session_id: await this.session(o.project, String(o.dive), String(o.line ?? ''), o.type, userId),
            user_id: userId,
            taxserial: species ? species.taxserial : o.taxserial ?? null,
            comname: species ? species.comname : o.comname ?? null,
            count: o.count === null || o.count === undefined ? null : Math.round(o.count),
            obsID: Number.isInteger(Number(o.sourceId)) ? Number(o.sourceId) : 0,
            species_id: species ? species.id : null,
            observed_at: o.observedAt ?? null,
            sourceId, extra: Object.keys(extra).length ? extra : null,
        });
        if (this.rows.length >= BATCH) await this.flush();
    }

    async flush() {
        if (!this.rows.length) return;
        const ids = (await q(this.t, "SELECT nextval('observations_observation_id_seq')::int AS id FROM generate_series(1, :n)",
            { n: this.rows.length })).map((r) => r.id);
        this.rows.forEach((r, i) => { r.observation_id = ids[i]; });
        const bind = OBSERVATION_COLUMNS.map(([c]) => this.rows.map((r) => (r[c] === undefined ? null : r[c])));
        const cols = OBSERVATION_COLUMNS.map(([c]) => `"${c}"`).join(', ');
        const arrays = OBSERVATION_COLUMNS.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ');
        await sequelize.query(
            `INSERT INTO observations (${cols}, "createdAt", "updatedAt") SELECT *, NOW(), NOW() FROM unnest(${arrays})`,
            { transaction: this.t, bind });
        await sequelize.query(
            `INSERT INTO observation_imports (observation_id, import_id, source_table, source_id, extra)
             SELECT o, $2, t, s, e::jsonb FROM unnest($1::int[], $3::varchar[], $4::varchar[], $5::text[]) AS x(o, t, s, e)`,
            { transaction: this.t, bind: [ids, this.imp, this.rows.map((r) => r.table), this.rows.map((r) => r.sourceId),
                this.rows.map((r) => (r.extra ? JSON.stringify(r.extra) : null))] });
        report.add('observations added', this.rows.length);
        this.rows = [];
    }

    async finish() {
        await this.flush();
        const top = [...this.unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
        for (const [k, n] of top) report.problem(`no MARP species for ${k} (${n} observations); kept the file's code and name`);
    }
}

/**
 * A file's observations may only be imported once per version of the file: rows are matched
 * by import, table and row, so a re-saved file (a new checksum) would import them a second
 * time. Such a file is reported and its observations left alone.
 */
async function observationsBlocked(t, source) {
    const [row] = await q(t,
        `SELECT i.source_sha256 FROM imports i
          WHERE lower(regexp_replace(i.source_file, '[^A-Za-z0-9]', '', 'g')) = lower(regexp_replace(:file, '[^A-Za-z0-9]', '', 'g'))
            AND i.source_sha256 <> :sha AND EXISTS (SELECT 1 FROM observation_imports oi WHERE oi.import_id = i.id) LIMIT 1`,
        { file: source.source_file, sha: source.source_sha256 });
    if (row) report.problem(`${source.source_file} has changed since its observations were imported (was ${row.source_sha256.slice(0, 12)}); its observations were not imported again`);
    return Boolean(row);
}

/** Readings of the archived surveys' video tables, as observations. */
const ARCHIVE_OBSERVATIONS = [
    { csv: ['Data_VideoFish'], type: 'Fish' },
    { csv: ['Data_VideoFish_AmyDon'], type: 'Fish' },
    { csv: ['Data_VideoInvert'], type: 'Invert' },
    { csv: ['Data_VideoHabitat'], type: 'Habitat', habitat: true },
    { csv: ['Data_VideoInvertSeg'], type: 'Habitat', patch: true },
];

/**
 * One archived-survey observation row as the importer's fields. Fields MARP has no column
 * for go to `extra`; what the file derives from others (a per-second grid id, a fish group)
 * is not kept.
 */
function archiveObservation(r, spec, date) {
    const start = fromSec(r.sec ?? r.bsec) ?? (date && timeOfDay(r.tc) ? fromDateAndTime(date, r.tc) : null);
    const base = {
        tc: timeOfDay(r.tc ?? r.btc), etc: timeOfDay(r.etc), observedAt: start, note: text(r.note),
        extra: { file_speciesname: text(r.speciesname), count0: text(r.count0), update: text(r.update) },
    };
    if (spec.habitat) return { ...base, comname: text(r.substrate), taxserial: null, count: 1 };
    if (spec.patch) {
        return { ...base, taxserial: num(r.taxserial ?? r.invertid), comname: text(r.commonname), count: 1,
            coarsesize: num(r.invert_patch_cover ?? r.invert_patch_covert ?? r.col) };
    }
    return {
        ...base, taxserial: num(r.taxserial), comname: text(r.commonname), count: num(r.count), sex: text(r.sex),
        coarsesize: num(r.coarsesize), frame: text(r.frame), taxReview: text(r.taxreview), downcamera: text(r.downcamera ?? r.down_camera),
        sizereview: num(r.sizereview), timelog: text(r.timelog),
    };
}

// ----------------------------------------------------------------------------- archived surveys

/**
 * CCMPA 2007-2009, CIAP 2014A-2016E and NCMPA 2014-15 (R18): one layout, read from
 * `Sec` (UTC seconds since 2000). NCMPA 2014 and 2015 share a file and a `Project` column.
 */
async function loadArchive(t, dir, entry, source, lookup, aliases) {
    const imp = await importId(t, source, 'archive');
    const projectName = (r) => (entry.projectColumn ? entry.projects[text(r[entry.projectColumn])] : entry.project);
    const projectIds = new Map();
    const project = async (r) => {
        const name = projectName(r);
        if (!name) { report.problem(`${entry.file}: no project for ${entry.projectColumn} "${r[entry.projectColumn]}"`); return null; }
        if (!projectIds.has(name)) projectIds.set(name, await projectOrCreate(t, name));
        return projectIds.get(name);
    };
    const key = (r) => `${projectName(r)}|${String(r.dive).trim()}`;
    const dives = new Map();
    const dive = async (r) => {
        const k = key(r);
        if (!dives.has(k)) {
            const pid = await project(r);
            dives.set(k, pid ? await upsertDive(t, { project: pid, dive: String(r.dive).trim(), import: imp }) : null);
        }
        return dives.get(k);
    };

    // Where each dive and line was. A per-line site table, where there is one, wins.
    const diveSite = new Map(); const diveDate = new Map(); const lineSite = new Map();
    for await (const r of readCsv(findCsv(dir, ['List_SiteDiveDate']))) {
        diveSite.set(key(r), resolveSite(lookup, 'archive', r.site, null));
        diveDate.set(key(r), text(r.surveydate));
        await dive(r);
    }
    const perLine = findCsv(dir, ['List_SiteDiveLine']);
    if (perLine) for await (const r of readCsv(perLine)) lineSite.set(`${key(r)}|${text(r.line)}`, resolveSite(lookup, 'archive', r.site, null));

    const transects = [];
    for await (const r of readCsv(findCsv(dir, ['List_LineTCs_All', 'List_LineTCs']))) {
        const diveId = await dive(r);
        if (!diveId) continue;
        const label = text(r.line);
        const start = fromSec(r.bsec), end = endAfter(fromSec(r.bsec), fromSec(r.esec));
        const site = r.site !== undefined ? resolveSite(lookup, 'archive', r.site, null)
            : lineSite.get(`${key(r)}|${label}`) ?? diveSite.get(key(r)) ?? null;
        remember(transects, await upsertTransect(t, {
            dive: diveId, label, kind: 'survey', site, start, end, doNotProcess: Boolean(text(r.dnp)),
            notes: text(r.note), import: imp, source: num(r.id),
        }), diveId, 'survey', start, end, label);
    }
    const stops = [];
    for await (const r of readCsv(findCsv(dir, ['List_StopsPulls']))) {
        stops.push({ dive: r.dive, diveId: await dive(r), types: segmentTypes(r.deviation_type), start: fromSec(r.bsec),
            end: endAfter(fromSec(r.bsec), fromSec(r.esec)), notes: text(r.note), source: num(r.id) });
    }
    await placeSegments(t, transects, stops, imp);

    const writer = new PositionWriter(t);
    for await (const r of readCsv(findCsv(dir, ['Data_ROVposition']))) {
        report.add('position rows read');
        const lon = num(r.lon);
        await writer.add({
            dive_id: await dive(r), recorded_at: fromSec(r.sec), latitude: num(r.lat), longitude: lon, utm_zone: utmZoneOf(num(r.x), num(r.y), num(r.lat), lon),
            easting: num(r.x), northing: num(r.y), easting_raw: num(r.x_raw), northing_raw: num(r.y_raw), depth_m: num(r.depth),
            heading: num(r.rov_heading), pitch: num(r.pitch), altitude_m: num(r.down_range), forward_range_m: num(r.forward_range),
            temperature: num(r.temperature), import_id: imp,
        });
    }
    await writer.flush();
    const ctdCsv = findCsv(dir, ['Data_CTD']);
    if (ctdCsv) {
        const ctd = new PositionWriter(t, 'ctd_samples', CTD_COLUMNS, 'CTD readings');
        for await (const r of readCsv(ctdCsv)) {
            report.add('CTD rows read');
            await ctd.add({
                dive_id: await dive(r), recorded_at: fromSec(r.sec), temperature: num(r.temperature), conductivity: num(r.conductivity),
                pressure: num(r.pressure), depth_m: num(r.depth), dissolved_oxygen: num(r.oxygen), oxygen_saturation: num(r.oxygensaturation),
                oxygen_percent: num(r.oxygenpercent), salinity: num(r.salinity), import_id: imp,
            });
        }
        await ctd.flush();
    }

    if (!await observationsBlocked(t, source)) {
        const obs = new ObservationImporter(t, imp, aliases);
        await obs.prepare();
        for (const spec of ARCHIVE_OBSERVATIONS) {
            const csv = findCsv(dir, spec.csv);
            if (!csv) continue;
            for await (const r of readCsv(csv)) {
                await obs.add({
                    ...archiveObservation(r, spec, diveDate.get(key(r))), table: spec.csv[0], sourceId: r.id, raw: r, type: spec.type,
                    project: await project(r), dive: text(r.dive), line: text(r.line), processor: r.processor,
                });
            }
        }
        await obs.finish();
    }
    for (const pid of new Set(projectIds.values())) if (pid) await fillDiveSpans(t, pid);
    return [...new Set(projectIds.values())].filter(Boolean);
}

// ----------------------------------------------------------------------------- the MPA survey database

/**
 * Whether MARP already has a source row, record by record (`entry.match: "row"`): the same kind on
 * the same dive, within a second, of the same species by code or name. Each MARP record stands for
 * one source row. From MARP's records as `{ type, dive, at, taxserial, comname }`, `at` in Unix seconds.
 *
 * @param {Array<Object>} rows
 * @returns {function(string, Object): boolean}
 */
function rowHaves(rows) {
    const have = new Map();
    for (const o of rows) {
        if (o.at == null) continue;
        const k = `${o.type}|${o.dive}|${o.at}`;
        if (!have.has(k)) have.set(k, []);
        have.get(k).push({ code: o.taxserial, name: loose(o.comname || '') });
    }
    return (type, o) => {
        const at = o.observedAt ? Math.floor(o.observedAt.getTime() / 1000) : null;
        if (at === null) return false;
        const same = (h) => (o.taxserial != null && h.code === o.taxserial) || (o.comname && h.name === loose(o.comname));
        for (const s of [at, at - 1, at + 1]) {   // the same second first
            const list = have.get(`${type}|${o.dive}|${s}`);
            const i = list ? list.findIndex(same) : -1;
            if (i >= 0) { list.splice(i, 1); return true; }
        }
        return false;
    };
}

/**
 * Whether MARP already has a source row's line (`loadMpaDb`): from the records MARP holds, as
 * `{ type, dive, line, at }` with `at` in UTC seconds, a test of a row `{ dive, line, observedAt }`
 * of a kind -- true when MARP has that kind on that line, or on that dive within 30 seconds.
 *
 * @param {Array<Object>} rows
 * @returns {function(string, Object): boolean}
 */
function lineHaves(rows) {
    const NEAR_S = 30;
    const haveLines = new Set();
    const haveSeconds = new Map();   // "type|dive" -> sorted seconds MARP has
    for (const o of rows) {
        haveLines.add(`${o.type}|${o.dive}|${o.line}`);
        if (o.at == null) continue;
        const k = `${o.type}|${o.dive}`;
        if (!haveSeconds.has(k)) haveSeconds.set(k, []);
        haveSeconds.get(k).push(Number(o.at));
    }
    for (const list of haveSeconds.values()) list.sort((a, b) => a - b);
    const near = (list, at) => {
        let lo = 0, hi = list.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < at - NEAR_S) lo = mid + 1; else hi = mid; }
        return lo < list.length && list[lo] <= at + NEAR_S;
    };
    return (type, o) => {
        if (haveLines.has(`${type}|${o.dive}|${o.line}`)) return true;
        const at = o.observedAt ? Math.floor(o.observedAt.getTime() / 1000) : null;
        const list = haveSeconds.get(`${type}|${o.dive}`);
        return Boolean(at !== null && list && near(list, at));
    };
}

/**
 * The biologists' processed MPA survey database (PostgreSQL `mpa_database`), one project per
 * export folder (`scripts/export-mpa-database.js`). Positions per second from `rovanalysis`, with
 * the lines and their stops, pulls and offs worked out from it; fish (`fish1sec`), invertebrates
 * (`invert1sec`) and habitat stretches (`habitat`) as observations. Invertebrate patches
 * (`invertseg_1sec`) are not loaded: they were not asked for (2026-12-28). Time is `Sec`, UTC seconds since 2000, as in the CAMPA files.
 *
 * **What MARP already has is kept** (decided 2026-12-28): a dive or line MARP has is left as it is,
 * and fish, inverts or habitat are added only on a line where MARP has none of that kind (nor any on
 * the dive within 30 seconds). So a project the Access archives already loaded gains only the lines
 * they lacked, and no fish is counted twice where the two keep one count in different rows.
 *
 * `entry.project` is the MARP project; the folder holds only that project's rows.
 */
async function loadMpaDb(t, dir, entry, source, lookup, aliases) {
    const project = await projectOrCreate(t, entry.project);
    const imp = await importId(t, source, 'mpadb');
    const vehicle = await vehicleId(t, entry.vehicle ?? null);
    const program = entry.program ?? 'campa';
    // `entry.tables` names the only tables an entry loads (the unlabelled rows: inverts and habitat).
    const only = Array.isArray(entry.tables) ? new Set(entry.tables) : null;
    const csv = (name) => {
        if (only && !only.has(name)) return null;
        const f = path.join(dir, `${name}.csv`);
        return fs.existsSync(f) ? f : null;
    };

    // Dives and lines: added where missing, never changed.
    const dives = new Map();
    const dive = async (n) => {
        const k = text(n);
        if (!k) return null;
        if (dives.has(k)) return dives.get(k);
        let [row] = await q(t, 'SELECT id FROM dives WHERE project_id = :project AND dive_number = :dive', { project, dive: k });
        if (row) report.add('dives already present');
        else {
            [row] = await q(t, `INSERT INTO dives (project_id, dive_number, vehicle_id, import_id) VALUES (:project, :dive, :vehicle, :imp) RETURNING id`,
                { project, dive: k, vehicle, imp });
            report.add('dives added');
        }
        dives.set(k, row.id);
        return row.id;
    };

    // First pass over the seconds: each line's span and site, and its runs of stop, pull and off.
    const posCsv = csv('rovanalysis');
    const lines = new Map();   // "dive|line" -> { dive, label, start, end, site, runs: [{type, start, end}] }
    if (posCsv) {
        for await (const r of readCsv(posCsv)) {
            const d = text(r.dive), label = text(r.line), at = fromSec(r.sec);
            if (!d || !label || !at) continue;
            const k = `${d}|${label}`;
            let l = lines.get(k);
            if (!l) { l = { dive: d, label, start: at, end: at, site: text(r.site), runs: [], open: null }; lines.set(k, l); }
            if (at < l.start) l.start = at;
            if (at > l.end) l.end = at;
            const type = text(r.stoppulloff);
            if (l.open && (l.open.type !== type || at - l.open.end > 1000)) { l.runs.push(l.open); l.open = null; }
            if (type) l.open = l.open ? { ...l.open, end: at } : { type, start: at, end: at };
        }
    }
    const transects = new Map();   // "dive|line" -> transect id
    for (const [k, l] of lines) {
        if (l.open) l.runs.push(l.open);
        const diveId = await dive(l.dive);
        let [row] = await q(t, `SELECT id FROM transects WHERE dive_id = :dive AND label = :label AND kind <> 'line' ORDER BY id LIMIT 1`, { dive: diveId, label: l.label });
        if (row) report.add('transects already present');
        else {
            [row] = await q(t,
                `INSERT INTO transects (dive_id, label, kind, site_id, start_utc, end_utc, notes, import_id)
                 VALUES (:dive, :label, 'survey', :site, :start, :end, :notes, :imp) RETURNING id`,
                { dive: diveId, label: l.label, site: resolveSite(lookup, program, l.site, null), start: l.start, end: l.end,
                    notes: FROM_POSITIONS, imp });
            report.add('transects added');
            for (const run of l.runs) await insertSegments(t, row.id, segmentTypes(run.type), { start: run.start, end: run.end, notes: null, import: imp, source: null });
        }
        transects.set(k, row.id);
    }

    // Second pass: the seconds MARP does not have.
    if (posCsv) {
        const writer = new PositionWriter(t);
        for await (const r of readCsv(posCsv)) {
            report.add('position rows read');
            const lon = num(r.lon);
            await writer.add({
                dive_id: await dive(r.dive), recorded_at: fromSec(r.sec), latitude: num(r.lat), longitude: lon,
                utm_zone: utmZoneOf(num(r.x), num(r.y), num(r.lat), lon), easting: num(r.x), northing: num(r.y), depth_m: num(r.depth),
                heading: num(r.heading), altitude_m: num(r.down_range), forward_range_m: num(r.forward_range), temperature: num(r.temperature),
                import_id: imp, source_id: num(r.id),
            });
        }
        await writer.flush();
    }

    /* What MARP already has, by line: a source row is added only where MARP has nothing of its kind
       (fish, invert, habitat) on that line, nor on that dive within 30 seconds of it -- which catches a
       line an Access copy labelled differently (NCMPA 2014's dive 16 is R1 and S4 there, S4 here).
       Not row by row: where both have a species on a line their totals agree, but the database spreads
       a count over many one-second rows where MARP holds one, so a row-by-row match added the same fish
       again (CIAP 2014B: 38,601 rows against 10,564, 338,375 fish against 403,120; 2026-12-28). */
    const marpHas = await q(t,
        `SELECT s.type, s.dive, s.line, floor(extract(epoch FROM o.observed_at))::bigint AS at, o.taxserial, o.comname
           FROM observations o JOIN sessions s ON s.session_id = o.session_id
          WHERE o.project_id = :project AND o.ml_model_id IS NULL`, { project });
    // `entry.match: "row"` matches record by record instead: for rows going into a project that has
    // next to nothing of them, where one record already there must not hold back its whole line
    // (the unlabelled CAMPA 2024 inverts, and the one Leather star boxed on dive 19 line 250).
    const alreadyHave = entry.match === 'row' ? rowHaves(marpHas) : lineHaves(marpHas);
    // `entry.existingLinesOnly`: a row loads only onto a line the project already has -- rows whose
    // project was worked out from their dive and line must not invent lines of their own.
    const existingLines = entry.existingLinesOnly
        ? new Set((await q(t, `SELECT d.dive_number AS dive, x.label FROM transects x JOIN dives d ON d.id = x.dive_id
                                WHERE d.project_id = :project AND x.kind <> 'line'`, { project })).map((r) => `${r.dive}|${r.label}`))
        : null;

    if (!await observationsBlocked(t, source)) {
        const obs = new ObservationImporter(t, imp, aliases);
        await obs.prepare();
        const tables = [
            { csv: 'fish1sec', type: 'Fish', row: (r) => ({ taxserial: num(r.taxserial), comname: text(r.commonname), count: num(r.count), sex: text(r.sex),
                coarsesize: num(r.coarsesize), extra: { file_speciesname: text(r.speciesname), unusable_data: text(r.unusable_data), transect_id: text(r.transect_id) } }) },
            { csv: 'invert1sec', type: 'Invert', row: (r) => ({ taxserial: num(r.taxserial), comname: text(r.commonname), count: num(r.count),
                extra: { file_speciesname: text(r.speciesname), unusable_data: text(r.unusable_data), transect_id: text(r.transect_id) } }) },
            { csv: 'habitat', type: 'Habitat', row: (r) => ({ taxserial: null, comname: text(r.substrate), count: 1, etc: utcClock(fromSec(r.esec)),
                extra: { unusable_data: text(r.unusable_data) } }) },
        ];
        for (const spec of tables) {
            const f = csv(spec.csv);
            if (!f) continue;
            for await (const r of readCsv(f)) {
                const o = { ...spec.row(r), table: spec.csv, sourceId: r.id, raw: r, type: spec.type, project, dive: text(r.dive), line: text(r.line),
                    processor: r.processor, tc: utcClock(fromSec(r.sec)), observedAt: fromSec(r.sec), note: text(r.note) };
                if (existingLines && !existingLines.has(`${o.dive}|${o.line}`)) { report.add(`${spec.type} rows on a line the project does not have; skipped`); continue; }
                if (alreadyHave(spec.type, o)) { report.add(`${spec.type} rows MARP already has`); continue; }
                await obs.add(o);
            }
        }
        await obs.finish();
        await loadStereoSizes(t, csv('stereosize'), project, imp, obs, transects);
    }
    await fillMpaClocks(t, imp, csv('habitat'));
    await fillDiveSpans(t, project);
    return [project];
}

/** The UTC time of day of a moment, as `tc` holds it: the Dive map adds it to the line's UTC date. */
function utcClock(at) {
    return at ? at.toISOString().slice(11, 19) : null;
}

/**
 * The time of day (`tc`) and a habitat range's end (`etc`) on this import's observations that lack
 * them. The database writes its times as full dates with a zone (`2019-08-14 15:17:16-07`), and
 * habitat's start as `BTC`, so the first loads left both empty and the Dive map could place no
 * invert or habitat record. Both come from the UTC seconds instead, which every row has. An empty
 * time is filled, and a habitat end that is not its row's is corrected; running it again changes nothing.
 */
async function fillMpaClocks(t, imp, habitatFile) {
    const [, filled] = await sequelize.query(
        `UPDATE observations o SET tc = to_char(o.observed_at AT TIME ZONE 'UTC', 'HH24:MI:SS')
           FROM observation_imports oi
          WHERE oi.observation_id = o.observation_id AND oi.import_id = $1 AND o.tc IS NULL AND o.observed_at IS NOT NULL`,
        { bind: [imp], transaction: t, type: QueryTypes.UPDATE });
    report.add('observations given their time of day', filled);
    if (!habitatFile) return;
    // Matched on the importer's own key for the row (its id and a fingerprint of the whole row):
    // the ids repeat within a project, and matching on them alone gave ranges another row's end.
    const ids = [], ends = [];
    const seen = new Map();
    for await (const r of readCsv(habitatFile)) {
        const end = utcClock(fromSec(r.esec));
        const base = `${r.id ?? ''}:${crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex').slice(0, 16)}`;
        const n = (seen.get(base) || 0) + 1;
        seen.set(base, n);
        if (end) { ids.push(n === 1 ? base : `${base}#${n}`); ends.push(end); }
    }
    // Every end that differs, so ends set wrongly before are put right.
    const [, ended] = await sequelize.query(
        `UPDATE observations o SET etc = x.e
           FROM observation_imports oi, unnest($2::varchar[], $3::varchar[]) AS x(i, e)
          WHERE oi.observation_id = o.observation_id AND oi.import_id = $1 AND oi.source_table = 'habitat'
            AND oi.source_id = x.i AND o.etc IS DISTINCT FROM x.e`,
        { bind: [imp, ids, ends], transaction: t, type: QueryTypes.UPDATE });
    report.add('habitat ranges given their end, or a corrected one', ended);
}

/**
 * The stereo cameras' fish lengths (`stereosize`), into `stereo_sizes`: one row per measurement,
 * linked to the fish observation it measures when one matches -- the same dive, the same second
 * (or one either side) and the same species, whatever line the copies file it under. A row already loaded (same import and source row) is skipped.
 */
/**
 * Which of the matching fish a stereo size measures (`loadStereoSizes`), and counts it against
 * that fish: one size per fish counted, so two fish of a species at one second share the sizes
 * rather than the first taking them all. Only when every match is full does one take another.
 *
 * @param {Array<{count: number, sizes: number}>} matches - In order of preference.
 * @returns {Object|undefined} The fish, with its `sizes` raised by one; undefined for no match.
 */
function takeSize(matches) {
    const hit = matches.find((f) => f.sizes < f.count) || matches[0];
    if (hit) hit.sizes += 1;
    return hit;
}

async function loadStereoSizes(t, file, project, imp, obs, transects) {
    if (!file) return;
    const fish = new Map();   // "dive|second" -> [{ id, code, name, count, sizes }]
    for (const o of await q(t,
        `SELECT o.observation_id AS id, s.dive, s.line, floor(extract(epoch FROM o.observed_at))::bigint AS at, o.taxserial AS code, o.comname AS name,
                o.count
           FROM observations o JOIN sessions s ON s.session_id = o.session_id
          WHERE o.project_id = :project AND s.type = 'Fish' AND o.observed_at IS NOT NULL ORDER BY o.observation_id`, { project })) {
        const k = `${o.dive}|${o.at}`;
        if (!fish.has(k)) fish.set(k, []);
        fish.get(k).push({ id: o.id, code: o.code, name: loose(o.name || ''), count: Math.max(1, Math.round(Number(o.count) || 1)), sizes: 0 });
    }
    // Sizes already loaded: a re-run links them again by the same rule, correcting earlier links.
    const done = new Map((await q(t, 'SELECT id, source_id, observation_id FROM stereo_sizes WHERE import_id = :imp', { imp }))
        .map((r) => [r.source_id, r]));
    const seen = new Set();
    for await (const r of readCsv(file)) {
        report.add('stereo sizes read');
        const sourceId = text(r.id);
        if (seen.has(sourceId)) continue;
        seen.add(sourceId);
        const dive = text(r.dive), line = text(r.line), at = fromSec(r.sec), code = num(r.taxserial), name = text(r.commonname);
        const species = obs.match('Fish', code, name);
        const sec = at ? Math.floor(at.getTime() / 1000) : null;
        const here = sec === null ? [] : [sec, sec - 1, sec + 1].flatMap((x) => fish.get(`${dive}|${x}`) || []);
        const same = here.filter((f) => (species && f.code === species.taxserial) || (code !== null && f.code === code) || (name && f.name === loose(name)));
        const hit = takeSize(same);
        const had = done.get(sourceId);
        if (had) {
            report.add('stereo sizes already present');
            if ((had.observation_id ?? null) !== (hit?.id ?? null)) {
                await q(t, 'UPDATE stereo_sizes SET observation_id = :obs WHERE id = :id', { obs: hit?.id ?? null, id: had.id });
                report.add('stereo sizes relinked');
            }
            continue;
        }
        report.add(hit ? 'stereo sizes matched to a fish observation' : 'stereo sizes with no matching fish observation');
        const length = num(r.stereosize);
        const extra = {};
        if (text(r.stereosize) && length === null) extra.file_stereosize = text(r.stereosize);
        for (const k of ['unusable_data', 'habitat_type', 'transect_id']) if (text(r[k])) extra[k] = text(r[k]);
        await q(t,
            `INSERT INTO stereo_sizes (project_id, observation_id, transect_id, dive, line, observed_at, species_id, taxserial, comname,
                                       count, sex, length_cm, processor, note, import_id, source_id, extra)
             VALUES (:project, :obs, :transect, :dive, :line, :at, :species, :code, :name, :count, :sex, :length, :processor, :note, :imp, :source, :extra)
             ON CONFLICT (import_id, source_id) DO NOTHING RETURNING id`,
            { project, obs: hit?.id ?? null, transect: transects.get(`${dive}|${line}`) ?? null, dive, line, at,
                species: species?.id ?? null, code: species ? species.taxserial : code, name: species ? species.comname : name,
                count: num(r.count) === null ? null : Math.round(num(r.count)), sex: text(r.sex), length, processor: personName(r.processor) || null,
                note: text(r.note), imp, source: sourceId, extra: Object.keys(extra).length ? JSON.stringify(extra) : null });
        report.add('stereo sizes added');
    }
}

/**
 * CIMPA (R19): invertebrate video records with no positions. `CIMPAold_Invert` holds 2005 and
 * 2006, observations and patches; `CIMPA_GORGvideo` the gorgonian survey's lines and
 * observations, 2005-2014. Each year is its own project (`CIMPA <year>`).
 */
async function loadCimpa(t, dir, entry, source, aliases) {
    const imp = await importId(t, source, 'cimpa');
    const year = (r) => (/(\d{4})/.exec(r.surveydate ?? '') || [])[1];
    const projectIds = new Map();
    const project = async (r) => {
        const y = year(r);
        if (!y) { report.problem(`${entry.file}: a row with no survey date; skipped`); return null; }
        const name = entry.projectByYear.replace('{year}', y);
        if (!projectIds.has(name)) projectIds.set(name, await projectOrCreate(t, name));
        return projectIds.get(name);
    };

    const linesCsv = findCsv(dir, ['List_LineTCs']);
    if (linesCsv) {
        const dives = new Map();
        for await (const r of readCsv(linesCsv)) {
            const pid = await project(r);
            if (!pid) continue;
            const dk = `${pid}|${String(r.dive).trim()}`;
            if (!dives.has(dk)) dives.set(dk, await upsertDive(t, { project: pid, dive: String(r.dive).trim(), import: imp }));
            const start = fromSec(r.bsec);
            await upsertTransect(t, {
                dive: dives.get(dk), label: text(r.line), kind: 'survey', site: null, start, end: endAfter(start, fromSec(r.esec)),
                notes: text(r.memo), import: imp,
            });
        }
    }

    if (!await observationsBlocked(t, source)) {
        const obs = new ObservationImporter(t, imp, aliases);
        await obs.prepare();
        const tables = [
            { csv: 'CIMPA2005_Final_invert', type: 'Invert' }, { csv: 'CIMPA2006_Final_invert', type: 'Invert' },
            { csv: 'CIMPA2005_Final_invertseg', type: 'Habitat', patch: true }, { csv: 'CIMPA2006_Final_invertseg', type: 'Habitat', patch: true },
            { csv: 'VideoInvert', type: 'Invert', gorgonian: true },
        ];
        for (const spec of tables) {
            const csv = findCsv(dir, [spec.csv]);
            if (!csv) continue;
            for await (const r of readCsv(csv)) {
                const o = archiveObservation({ ...r, sec: r.sec ?? r.bsec }, spec, null);
                if (spec.gorgonian) {
                    Object.assign(o.extra, { gorgonian_condition: text(r.g_condition), associated_taxa: text(r.g_assoctax),
                        estimated: text(r.estimated), fixed: text(r.fixed) });
                }
                await obs.add({
                    ...o, table: spec.csv, sourceId: r.obsid ?? r.id, raw: r, type: spec.type, project: await project(r),
                    dive: text(r.dive), line: text(r.line), processor: r.processor,
                });
            }
        }
        await obs.finish();
    }
    const projects = [...projectIds.values()].filter(Boolean);
    await linesFromObservations(t, projects, imp);
    for (const pid of projects) await fillDiveSpans(t, pid);
    return projects;
}

/** The note on a transect built from its observations: how a re-run tells it from a recorded one. */
const FROM_OBSERVATIONS = 'No line record in the file: start and end are the first and last observation on this line.';

/**
 * A line the observations name and the file does not record becomes a transect (and its
 * dive, if MARP has none), running from the line's first observation to its last. CIMPA
 * 2006 has no line records at all and 2005's are incomplete, but every observation names
 * its dive and line: a line number is a transect. A recorded line always wins -- a line the
 * gorgonian file records later replaces the one built here.
 */
async function linesFromObservations(t, projects, imp) {
    if (!projects.length) return;
    const lines = await q(t,
        `SELECT s.project_id, s.dive, s.line, MIN(o.observed_at) AS start, MAX(o.observed_at) AS "end"
           FROM sessions s JOIN observations o ON o.session_id = s.session_id
          WHERE s.project_id IN (:projects) AND s.type <> 'MarineDebris'
            AND NULLIF(trim(s.dive), '') IS NOT NULL AND NULLIF(trim(s.line), '') IS NOT NULL
            AND o.observed_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM transects x JOIN dives d ON d.id = x.dive_id
                             WHERE d.project_id = s.project_id AND d.dive_number = s.dive AND x.label = s.line
                               AND x.kind <> 'line' AND x.notes IS DISTINCT FROM :marker)
          GROUP BY 1, 2, 3 ORDER BY 1, 2, 4`,
        { projects, marker: FROM_OBSERVATIONS });
    const dives = new Map();
    for (const l of lines) {
        const dk = `${l.project_id}|${l.dive}`;
        if (!dives.has(dk)) {
            // An existing dive keeps its own import; only a dive no file recorded is added.
            const [d] = await q(t, 'SELECT id FROM dives WHERE project_id = :p AND dive_number = :n', { p: l.project_id, n: l.dive });
            dives.set(dk, d ? d.id : await upsertDive(t, { project: l.project_id, dive: l.dive, import: imp }));
        }
        await upsertTransect(t, {
            dive: dives.get(dk), label: l.line, kind: 'survey', site: null, start: l.start, end: l.end,
            notes: FROM_OBSERVATIONS, import: imp,
        });
        report.add('transects built from observations');
    }
}

/**
 * The Gulf file's observations, for the cruises the manifest names (R19): MARP already has
 * the others'. Times are the file's UTC `Date_Time`; the species is the file's updated one.
 */
async function loadGulfObservations(t, dir, entry, imp, source, aliases) {
    if (!entry?.observations || await observationsBlocked(t, source)) return;
    const obs = new ObservationImporter(t, imp, aliases);
    await obs.prepare();
    const tables = [
        { csv: 'Fish_Observations', key: 'fish', type: 'GULF_Fish' },
        { csv: 'Invert_Observations', key: 'invert', type: 'GULF_Inverts' },
        { csv: 'Substrate_Observations', key: 'substrate', type: 'Habitat' },
    ];
    const projects = new Map();
    for (const spec of tables) {
        const cruises = new Set(entry.observations[spec.key] || []);
        if (!cruises.size) continue;
        for await (const r of readCsv(findCsv(dir, [spec.csv]))) {
            if (!cruises.has(String(r.cruisename).replace(/\s+/g, ''))) continue;
            const name = gulfProjectName(r.cruisename);
            if (!projects.has(name)) projects.set(name, await projectByName(t, name));
            const at = fromAccessDate(r.date_time ?? r.startdate_time);
            const o = spec.key === 'substrate'
                ? { comname: text(r.substrate), taxserial: null, count: 1, etc: timeOfDay(r.enddate_time) }
                : {
                    taxserial: num(r.updated_taxserialnumber) ?? num(r.taxserialnumber), comname: text(r.updated_commonname) ?? text(r.commonname),
                    count: num(r.individualcount), coarsesize: num(r.fishtotallength), taxReview: text(r.needs_review),
                    note: text(r.identificationcomments),
                    extra: {
                        file_original_taxserial: num(r.taxserialnumber) !== num(r.updated_taxserialnumber) ? num(r.taxserialnumber) : null,
                        file_original_commonname: text(r.commonname) !== text(r.updated_commonname) ? text(r.commonname) : null,
                        scientificname: text(r.updated_scientificname), estimated_or_actual: text(r.estimated_or_actual),
                        identificationdate: text(r.identificationdate), unusable_data: text(r.unusable_data),
                    },
                };
            await obs.add({
                ...o, tc: timeOfDay(r.date_time ?? r.startdate_time), observedAt: at, table: spec.csv, sourceId: r.id, raw: r, type: spec.type,
                project: projects.get(name), dive: text(r.cruisedivenumber), line: text(r.transectnumber),
                processor: r.identifiedby ?? r.idenitifiedby,
            });
        }
    }
    await obs.finish();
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
/**
 * `persecond` -- the Stingray survey: one CSV, a row per second of video (#393). Each row names
 * its dive, its video file and the second into it, two clocks -- the time read off the picture
 * (`osd_datetime`) and the file name's start plus the second (`filename_datetime`) -- and the
 * ROV's depth, heading, camera angle, water temperature and, where it had a fix, position.
 *
 * Decided with Isaac, 2026-12-18:
 * - **The picture's time is the record**, UTC as written. A second whose picture time is blank
 *   takes its file-name time moved by its video's usual difference between the two; a video with
 *   no picture times at all (dives 1 and 2) keeps its file-name time.
 * - **One project for every dive**, those the file gives no project included.
 * - **One transect a dive**, from its first second to its last, across all of its videos.
 * - **Sites from the manifest**: the file names none, so `diveSites` says which site each dive was at.
 *
 * Each video's clock is set from the same times, where none is set yet, so a model run over it
 * is placed on the map; observations already in it are timed by it, as setting a clock does.
 *
 * The Beagle's dive in the same survey is the same layout, made from its raw logs by
 * `osd-to-persecond.js`, and says more (decided with Isaac, 2026-12-18):
 * - **`vehicle`** in the manifest names the ROV. Its dives are `<vehicle> <n>` -- "Beagle 1" -- so
 *   they sit beside the Stingray's dive 1 in one project, with the vehicle and its own dive number.
 * - **`utmZone`**: the Beagle's position is an easting and northing, converted here.
 * - Attitude, ranges and the CTD's readings, and `suspect` on a reading the converter marked.
 */
/** `Dive01` is dive 1, as MARP numbers dives. */
const diveNumberOf = (v) => { const m = /(\d+)\s*$/.exec(String(v ?? '')); return m ? String(Number(m[1])) : text(v); };
const utcOf = (v) => {
    const s = text(v);
    if (!s || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s)) return null;
    const d = new Date(`${s.replace(' ', 'T').slice(0, 19)}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
};
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };

/**
 * A second's moment: the picture's time as written; failing that, the file name's time moved by
 * its video's usual difference between the two (`offsetMs`, null for a video with no picture times).
 *
 * @param {Object} r - A row, its headers normalised.
 * @param {number|null} offsetMs
 * @returns {Date|null}
 */
function pictureTime(r, offsetMs) {
    const byName = utcOf(r.filename_datetime);
    return utcOf(r.osd_datetime) ?? (byName && new Date(byName.getTime() + (offsetMs ?? 0)));
}

/**
 * A second's position: its latitude and longitude as written, or converted from its easting and
 * northing in the manifest's zone. Easting and northing are kept either way.
 *
 * @param {Object} r - A row, its headers normalised.
 * @param {number} [zone] - The manifest's `utmZone`.
 */
function perSecondPosition(r, zone) {
    const easting = num(r.easting), northing = num(r.northing);
    let latitude = num(r.latitude), longitude = num(r.longitude);
    if ((latitude === null || longitude === null) && zone && easting !== null && northing !== null) {
        const p = utmToLatLon(easting, northing, zone);
        if (p) ({ lat: latitude, lon: longitude } = p);
    }
    const out = { latitude, longitude };
    if (easting !== null && northing !== null) {
        Object.assign(out, { easting, northing, utm_zone: zone ?? utmZoneOf(easting, northing, latitude, longitude) });
    }
    return out;
}

async function loadPerSecond(t, dir, entry, source, lookup) {
    if (!entry.project) throw new Error('a project is required for a persecond file');
    const file = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv')).map((n) => path.join(dir, n))[0];
    if (!file) throw new Error(`${dir} has no CSV`);
    const project = await projectOrCreate(t, entry.project);
    const imp = await importId(t, source, 'persecond');
    const vehicle = entry.vehicle ? await vehicleId(t, entry.vehicle) : null;

    // First pass: each video's usual difference between its picture's clock and its file name's.
    const offsets = new Map();   // video -> [picture - file name, ms]
    for await (const r of readCsv(file)) {
        const a = utcOf(r.osd_datetime), b = utcOf(r.filename_datetime);
        if (!a || !b) continue;
        if (!offsets.has(r.video_file)) offsets.set(r.video_file, []);
        offsets.get(r.video_file).push(a - b);
    }
    const offsetOf = new Map([...offsets].map(([v, xs]) => [v, median(xs)]));

    // Second pass: every second, timed by the picture.
    const dives = new Map();     // dive number -> { id, start, end }
    const videoStarts = new Map();   // video -> [its start, ms, from each second]
    const writer = new PositionWriter(t);
    for await (const r of readCsv(file)) {
        const number = diveNumberOf(r.dive);
        const key = number && entry.vehicle ? `${entry.vehicle} ${number}` : number;
        if (!key) { report.problem(`a row with no dive (video ${r.video_file}); skipped`); continue; }
        const at = pictureTime(r, offsetOf.get(r.video_file));
        if (!at) { report.add('seconds with no time; skipped'); continue; }
        if (!dives.has(key)) {
            const site = entry.diveSites?.[number] ? resolveSite(lookup, entry.siteProgram ?? 'baja', entry.diveSites[number], null) : null;
            if (!site) report.problem(`dive ${key}: no site in the manifest`);
            const dive = { project, dive: key, site, import: imp };
            if (vehicle) Object.assign(dive, { vehicle, vehicleDiveNumber: Number(number) });
            dives.set(key, { id: await upsertDive(t, dive), site, start: at, end: at });
        }
        const d = dives.get(key);
        if (at < d.start) d.start = at;
        if (at > d.end) d.end = at;
        const second = num(r.video_second);
        if (text(r.video_file) && second !== null) {
            if (!videoStarts.has(r.video_file)) videoStarts.set(r.video_file, []);
            videoStarts.get(r.video_file).push(at.getTime() - second * 1000);
        }
        const reading = { ...perSecondPosition(r, entry.utmZone), depth_m: num(r.depth_m),
            heading: num(r.heading_deg), camera_tilt: num(r.camera_angle_deg), temperature: num(r.water_temp_c),
            pitch: num(r.pitch_deg), roll: num(r.roll_deg), altitude_m: num(r.altitude_m), forward_range_m: num(r.forward_range_m),
            conductivity: num(r.conductivity), total_dissolved_solids: num(r.total_dissolved_solids), salinity: num(r.salinity),
            specific_gravity: num(r.specific_gravity), dissolved_oxygen: num(r.dissolved_oxygen) };
        // A second the ROV reported nothing for is not a position: it only marks the dive's span.
        if (Object.values(reading).every((v) => v === null)) { report.add('seconds with no reading; not stored'); continue; }
        await writer.add({ dive_id: d.id, recorded_at: at, ...reading, suspect: bool(r.suspect),
            import_id: imp, source_id: num(r.source_line) ?? second });
    }
    await writer.flush();

    for (const [key, d] of dives) {
        await upsertTransect(t, { dive: d.id, label: key, kind: 'survey', site: d.site, start: d.start, end: d.end, import: imp });
        await q(t, 'UPDATE dives SET start_utc = COALESCE(start_utc, :s), end_utc = COALESCE(end_utc, :e) WHERE id = :id',
            { s: d.start, e: d.end, id: d.id });
    }

    // Each video's clock, where none is set: the start its seconds agree on.
    for (const [video, starts] of videoStarts) {
        const start = new Date(median(starts));
        const [held] = await q(t, 'SELECT recorded_start FROM videos WHERE video_source = :video', { video });
        if (held && held.recorded_start) { report.add('video clocks already set; kept'); continue; }
        await q(t, `INSERT INTO videos (video_source, recorded_start, start_source, start_set_at, created_at, updated_at)
                     VALUES (:video, :start, 'synced', NOW(), NOW(), NOW())
                     ON CONFLICT (video_source) DO UPDATE SET recorded_start = EXCLUDED.recorded_start,
                        start_source = EXCLUDED.start_source, start_set_at = EXCLUDED.start_set_at, updated_at = NOW()
                     RETURNING id`, { video, start });
        const timed = await videoClock.applyClock(video, start, t);
        report.add('video clocks set');
        if (timed.observations) report.add('observations timed by a video clock', timed.observations);
    }
    return [project];
}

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

    // A session that names a line with transects inside it, and nothing finer, is on the line
    // (DSC A 2018 records per line). Only where no transect has the label.
    const onLine = await q(t,
        `UPDATE sessions s SET transect_id = x.id
           FROM transects x JOIN dives d ON d.id = x.dive_id
          WHERE d.project_id = s.project_id AND d.dive_number = s.dive AND x.label = s.line AND x.kind = 'line'
            AND s.transect_id IS NULL AND s.type <> 'MarineDebris' ${scope}
         RETURNING s.session_id`, r);
    report.add('sessions linked to a line by dive and line', onLine.length);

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

/**
 * Match imported observations again, from the file's own code and name, after MARP gained
 * a species or the loader an alias. A re-import skips rows already present, so without
 * this they would keep their old match. Only rows with no species, or whose file named
 * the species differently, can change. The file's code and name are kept where they differ.
 */
async function rematchSpecies(t) {
    const m = new ObservationImporter(t, null);
    await m.prepare();
    const rows = await q(t,
        `SELECT o.observation_id, o.species_id, s.type, oi.extra,
                COALESCE((oi.extra->>'file_taxserial')::int, o.taxserial) AS code,
                COALESCE(oi.extra->>'file_commonname', o.comname) AS name
           FROM observations o JOIN observation_imports oi USING (observation_id) JOIN sessions s USING (session_id)
          WHERE o.species_id IS NULL OR oi.extra ? 'file_commonname'`);
    const hit = [];
    for (const r of rows) {
        const sp = m.match(r.type, r.code, r.name);
        if (!sp || sp.id === r.species_id) continue;
        const extra = { ...(r.extra || {}) };
        delete extra.file_taxserial; delete extra.file_commonname;
        if (r.code !== null && sp.taxserial !== r.code) extra.file_taxserial = r.code;
        if (r.name && loose(sp.comname) !== loose(r.name)) extra.file_commonname = r.name;
        hit.push({ id: r.observation_id, sp, extra, was: r.species_id });
    }
    if (hit.length) {
        await sequelize.query(
            `UPDATE observations o SET species_id = x.s, taxserial = x.c, comname = x.n, "updatedAt" = NOW()
               FROM unnest($1::int[], $2::int[], $3::int[], $4::varchar[]) AS x(id, s, c, n) WHERE o.observation_id = x.id`,
            { transaction: t, bind: [hit.map((h) => h.id), hit.map((h) => h.sp.id), hit.map((h) => h.sp.taxserial), hit.map((h) => h.sp.comname)] });
        await sequelize.query(
            `UPDATE observation_imports oi SET extra = NULLIF(x.e::jsonb, '{}'::jsonb)
               FROM unnest($1::int[], $2::text[]) AS x(id, e) WHERE oi.observation_id = x.id`,
            { transaction: t, bind: [hit.map((h) => h.id), hit.map((h) => JSON.stringify(h.extra))] });
    }
    report.add('imported observations looked at', rows.length);
    report.add('given a species where they had none', hit.filter((h) => h.was === null).length);
    report.add('moved to a different species', hit.filter((h) => h.was !== null).length);
    await m.finish();
}

// ----------------------------------------------------------------------------- main

/** A file name compared loosely: `CAMPA 2024_Submit.accdb` is `CAMPA2024_Submit.accdb`. */
const fileKey = (f) => String(f).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Print the report of one load, then clear it for the next. */
function printReport(title, applied, started) {
    console.log(`\n=== ${title}`);
    console.log(applied ? 'Applied.' : 'Dry run: everything below was done and then rolled back. Add --apply to keep it.');
    for (const [k, v] of Object.entries(report.counts)) console.log(`  ${k.padEnd(52)} ${v}`);
    if (report.problems.length) {
        console.log('\nProblems:');
        for (const p of report.problems) console.log(`  - ${p}`);
    }
    if (report.unlinked?.length) {
        const shown = report.unlinked.slice(0, 40);
        console.log(`\nSessions with no transect${report.unlinked.length > shown.length ? ` (first ${shown.length} of ${report.unlinked.length})` : ''}:`);
        for (const s of shown) {
            console.log(`  ${s.name.padEnd(12)} session ${String(s.session_id).padEnd(6)} dive ${String(s.dive).padEnd(6)} line ${String(s.line).padEnd(10)} ${s.type.padEnd(14)} ${s.observations} observations`);
        }
    }
    console.log(`\n${((Date.now() - started) / 1000).toFixed(1)} s`);
    report.counts = {}; report.problems = []; report.unlinked = null;
}

/**
 * Load one exported file inside its own transaction, kept only with `apply`.
 *
 * @param {Object} entry - Its manifest entry, or the command line's equivalent.
 * @param {string} dir - The export directory, `source.json` included.
 */
async function loadOne(entry, dir, apply, seed, lookup, aliases) {
    const started = Date.now();
    const source = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8').replace(/^﻿/, ''));
    const t = await sequelize.transaction();
    try {
        lookup.siteIds = await seedSites(t, seed);
        let projects;
        const loaders = { campa: loadCampa, mbnms: loadMbnms, noaa: loadNoaa, ocnms: loadOcnms };
        if (entry.layout === 'gulf') projects = await loadGulf(t, dir, source, lookup, entry, aliases);
        else if (entry.layout === 'archive') projects = await loadArchive(t, dir, entry, source, lookup, aliases);
        else if (entry.layout === 'cimpa') projects = await loadCimpa(t, dir, entry, source, aliases);
        else if (entry.layout === 'tracks') projects = await loadTracks(t, dir, entry, source, lookup, aliases);
        else if (entry.layout === 'persecond') projects = await loadPerSecond(t, dir, entry, source, lookup);
        else if (entry.layout === 'mpadb') projects = await loadMpaDb(t, dir, entry, source, lookup, aliases);
        else if (loaders[entry.layout]) {
            if (!entry.project) throw new Error(`a project is required for a ${entry.layout} file`);
            projects = await loaders[entry.layout](t, dir, entry.project, source, lookup);
        } else throw new Error(`unknown layout "${entry.layout}"`);
        await linkSessions(t, projects);
        if (apply) await t.commit(); else await t.rollback();
    } catch (err) {
        await t.rollback();
        throw err;
    }
    printReport(`${source.source_file} (${entry.layout})`, apply, started);
}

/**
 * The whole folder (R17): every export in `dir` is matched to its manifest entry by file
 * name and loaded in the manifest's order. An export the manifest does not know is reported
 * and not loaded; a manifest file missing from the package is reported.
 */
async function loadPackage(dir, only, apply, seed, lookup) {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
    const aliasFile = path.join(dir, 'processors.json');
    const aliases = fs.existsSync(aliasFile) ? JSON.parse(fs.readFileSync(aliasFile, 'utf8').replace(/^﻿/, '')).aliases || {} : {};
    const exports = new Map();
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, d.name, 'source.json');
        if (!d.isDirectory() || !fs.existsSync(src)) continue;
        const file = JSON.parse(fs.readFileSync(src, 'utf8').replace(/^﻿/, '')).source_file;
        exports.set(fileKey(file), { dir: path.join(dir, d.name), file });
    }
    const known = new Set(manifest.files.map((f) => fileKey(f.file)));
    for (const [k, e] of exports) if (!known.has(k)) console.log(`NOT IMPORTED: ${e.file} is not in the manifest (${path.relative(process.cwd(), MANIFEST_FILE)}).`);
    for (const entry of manifest.files) {
        if (only && fileKey(only) !== fileKey(entry.file)) continue;
        if (entry.skip) { console.log(`skipped: ${entry.file} -- ${entry.skip}`); continue; }
        const e = exports.get(fileKey(entry.file));
        if (!e) { console.log(`NOT IN THIS PACKAGE: ${entry.file}`); continue; }
        await loadOne(entry, e.dir, apply, seed, lookup, aliases);
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const apply = Boolean(args.apply);
    // The report is the output; a line per statement would bury it.
    sequelize.options.logging = false;
    const seed = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'));
    const lookup = { byKey: new Map(seed.spellings.map((s) => [`${s.program}|${s.site ?? ''}|${s.label ?? ''}`, s.code])) };

    if (args.package) return loadPackage(args.package, args.only, apply, seed, lookup);
    if (args.layout) {
        if (!args.csv) throw new Error('--csv <export directory> is required');
        return loadOne({ layout: args.layout, project: args.project }, args.csv, apply, seed, lookup, {});
    }
    if (!args['link-sessions'] && !args.rematch) throw new Error('--package <dir>, --layout ... --csv <dir>, --link-sessions or --rematch is required');
    const started = Date.now();
    const t = await sequelize.transaction();
    try {
        if (args.rematch) await rematchSpecies(t); else await linkSessions(t, []);
        if (apply) await t.commit(); else await t.rollback();
    } catch (err) {
        await t.rollback();
        throw err;
    }
    printReport(args.rematch ? 'match species again' : 'link sessions', apply, started);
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

module.exports = {
    readCsv, headerKey, fromSec, fromAccessDate, fromDateAndTime, endAfter, segmentTypes, gulfProjectName, utmZone, utmToLatLon,
    timeOfDay, loose, personName, fileKey, archiveObservation, ObservationImporter, utmZoneOf, lineHaves, rowHaves, takeSize,
    realSec, DayRollover, span, ontoDive, isTransitLabel, diveNumberOf, pictureTime, perSecondPosition,
};
