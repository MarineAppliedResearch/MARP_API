'use strict';

/**
 * Test reports (#408): every table and figure the MARE/CDFW MPA reports print, and the products
 * the #408 research asked for, regenerated from MARP's records.
 *
 * Each report is a query over the selected cruises' survey lines (transects of kind 'survey'),
 * grouped as the caller asks. Per-second values -- distance, swath area, habitat class, usable
 * seconds and sampling units -- come from the report cache (service/report-cache.service.js),
 * built once per cruise the way the reports describe their method.
 *
 * Records counted: people's, plus model-made ones a reviewer marked reviewed or corrected (a
 * corrected one counts under the reviewer's species). `source` can narrow that to people's
 * only, or widen it to every record.
 *
 * @module service/reports.service
 */

const db = require('../model');
const cache = require('./report-cache.service');

class ReportError extends Error {
    constructor(message) { super(message); this.status = 400; }
}

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });

// ============================================================================ the choices

/** What a report can be grouped by: each a column of the `lines` CTE. */
const GROUPS = {
    cruise: { label: 'Cruise', sql: 'l.cruise' },
    year: { label: 'Year', sql: 'l.year' },
    side: { label: 'MPA or reference', sql: 'l.side' },
    mpa: { label: 'MPA (from the track)', sql: "coalesce(l.mpa_name, 'Outside MPAs')" },
    mpatype: { label: 'MPA type', sql: "coalesce(l.mpa_type, 'Outside MPAs')" },
    region: { label: 'Study region', sql: 'l.mpa_region' },
    sitegroup: { label: 'Site pair (code)', sql: 'l.sitegroup' },
    site: { label: 'Site', sql: 'l.site' },
    protection: { label: 'Protection (site table)', sql: 'l.protection' },
    dive: { label: 'Dive', sql: "l.cruise || ' · dive ' || l.dive" },
    line: { label: 'Line', sql: "l.cruise || ' · dive ' || l.dive || ' · line ' || l.line" },
};

const HAB = { 1: 'Hard', 2: 'Mixed', 3: 'Soft' };
const SUBSTRATES = { rock: 1, boulder: 2, cobble: 4, gravel: 8, sand: 16, mud: 32 };
const COVER_CLASS = { 1: '<25%', 2: '25–50%', 3: '50–75%', 4: '>75%' };

const STATEWIDE = ['CIAP 2014A', 'CIAP 2014B', 'CIAP 2014C', 'CIAP 2015D', 'CIAP 2016E'];
const NORTH_COAST = ['NCMPA 2014', 'NCMPA 2015'];
const CHANNEL_ISLANDS = ['CIMPA 2005', 'CIMPA 2006', 'CIMPA 2007', 'CIMPA 2008'];
const NCC = ['NCCMPA 2011'];
const CENTRAL = ['CCMPA 2007', 'CCMPA 2008', 'CCMPA 2009'];

/**
 * The reports. `params` are the extra choices each takes; `presets` rerun a published table.
 * `section` places it in the rail.
 */
const REPORTS = {
    headline: { section: 'Survey', title: 'Headline numbers', icon: 'bi-speedometer2', params: [],
        about: 'Cruises, dives, lines, km, area, hours, fish and invertebrates, taxa and transects.',
        presets: [
            { name: 'Statewide 2014–16 · summary', projects: STATEWIDE, groupBy: [] },
            { name: 'North Coast 2017 · summary', projects: NORTH_COAST, groupBy: ['year'] },
        ] },
    effort: { section: 'Survey', title: 'Survey effort', icon: 'bi-signpost-split', params: ['sideBy'],
        about: 'Sites, lines, km, area, hours, transects and depth of the survey lines.',
        presets: [
            { name: 'Statewide 2014–16 · Table 1', projects: STATEWIDE, groupBy: ['cruise'] },
            { name: 'North Coast 2017 · Table 1', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], sideBy: 'track' },
            { name: 'Channel Islands 2008 · Table 4', projects: ['CIMPA 2008'], groupBy: ['site'] },
            { name: 'North Central Coast 2011 · effort', projects: NCC, groupBy: ['site'] },
        ] },
    history: { section: 'Survey', title: 'Survey history', icon: 'bi-grid-3x3', params: ['value', 'sideBy'],
        about: 'Sites (or MPAs) down the side, years across, with lines, km or transects.',
        presets: [
            { name: 'Channel Islands 2008 · Table 1 / Appendix 1', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009', 'CIMPA 2014', 'CIMPA 2015'], groupBy: ['site'], value: 'km' },
            { name: 'Channel Islands 2008 · Table 9 (transects)', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009'], groupBy: ['site'], value: 'transects' },
            { name: 'Statewide · MPAs surveyed by year', projects: [...STATEWIDE, ...NORTH_COAST, ...NCC, ...CENTRAL], groupBy: ['mpa'], value: 'lines' },
        ] },
    lines: { section: 'Survey', title: 'Line log', icon: 'bi-list-columns', params: ['sideBy'],
        about: 'One row per line: times, positions, speed, width, depth, usable share and habitat.',
        presets: [
            { name: 'Channel Islands 2008 · Appendix 6–7', projects: ['CIMPA 2008'], groupBy: [] },
            { name: 'North Coast 2014 · line log', projects: ['NCMPA 2014'], groupBy: [] },
        ] },
    depthEffort: { section: 'Survey', title: 'Area by depth', icon: 'bi-bar-chart-steps', params: ['bin', 'sideBy'],
        about: 'Area surveyed in each depth bin.',
        presets: [
            { name: 'North Coast 2017 · Figure 26', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], bin: 10, sideBy: 'track' },
            { name: 'Statewide 2014–16 · area by depth', projects: STATEWIDE, groupBy: ['cruise'], bin: 20 },
        ] },
    habitat: { section: 'Habitat', title: 'Habitat', icon: 'bi-layers', params: ['sideBy'],
        about: 'Hard, mixed and soft habitat, and the share of the line each substrate covered.',
        presets: [
            { name: 'Statewide 2014–16 · Figure 1', projects: STATEWIDE, groupBy: ['cruise'] },
            { name: 'North Coast 2017 · Figures 5–6', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], sideBy: 'track' },
            { name: 'Channel Islands 2008 · Tables 6–7', projects: ['CIMPA 2008'], groupBy: ['site'] },
            { name: 'Channel Islands 2008 · Appendix 7', projects: ['CIMPA 2008'], groupBy: ['line'] },
        ] },
    comparability: { section: 'Habitat', title: 'Site comparability', icon: 'bi-arrow-left-right', params: ['sideBy', 'bin'],
        about: 'Are MPA and reference sites alike? Depth and hard-bottom share of their fish transects.',
        presets: [
            { name: 'Karpov et al. 2012 · Table 1 / Figure 3', projects: CHANNEL_ISLANDS, groupBy: ['site'], sideBy: 'track', bin: 10 },
            { name: 'North Coast 2017 · MPA and reference pairs', projects: NORTH_COAST, groupBy: ['sitegroup'], sideBy: 'track', bin: 10 },
        ] },
    cover: { section: 'Habitat', title: 'Colonial cover', icon: 'bi-flower1', params: [],
        about: 'Colonial invertebrates logged as stretches with a cover class: share of the line and of each class.',
        presets: [
            { name: 'Statewide 2014–16 · colonial invertebrates', projects: STATEWIDE, groupBy: ['cruise'] },
        ] },
    rugosity: { section: 'Habitat', title: 'Rugosity', icon: 'bi-bricks', params: [],
        about: 'Share of the line in each rugosity class, where rugosity was logged.',
        presets: [{ name: 'NOAA SK 2014 · rugosity', projects: ['NOAA SK 2014'], groupBy: ['site'] }] },
    species: { section: 'Species', title: 'Species summary', icon: 'bi-list-ul', params: ['type', 'level', 'source'],
        about: 'Each taxon: how many, on how many lines, its size and its depth.',
        presets: [
            { name: 'North Coast 2017 · Table 2 (fish)', projects: NORTH_COAST, groupBy: [], type: 'Fish', source: 'people' },
            { name: 'North Coast 2017 · Table 3 (invertebrates)', projects: NORTH_COAST, groupBy: [], type: 'Invert', source: 'people' },
            { name: 'Statewide 2014–16 · appendix species tables', projects: STATEWIDE, groupBy: ['cruise'], type: 'Fish', source: 'people' },
            { name: 'Channel Islands 2008 · Appendix 3', projects: ['CIMPA 2008'], groupBy: ['site'], type: 'Fish', source: 'people' },
        ] },
    counts: { section: 'Species', title: 'Counts', icon: 'bi-123', params: ['source'],
        about: 'Fish and invertebrates counted, the taxa, and the count per kilometre of line.',
        presets: [{ name: 'Statewide 2014–16 · Tables 3–4', projects: STATEWIDE, groupBy: ['cruise'], source: 'people' }] },
    density: { section: 'Species', title: 'Density', icon: 'bi-grid-1x2', params: ['type', 'level', 'unit', 'minDensity', 'source', 'sideBy'],
        about: 'Mean density per 100 m², with SD, SE and the share of transects it was on.',
        presets: [
            { name: 'Channel Islands 2008 · Table 8', projects: ['CIMPA 2008'], groupBy: ['site'], type: 'Fish', minDensity: 0.05, source: 'people' },
            { name: 'North Coast 2017 · Appendix 3 (per site)', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figures 7 (groups)', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], type: 'Fish', level: 'group', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · invertebrates', projects: STATEWIDE, groupBy: ['cruise'], type: 'Invert', source: 'people' },
        ] },
    mpaRef: { section: 'MPA effects', title: 'MPA vs reference', icon: 'bi-shield-check', params: ['type', 'level', 'unit', 'minDensity', 'source', 'sideBy', 'c'],
        about: 'Density inside and outside, the ratio, ln(MPA/reference) with its 95% interval, and higher / similar / lower.',
        presets: [
            { name: 'Channel Islands 2008 · Table 2 / symposium verdicts', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', minDensity: 0.05, sideBy: 'track', source: 'people' },
            { name: 'Karpov et al. 2012 · Figure 5 (response ratios)', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Table 4', projects: NORTH_COAST, groupBy: [], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · per MPA pair', projects: NORTH_COAST, groupBy: ['sitegroup'], type: 'Fish', sideBy: 'track', source: 'people' },
        ] },
    trend: { section: 'MPA effects', title: 'Trends', icon: 'bi-graph-up', params: ['type', 'level', 'unit', 'source', 'sideBy', 'taxon'],
        about: 'Density by year, MPA and reference shown apart, for one taxon at a time.',
        presets: [
            { name: 'Channel Islands 2008 · Figures 25–26', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009', 'CIMPA 2014', 'CIMPA 2015'], groupBy: [], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'Channel Islands · density by site and year (Figs 12–24)', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009'], groupBy: ['site'], type: 'Fish', sideBy: 'track', source: 'people' },
        ] },
    depthDist: { section: 'Species', title: 'Density by depth', icon: 'bi-water', params: ['type', 'level', 'bin', 'source', 'sideBy'],
        about: 'Density in each depth bin, per taxon (the reports draw it as bubbles).',
        presets: [
            { name: 'Karpov et al. 2012 · Figure 4', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', bin: 10, source: 'people' },
            { name: 'North Coast 2017 · Figures 27–32', projects: NORTH_COAST, groupBy: ['side'], type: 'Fish', bin: 10, sideBy: 'track', source: 'people' },
        ] },
    habitatUse: { section: 'Species', title: 'Species and habitat', icon: 'bi-diagram-3', params: ['type', 'level', 'source'],
        about: 'Density on hard, mixed and soft bottom and on each substrate; share of records on each.',
        presets: [
            { name: 'North Coast 2017 · App. 4 (habitat use)', projects: NORTH_COAST, groupBy: [], type: 'Fish', source: 'people' },
            { name: 'North Coast 2017 · Figures 7 (groups by habitat)', projects: NORTH_COAST, groupBy: [], type: 'Fish', level: 'group', source: 'people' },
        ] },
    profile: { section: 'Species', title: 'Species profile', icon: 'bi-person-vcard', params: ['type', 'level', 'unit', 'source', 'sideBy', 'taxon'],
        about: 'One taxon across sites and years: count, lines seen on, density, depth and size.',
        presets: [
            { name: 'Copper Rockfish · statewide 2014–16 by cruise', projects: STATEWIDE, groupBy: ['cruise', 'side'], type: 'Fish', taxon: 'Copper Rockfish', source: 'people' },
            { name: 'Lingcod · North Coast by site', projects: NORTH_COAST, groupBy: ['sitegroup', 'side', 'year'], type: 'Fish', taxon: 'Lingcod', sideBy: 'track', source: 'people' },
        ] },
    sizeFreq: { section: 'Size', title: 'Size frequency', icon: 'bi-bar-chart', params: ['taxon', 'bin', 'source', 'sideBy'],
        about: 'Percent of fish in each size bin, MPA and reference, with the length at 50% maturity.',
        presets: [
            { name: 'North Coast 2017 · Figure 36 (Copper)', projects: NORTH_COAST, groupBy: [], taxon: 'Copper Rockfish', bin: 5, sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figure 41 (Lingcod)', projects: NORTH_COAST, groupBy: [], taxon: 'Lingcod', bin: 5, sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figure 35 (Canary)', projects: NORTH_COAST, groupBy: [], taxon: 'Canary Rockfish', bin: 5, sideBy: 'track', source: 'people' },
        ] },
    meanLength: { section: 'Size', title: 'Mean length', icon: 'bi-rulers', params: ['source', 'sideBy'],
        about: 'Mean length per taxon, MPA and reference, and the share at or over the length at maturity.',
        presets: [
            { name: 'North Coast 2017 · Table 6', projects: NORTH_COAST, groupBy: [], sideBy: 'track', source: 'people' },
            { name: 'Channel Islands · mean length by year', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009'], groupBy: ['year'], sideBy: 'track', source: 'people' },
        ] },
    biomass: { section: 'Size', title: 'Biomass', icon: 'bi-box', params: ['unit', 'source', 'sideBy'],
        about: 'Biomass per 100 m² from lengths and each species\' length-weight constants (W = a·L^b).',
        presets: [{ name: 'North Coast 2017 · biomass MPA vs reference', projects: NORTH_COAST, groupBy: ['side'], sideBy: 'track', source: 'people' }] },
    diversity: { section: 'Community', title: 'Diversity', icon: 'bi-tree', params: ['type', 'unit', 'source', 'sideBy'],
        about: 'Richness, Shannon, Simpson and evenness, and richness at equal effort (rarefied).',
        presets: [
            { name: 'North Coast 2017 · diversity MPA vs reference', projects: NORTH_COAST, groupBy: ['side'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · diversity by cruise', projects: STATEWIDE, groupBy: ['cruise'], type: 'Fish', source: 'people' },
        ] },
    cluster: { section: 'Community', title: 'Community similarity', icon: 'bi-diagram-2', params: ['type', 'unit', 'source', 'sideBy'],
        about: 'Bray–Curtis similarity of the groups\' mean densities: a dendrogram and an ordination (PCoA).',
        presets: [
            { name: 'North Coast 2017 · Figure 25', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · sites', projects: STATEWIDE, groupBy: ['site'], type: 'Fish', source: 'people' },
        ] },
    map: { section: 'Maps and lines', title: 'Map', icon: 'bi-map', params: ['taxon', 'type', 'source', 'sideBy'],
        about: 'The lines on the MPA boundaries, coloured by habitat, with one taxon\'s records.',
        presets: [
            { name: 'North Coast 2017 · Figure 3', projects: NORTH_COAST, groupBy: [], type: 'Fish', taxon: 'Lingcod', source: 'people' },
            { name: 'Channel Islands 2008 · Figures 2–11', projects: ['CIMPA 2008'], groupBy: [], type: 'Fish', source: 'people' },
        ] },
    alongLine: { section: 'Maps and lines', title: 'Along a line', icon: 'bi-activity', params: ['line', 'source'],
        about: 'One line: depth along it, habitat, transects and every record, each linked to its video.',
        presets: [
            { name: 'North Coast 2014 · a line', projects: ['NCMPA 2014'], groupBy: [], source: 'people' },
            { name: 'Channel Islands 2008 · a line (Figures 4–30)', projects: ['CIMPA 2008'], groupBy: [], source: 'people' },
        ] },
    debris: { section: 'Other', title: 'Marine debris', icon: 'bi-trash3', params: [],
        about: 'Debris recorded, by category, from the MarineDebris sessions.',
        presets: [{ name: 'Every cruise with debris', projects: ['Dudek 2022', 'SALT 2', 'SALT 3', 'MERCI 1', 'MERCI 3'], groupBy: ['cruise'] }] },
    review: { section: 'Other', title: 'Annotation and review', icon: 'bi-check2-square', params: [],
        about: 'Which lines were annotated, model records, and how many a reviewer checked.',
        presets: [
            { name: 'CAMPA 2025–2026', projects: ['CAMPA 2025', 'CAMPA 2026-A', 'CAMPA 2026-B'], groupBy: ['cruise'] },
            { name: 'Statewide 2014–16', projects: STATEWIDE, groupBy: ['cruise'] },
        ] },
    segments: { section: 'Other', title: 'Segment table', icon: 'bi-table', params: ['type', 'unit', 'source', 'sideBy'],
        about: 'One row per transect or segment with area, depth, habitat, position and a count per taxon, for modelling.',
        presets: [
            { name: 'Perkins et al. 2024 · 10 m segments (North Coast)', projects: NORTH_COAST, groupBy: [], type: 'Fish', unit: 'seg10', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · 100 m² fish transects', projects: STATEWIDE, groupBy: [], type: 'Fish', unit: 'transect', source: 'people' },
        ] },
};

/** What MARP's data cannot make, and why, listed on the page so nobody looks for it. */
const NOT_POSSIBLE = [
    { title: 'At-sea vs processed habitat', why: 'MARP keeps the processed habitat only.' },
    { title: 'Laser vs stereo lengths', why: 'Stereo lengths are not in MARP.' },
    { title: 'Habitat suitability maps', why: 'Need bathymetry and slope rasters MARP does not hold.' },
    { title: 'Modelled MPA effect (GLMs)', why: 'Statistics done in R; the segment table exports what they need.' },
];

// ============================================================================ checking a query

const PARAMS = {
    type: (v) => (v === undefined ? 'Fish' : ['Fish', 'Invert'].includes(v) ? v : bad('Records are Fish or Invert.')),
    level: (v) => (v === undefined ? 'taxon' : ['taxon', 'group'].includes(v) ? v : bad('Level is taxon or group.')),
    unit: (v) => (v === undefined ? 'transect' : ['transect', 'seg10', 'seg20', 'line'].includes(v) ? v : bad('Unit is transect, seg10, seg20 or line.')),
    source: (v) => (v === undefined ? 'reviewed' : ['people', 'reviewed', 'all'].includes(v) ? v : bad('Source is people, reviewed or all.')),
    sideBy: (v) => (v === undefined ? 'recorded' : ['recorded', 'track'].includes(v) ? v : bad('MPA or reference comes from the site table (recorded) or the track.')),
    status: (v) => (v === undefined ? 'all' : ['all', 'MPA', 'Reference'].includes(v) ? v : bad('Sites are all, MPA or Reference.')),
    value: (v) => (v === undefined ? 'lines' : ['lines', 'km', 'transects', 'ha'].includes(v) ? v : bad('Value is lines, km, transects or ha.')),
    minDensity: (v) => num(v, 0, 0, 1000, 'Minimum density'),
    c: (v) => num(v, 0.01, 0, 100, 'The constant added before the log'),
    bin: (v) => num(v, 10, 1, 500, 'The bin size'),
    taxon: (v) => (v === undefined || v === null || v === '' ? null : String(v)),
    line: (v) => (v === undefined || v === null || v === '' ? null : Number(v)),
};
function bad(message) { throw new ReportError(message); }
function num(v, dflt, lo, hi, name) {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) bad(`${name} must be between ${lo} and ${hi}.`);
    return n;
}

/** The query's choices, checked. */
function checked(key, body) {
    if (!REPORTS[key]) bad(`There is no report called "${key}".`);
    const projects = [...new Set((body?.projects ?? []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!projects.length) bad('Pick at least one cruise.');
    const groupBy = [...new Set(body?.groupBy ?? [])];
    const unknown = groupBy.filter((g) => !GROUPS[g]);
    if (unknown.length) bad(`Cannot group by ${unknown.join(', ')}.`);
    if (groupBy.length > 3) bad('Group by three things at most.');
    const p = { key, projects, groupBy };
    for (const [k, f] of Object.entries(PARAMS)) p[k] = f(body?.[k]);
    return p;
}

// ============================================================================ SQL pieces

/** The selected cruises' survey lines, with site, MPA, side and the grouping columns g0..gN. */
function linesSql(p) {
    const keys = p.groupBy.map((g, i) => `coalesce((${GROUPS[g].sql})::text, '(not set)') AS g${i}`);
    const side = p.sideBy === 'track'
        ? "CASE WHEN rl.mpa_name IS NOT NULL THEN 'MPA' WHEN rl.line_id IS NOT NULL THEN 'Reference' END"
        : 's.designation';
    return `lines AS (
        SELECT l.*${keys.length ? `, ${keys.join(', ')}` : ''} FROM (
          SELECT t.id, t.dive_id, t.start_utc, t.end_utc, p.project_id, p.name AS cruise, d.dive_number AS dive, t.label AS line,
                 extract(year FROM t.start_utc)::int AS year, s.code AS site, s.designation AS designation,
                 nullif(regexp_replace(coalesce(s.code, ''), '[-_ ]?[0-9]+[A-Za-z_]*$', ''), '') AS sitegroup,
                 s.protection_type AS protection, ${side} AS side,
                 rl.mpa_name, rl.mpa_type, rl.mpa_region, rl.mpa_year, rl.lat, rl.lon, rl.start_lat, rl.start_lon, rl.end_lat, rl.end_lon,
                 rl.k_mid, rl.k_bottom, rl.constants_assumed
            FROM transects t JOIN dives d ON d.id = t.dive_id JOIN projects p ON p.project_id = d.project_id
            LEFT JOIN sites s ON s.id = t.site_id
            LEFT JOIN report_lines rl ON rl.line_id = t.id
           WHERE d.project_id IN (:projects) AND t.kind = 'survey') l
        ${p.status === 'all' ? '' : 'WHERE l.side = :status'})`;
}

/** Which records count. */
function sourceSql(p) {
    if (p.source === 'people') return 'o.ml_model_id IS NULL';
    if (p.source === 'all') return 'true';
    return `(o.ml_model_id IS NULL OR rc.decision IN ('reviewed', 'corrected'))`;
}

/** The taxon a record counts under: the reviewer's correction, then its own name or group. */
function taxonSql(p) {
    const name = 'coalesce(csp.comname, o.comname)';
    return p.level === 'group' ? `coalesce(coalesce(csp.report_group, sp.report_group), '(no group) ' || ${name})` : name;
}

/** The sampling unit a second falls in, and the area it counts. */
function unitSql(p) {
    const area = p.type === 'Invert' ? 'rs.area_bottom' : 'rs.area_mid';
    const unit = {
        transect: p.type === 'Invert' ? 'rs.inv30' : 'rs.fish100',
        seg10: 'CASE WHEN rs.usable THEN floor(rs.dist / 10)::int END',
        seg20: 'CASE WHEN rs.usable THEN floor(rs.dist / 20)::int END',
        line: 'CASE WHEN rs.usable THEN 0 END',
    }[p.unit];
    return { unit, area };
}

/** Records on the lines, at their second: depth, habitat, unit. */
function obsSql(p, types = [p.type]) {
    const { unit } = unitSql(p);
    return `obs AS (
        SELECT l.*, ${taxonSql(p)} AS taxon, coalesce(o.count, 1) AS n, o.coarsesize AS size, o.observation_id AS oid, se.type AS rtype, o.observed_at,
               rs.depth, rs.hab, rs.subs, rs.usable, rs.dist, ${unit} AS unit, o.ml_model_id
          FROM observations o JOIN sessions se ON se.session_id = o.session_id JOIN lines l ON l.id = se.transect_id
          LEFT JOIN species sp ON sp.id = o.species_id
          LEFT JOIN observation_review_current rc ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
          LEFT JOIN observation_reviews rv ON rv.review_id = rc.review_id
          LEFT JOIN species csp ON csp.id = rv.corrected_species_id
          LEFT JOIN report_seconds rs ON rs.line_id = l.id AND rs.t = date_trunc('second', o.observed_at)
         WHERE se.type IN (${types.map((t) => `'${t}'`).join(', ')}) AND ${sourceSql(p)})`;
}

/** Each sampling unit: its group, line, area and mean depth; `extra` carries more line columns. */
function unitsSql(p, extra = []) {
    const { unit, area } = unitSql(p);
    const keep = [...gcols(p.groupBy), 'l.side', ...extra.map((e) => `l.${e}`)];
    return `units AS (
        SELECT ${keep.join(', ')}, l.id AS line_id, ${unit} AS unit,
               sum(${area}) AS area, avg(rs.depth) AS depth,
               sum(${area}) FILTER (WHERE rs.hab IN (1, 2)) / nullif(sum(${area}), 0) AS hardshare
          FROM lines l JOIN report_seconds rs ON rs.line_id = l.id
         WHERE ${unit} IS NOT NULL
         GROUP BY ${keep.join(', ')}, l.id, ${unit}
        HAVING sum(${area}) > 0)`;
}

const gcols = (groupBy, alias = 'l') => groupBy.map((_, i) => `${alias}.g${i}`);
const gsel = (groupBy, alias = 'l') => gcols(groupBy, alias).map((c, i) => `${c} AS g${i}`);
const gby = (groupBy, extra = [], alias = 'l') => {
    const all = [...gcols(groupBy, alias), ...extra];
    return all.length ? `GROUP BY ${all.join(', ')}` : '';
};
const oby = (groupBy, extra = [], alias = 'l') => {
    const all = [...gcols(groupBy, alias), ...extra];
    return all.length ? `ORDER BY ${all.join(', ')}` : '';
};
const gjoin = (groupBy, a, b) => (groupBy.length ? groupBy.map((_, i) => `${a}.g${i} = ${b}.g${i}`).join(' AND ') : 'true');
const groupColumns = (groupBy) => groupBy.map((g, i) => ({ key: `g${i}`, label: GROUPS[g].label }));
const r1 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 100) / 100);
const r3 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 1000) / 1000);
const col = (key, label, extra = {}) => ({ key, label, ...extra });
const fix5 = (v) => (v === null || v === undefined ? null : Number(Number(v).toFixed(5)));
const ncol = (key, label, extra = {}) => ({ key, label, num: true, ...extra });

// ============================================================================ survey

async function headline(p) {
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p, ['Fish', 'Invert'])},
        per AS (SELECT ${gsel(p.groupBy).concat(['count(DISTINCT l.project_id)::int AS cruises', 'count(DISTINCT l.dive_id)::int AS dives',
        'count(DISTINCT l.id)::int AS lines', 'count(DISTINCT l.site)::int AS sites',
        'sum(rs.dm) / 1000 AS km', 'sum(rs.area_mid) / 10000 AS ha',
        'count(rs.t) / 3600.0 AS hours',
        'count(DISTINCT (rs.line_id, rs.fish100)) FILTER (WHERE rs.fish100 IS NOT NULL)::int AS fish_transects',
        'count(DISTINCT (rs.line_id, rs.inv30)) FILTER (WHERE rs.inv30 IS NOT NULL)::int AS invert_transects']).join(', ')}
                FROM lines l LEFT JOIN report_seconds rs ON rs.line_id = l.id ${gby(p.groupBy)}),
        o AS (SELECT ${gsel(p.groupBy).concat([`sum(n) FILTER (WHERE rtype = 'Fish')::int AS fish`, `sum(n) FILTER (WHERE rtype = 'Invert')::int AS inverts`,
        `count(DISTINCT taxon) FILTER (WHERE rtype = 'Fish')::int AS fish_taxa`, `count(DISTINCT taxon) FILTER (WHERE rtype = 'Invert')::int AS invert_taxa`]).join(', ')}
                FROM obs l ${gby(p.groupBy)})
        SELECT per.*, o.fish, o.inverts, o.fish_taxa, o.invert_taxa FROM per LEFT JOIN o ON ${gjoin(p.groupBy, 'per', 'o')} ${oby(p.groupBy, [], 'per')}`, p);
    for (const r of rows) { r.km = r1(r.km); r.ha = r1(r.ha); r.hours = r1(r.hours); }
    return { columns: [...groupColumns(p.groupBy), ncol('cruises', 'Cruises'), ncol('dives', 'Dives'), ncol('sites', 'Sites'), ncol('lines', 'Lines'),
        ncol('km', 'Km'), ncol('ha', 'Area (ha)'), ncol('hours', 'Hours of line video'), ncol('fish', 'Fish counted'), ncol('fish_taxa', 'Fish taxa'),
        ncol('inverts', 'Invertebrates counted'), ncol('invert_taxa', 'Invertebrate taxa'), ncol('fish_transects', 'Fish transects (100 m²)'),
        ncol('invert_transects', 'Invertebrate transects (30 m²)')], rows, chart: null };
}

async function effort(p) {
    const rows = await q(`WITH ${linesSql(p)},
        per AS (SELECT rs.line_id, sum(rs.dm) AS m, sum(rs.dm) FILTER (WHERE rs.usable) AS um, sum(rs.area_mid) AS a,
                       count(DISTINCT rs.fish100) AS ft, count(DISTINCT rs.inv30) AS it,
                       min(rs.depth) AS dmin, max(rs.depth) AS dmax, sum(rs.depth) AS dsum, count(rs.depth) AS dn
                  FROM report_seconds rs WHERE rs.line_id IN (SELECT id FROM lines) GROUP BY 1)
        SELECT ${gsel(p.groupBy).concat([`to_char(min(l.start_utc), 'YYYY-MM-DD') AS first`, `to_char(max(l.end_utc), 'YYYY-MM-DD') AS last`,
        'count(DISTINCT l.dive_id)::int AS dives', 'count(DISTINCT l.site)::int AS sites', 'count(*)::int AS lines',
        'sum(per.m) / 1000 AS km', 'sum(per.um) / 1000 AS usable_km', 'sum(per.a) / 10000 AS ha',
        'sum(extract(epoch FROM l.end_utc - l.start_utc)) / 3600 AS hours',
        'sum(per.m) / nullif(sum(extract(epoch FROM l.end_utc - l.start_utc)), 0) AS speed',
        'sum(per.ft)::int AS fish_transects', 'sum(per.it)::int AS invert_transects',
        'min(per.dmin) AS depth_min', 'sum(per.dsum) / nullif(sum(per.dn), 0) AS depth_mean', 'max(per.dmax) AS depth_max',
        'bool_or(l.constants_assumed) AS assumed']).join(', ')}
          FROM lines l LEFT JOIN per ON per.line_id = l.id ${gby(p.groupBy)} ${oby(p.groupBy)}`, p);
    for (const r of rows) {
        for (const k of ['km', 'usable_km', 'hours', 'depth_min', 'depth_mean', 'depth_max']) r[k] = r1(r[k]);
        r.ha = r2(r.ha); r.speed = r2(r.speed);
    }
    return {
        columns: [...groupColumns(p.groupBy), col('first', 'From'), col('last', 'To'), ncol('dives', 'Dives'), ncol('sites', 'Sites'), ncol('lines', 'Lines'),
            ncol('km', 'Km'), ncol('usable_km', 'Usable km', { tip: 'Less pulls, stops and stretches marked off the line' }),
            ncol('ha', 'Area (ha)', { tip: 'Forward range × the ROV\'s mid-screen constant × distance, every second' }), ncol('hours', 'Hours'),
            ncol('speed', 'Speed (m/s)'), ncol('fish_transects', 'Fish transects'), ncol('invert_transects', 'Invert transects'),
            ncol('depth_min', 'Depth min (m)'), ncol('depth_mean', 'Depth mean (m)'), ncol('depth_max', 'Depth max (m)')],
        rows,
        notes: rows.some((r) => r.assumed) ? ["Some dives have no ROV recorded; Beagle's screen-width constants for their date were used."] : [],
        chart: { type: 'bar', series: [{ key: 'km', label: 'Km' }] },
    };
}

async function history(p) {
    if (!p.groupBy.length) p.groupBy = ['site'];
    const val = { lines: 'count(DISTINCT l.id)', km: 'sum(rs.dm) / 1000', transects: 'count(DISTINCT (rs.line_id, rs.fish100)) FILTER (WHERE rs.fish100 IS NOT NULL)', ha: 'sum(rs.area_mid) / 10000' }[p.value];
    const raw = await q(`WITH ${linesSql(p)}
        SELECT ${gsel(p.groupBy).concat(['l.year', `${val} AS v`]).join(', ')}
          FROM lines l LEFT JOIN report_seconds rs ON rs.line_id = l.id ${gby(p.groupBy, ['l.year'])}`, p);
    const years = [...new Set(raw.map((r) => r.year))].sort();
    const byKey = new Map();
    for (const r of raw) {
        const k = p.groupBy.map((_, i) => r[`g${i}`]).join('\u0001');
        if (!byKey.has(k)) byKey.set(k, Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])));
        byKey.get(k)[`y${r.year}`] = p.value === 'km' || p.value === 'ha' ? r1(Number(r.v)) : Number(r.v);
    }
    const rows = [...byKey.values()].sort((a, b) => p.groupBy.map((_, i) => String(a[`g${i}`]).localeCompare(String(b[`g${i}`]))).find((x) => x) || 0);
    for (const r of rows) { r.years = years.filter((y) => r[`y${y}`]).length; }
    return { columns: [...groupColumns(p.groupBy), ...years.map((y) => ncol(`y${y}`, String(y))), ncol('years', 'Years surveyed')],
        rows, chart: null, facts: [`${p.value} per year`] };
}

async function lines(p) {
    const rows = await q(`WITH ${linesSql(p)},
        per AS (SELECT rs.line_id, sum(rs.dm) AS m, sum(rs.dm) FILTER (WHERE rs.usable) AS um, sum(rs.area_mid) AS a,
                       avg(rs.fr * l.k_mid) AS width, min(rs.depth) AS dmin, max(rs.depth) AS dmax, avg(rs.depth) AS dmean,
                       sum(rs.dm) FILTER (WHERE rs.hab = 1) AS hard, sum(rs.dm) FILTER (WHERE rs.hab = 2) AS mixed,
                       sum(rs.dm) FILTER (WHERE rs.hab = 3) AS soft, sum(rs.dm) FILTER (WHERE rs.hab = 4) AS off,
                       ${Object.entries(SUBSTRATES).map(([k, b]) => `sum(rs.dm) FILTER (WHERE rs.subs & ${b} > 0 AND rs.hab <> 4) AS "${k}"`).join(', ')},
                       count(DISTINCT rs.fish100) AS ft
                  FROM report_seconds rs JOIN lines l ON l.id = rs.line_id GROUP BY 1)
        SELECT l.id AS line_id, l.cruise, l.dive, l.line, l.site, l.side, l.mpa_name, to_char(l.start_utc, 'YYYY-MM-DD') AS date,
               l.start_utc, l.end_utc, l.start_lat, l.start_lon, l.end_lat, l.end_lon, per.*
          FROM lines l LEFT JOIN per ON per.line_id = l.id ORDER BY l.start_utc`, p);
    const hms = (v) => (v ? new Date(v).toISOString().slice(11, 19) : null);
    for (const r of rows) {
        const habm = (r.hard || 0) + (r.mixed || 0) + (r.soft || 0);
        Object.assign(r, {
            start: hms(r.start_utc), end: hms(r.end_utc), km: r2(r.m / 1000), usable: r.m ? r1((100 * (r.um || 0)) / r.m) : null,
            speed: r.m ? r2(r.m / ((new Date(r.end_utc) - new Date(r.start_utc)) / 1000)) : null, width: r2(r.width),
            area: r.a ? Math.round(r.a) : null, depth_min: r1(r.dmin), depth_mean: r1(r.dmean), depth_max: r1(r.dmax),
            start_lat: fix5(r.start_lat), start_lon: fix5(r.start_lon), end_lat: fix5(r.end_lat), end_lon: fix5(r.end_lon),
            p_hard: habm ? r1((100 * (r.hard || 0)) / habm) : null, p_mixed: habm ? r1((100 * (r.mixed || 0)) / habm) : null,
            p_soft: habm ? r1((100 * (r.soft || 0)) / habm) : null, p_off: r.m ? r1((100 * (r.off || 0)) / r.m) : null,
            ...Object.fromEntries(Object.keys(SUBSTRATES).map((k) => [`p_${k}`, habm ? r1((100 * (r[k] || 0)) / habm) : null])),
        });
    }
    return {
        columns: [col('cruise', 'Cruise'), col('date', 'Date'), col('dive', 'Dive'), col('line', 'Line'), col('site', 'Site'), col('side', 'MPA or reference'),
            col('mpa_name', 'MPA (track)'), col('start', 'Start (UTC)'), col('end', 'End (UTC)'), ncol('start_lat', 'Start lat'), ncol('start_lon', 'Start lon'),
            ncol('end_lat', 'End lat'), ncol('end_lon', 'End lon'), ncol('km', 'Km'), ncol('speed', 'Speed (m/s)'), ncol('width', 'Mean width (m)'),
            ncol('area', 'Area (m²)'), ncol('depth_min', 'Depth min'), ncol('depth_mean', 'Depth mean'), ncol('depth_max', 'Depth max'),
            ncol('usable', '% usable'), ncol('ft', 'Fish transects'), ncol('p_hard', '% hard'), ncol('p_mixed', '% mixed'), ncol('p_soft', '% soft'),
            ...Object.keys(SUBSTRATES).map((k) => ncol(`p_${k}`, `% ${k}`)), ncol('p_off', '% off line'),
            col('line_id', 'Profile', { link: 'alongLine' })],
        rows, chart: null,
    };
}

async function depthEffort(p) {
    const rows = await q(`WITH ${linesSql(p)}
        SELECT ${gsel(p.groupBy).concat([`floor(rs.depth / :bin) * :bin AS bin`, 'sum(rs.area_mid) AS a', 'sum(rs.dm) AS m']).join(', ')}
          FROM lines l JOIN report_seconds rs ON rs.line_id = l.id WHERE rs.depth IS NOT NULL AND rs.usable
          ${gby(p.groupBy, ['floor(rs.depth / :bin) * :bin'])} ${oby(p.groupBy, ['bin'])}`, p);
    for (const r of rows) { r.depth = `${r.bin}–${Number(r.bin) + p.bin} m`; r.area = Math.round(r.a); r.km = r2(r.m / 1000); }
    return { columns: [...groupColumns(p.groupBy), col('depth', 'Depth'), ncol('area', 'Area (m²)'), ncol('km', 'Km')],
        rows, chart: { type: 'grouped', x: 'depth', series: 'groups', value: 'area', label: 'Area (m²)' } };
}

// ============================================================================ habitat

async function habitat(p) {
    const rows = await q(`WITH ${linesSql(p)}
        SELECT ${gsel(p.groupBy).concat(['count(DISTINCT l.id)::int AS lines', 'sum(rs.dm) AS m',
        "sum(rs.dm) FILTER (WHERE rs.hab IN (1, 2, 3)) AS hm", ...[1, 2, 3].map((h) => `sum(rs.dm) FILTER (WHERE rs.hab = ${h}) AS h${h}`),
        ...Object.entries(SUBSTRATES).map(([k, b]) => `sum(rs.dm) FILTER (WHERE rs.subs & ${b} > 0 AND rs.hab <> 4) AS "${k}"`),
        'sum(rs.dm) FILTER (WHERE rs.hab = 4) AS off', 'sum(rs.dm) FILTER (WHERE rs.hab = 0) AS none']).join(', ')}
          FROM lines l JOIN report_seconds rs ON rs.line_id = l.id ${gby(p.groupBy)} ${oby(p.groupBy)}`, p);
    for (const r of rows) {
        const pc = (v, d) => (d ? r1((100 * (v || 0)) / d) : null);
        Object.assign(r, { km: r2(r.m / 1000), hard: pc(r.h1, r.hm), mixed: pc(r.h2, r.hm), soft: pc(r.h3, r.hm),
            ...Object.fromEntries(Object.keys(SUBSTRATES).map((k) => [`s_${k}`, pc(r[k], r.hm)])),
            p_off: pc(r.off, r.m), unlogged: pc(r.none, r.m) });
    }
    return {
        columns: [...groupColumns(p.groupBy), ncol('lines', 'Lines'), ncol('km', 'Km'),
            ncol('hard', '% hard', { tip: 'Rock and/or boulder (or old asphalt) only' }),
            ncol('mixed', '% mixed', { tip: 'Rock or boulder together with cobble, gravel, sand or mud' }),
            ncol('soft', '% soft', { tip: 'Cobble, gravel, sand and/or mud only' }),
            ...Object.keys(SUBSTRATES).map((s) => ncol(`s_${s}`, `% ${s}`, { tip: `Share of the line where ${s} was logged; substrates overlap` })),
            ncol('p_off', '% off line'), ncol('unlogged', '% no habitat')],
        rows,
        chart: { type: 'stacked', series: [{ key: 'hard', label: 'Hard' }, { key: 'mixed', label: 'Mixed' }, { key: 'soft', label: 'Soft' }], max: 100 },
    };
}

async function comparability(p) {
    const P = { ...p, type: 'Fish', unit: 'transect' };
    const sites = await q(`WITH ${linesSql(P)}, ${unitsSql(P)}
        SELECT ${gsel(P.groupBy, 'u').concat(['u.side', 'count(*)::int AS transects', 'avg(u.depth) AS depth', 'stddev_samp(u.depth) AS sd',
        'avg(u.hardshare) * 100 AS hard', 'sum(u.area) AS area']).join(', ')}
          FROM units u ${gby(P.groupBy, ['u.side'], 'u')} ${oby(P.groupBy, ['u.side'], 'u')}`, P);
    for (const r of sites) {
        const ci = r.transects > 1 ? 1.96 * (r.sd / Math.sqrt(r.transects)) : null;
        Object.assign(r, { depth_mean: r1(r.depth), depth_lo: ci === null ? null : r1(r.depth - ci), depth_hi: ci === null ? null : r1(r.depth + ci),
            hard: r1(r.hard), area: Math.round(r.area) });
    }
    const bins = await q(`WITH ${linesSql(P)}, ${unitsSql(P)}
        SELECT u.side, floor(u.depth / :bin) * :bin AS bin, count(*)::int AS n, floor(u.hardshare * 10) * 10 AS hb
          FROM units u GROUP BY 1, 2, 4`, P);
    // Transects per depth bin and per 10% hard-bottom bin, MPA beside reference.
    const depthBins = {}; const hardBins = {};
    for (const b of bins) {
        const d = `${b.bin}–${Number(b.bin) + p.bin} m`; const h = `${Math.min(Number(b.hb), 90)}–${Math.min(Number(b.hb), 90) + 10}%`;
        depthBins[d] = depthBins[d] || { bin: d, MPA: 0, Reference: 0, sort: Number(b.bin) };
        hardBins[h] = hardBins[h] || { bin: h, MPA: 0, Reference: 0, sort: Number(b.hb) };
        if (b.side) { depthBins[d][b.side] = (depthBins[d][b.side] || 0) + b.n; hardBins[h][b.side] = (hardBins[h][b.side] || 0) + b.n; }
    }
    return {
        columns: [...groupColumns(P.groupBy), col('side', 'MPA or reference'), ncol('transects', 'Fish transects'), ncol('area', 'Area (m²)'),
            ncol('depth_mean', 'Mean depth (m)'), ncol('depth_lo', '95% CI low'), ncol('depth_hi', '95% CI high'),
            ncol('hard', '% hard or mixed', { tip: 'Mean share of each transect\'s area on hard or mixed habitat' })],
        rows: sites,
        extra: [
            { title: 'Fish transects by depth', rows: Object.values(depthBins).sort((a, b) => a.sort - b.sort) },
            { title: 'Fish transects by share of hard or mixed habitat', rows: Object.values(hardBins).sort((a, b) => a.sort - b.sort) },
        ],
        chart: { type: 'paired', from: 'extra' },
    };
}

/** Stretch-logged classes (colonial cover, rugosity): the share of the line under each. */
async function stretches(p, where, classOf, labelOf) {
    const rows = await q(`WITH ${linesSql(p)},
        st AS (SELECT se.transect_id AS line_id, o.comname AS taxon, ${classOf} AS cls, o.observed_at AS s0,
                      o.observed_at + make_interval(secs => mod((extract(epoch FROM o.etc::interval - o.tc::interval) + 86400)::numeric, 86400)::float) AS s1
                 FROM observations o JOIN sessions se ON se.session_id = o.session_id
                WHERE se.transect_id IN (SELECT id FROM lines) AND ${where}
                  AND o.etc ~ '^\\d{1,2}:\\d{2}:\\d{2}$' AND o.tc ~ '^\\d{1,2}:\\d{2}:\\d{2}$'),
        len AS (SELECT ${gsel(p.groupBy).concat(['sum(rs.dm) AS m']).join(', ')} FROM lines l JOIN report_seconds rs ON rs.line_id = l.id
                 WHERE rs.usable ${gby(p.groupBy)}),
        cov AS (SELECT DISTINCT ${gsel(p.groupBy).concat(['st.taxon', 'st.cls', 'rs.line_id', 'rs.t', 'rs.dm']).join(', ')}
                  FROM lines l JOIN st ON st.line_id = l.id JOIN report_seconds rs ON rs.line_id = l.id AND rs.t >= st.s0 AND rs.t < st.s1 AND rs.usable)
        SELECT ${gsel(p.groupBy, 'cov').concat(['cov.taxon', 'cov.cls', 'sum(cov.dm) AS m', 'max(len.m) AS total']).join(', ')}
          FROM cov JOIN len ON ${gjoin(p.groupBy, 'cov', 'len')}
         ${gby(p.groupBy, ['cov.taxon', 'cov.cls'], 'cov')}`, p);
    const byKey = new Map();
    const classes = [...new Set(rows.map((r) => r.cls))].sort();
    for (const r of rows) {
        const k = [...p.groupBy.map((_, i) => r[`g${i}`]), r.taxon].join('\u0001');
        if (!byKey.has(k)) byKey.set(k, { ...Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), taxon: r.taxon, m: 0, total: r.total });
        const o = byKey.get(k); o.m += r.m; o[`c${r.cls}`] = r.m;
    }
    const out = [...byKey.values()].map((o) => ({ ...o, km: r2(o.m / 1000), pct: r1((100 * o.m) / o.total),
        ...Object.fromEntries(classes.map((c) => [`p${c}`, o[`c${c}`] ? r1((100 * o[`c${c}`]) / o.m) : null])) }))
        .sort((a, b) => b.m - a.m);
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', 'Logged as'), ncol('km', 'Km'), ncol('pct', '% of usable line'),
            ...classes.map((c) => ncol(`p${c}`, labelOf(c), { tip: 'Share of this taxon\'s stretches in this class' }))],
        rows: out, chart: { type: 'hbar', label: 'taxon', top: 25, series: [{ key: 'pct', label: '% of usable line' }] },
    };
}

const cover = (p) => stretches(p, "se.type = 'Habitat' AND o.coarsesize BETWEEN 1 AND 4", 'o.coarsesize::int', (c) => `% at ${COVER_CLASS[c] || c} cover`);
const rugosity = (p) => stretches(p, "se.type = 'Rugosity'", "o.comname", (c) => `% ${c}`);

// ============================================================================ species

async function species(p) {
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p)},
        t AS (SELECT ${gsel(p.groupBy).concat(['count(*)::int AS all_lines']).join(', ')} FROM lines l ${gby(p.groupBy)})
        SELECT ${gsel(p.groupBy).concat(['l.taxon', 'sum(l.n)::int AS counted', 'count(*)::int AS records', 'count(DISTINCT l.id)::int AS lines',
        'max(t.all_lines) AS all_lines', 'count(l.size)::int AS sized', 'avg(l.size) AS size_mean', 'min(l.size)::float AS size_min',
        'max(l.size)::float AS size_max', 'avg(l.depth) AS depth_mean', 'min(l.depth) AS depth_min', 'max(l.depth) AS depth_max',
        'count(*) FILTER (WHERE l.ml_model_id IS NOT NULL)::int AS model']).join(', ')}
          FROM obs l JOIN t ON ${gjoin(p.groupBy, 'l', 't')}
         ${gby(p.groupBy, ['l.taxon'])} ${oby(p.groupBy, ['sum(l.n) DESC'])}`, p);
    for (const r of rows) {
        Object.assign(r, { lines_pct: r1((100 * r.lines) / r.all_lines), size_mean: r1(r.size_mean), depth_mean: r1(r.depth_mean),
            depth_min: r1(r.depth_min), depth_max: r1(r.depth_max) });
    }
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', p.level === 'group' ? 'Group' : 'Taxon'), ncol('counted', 'Counted'), ncol('records', 'Records'),
            ncol('lines', 'Lines seen on'), ncol('lines_pct', '% of lines'), ncol('sized', 'Sized'),
            ncol('size_mean', 'Size mean (cm)'), ncol('size_max', 'Size max (cm)'), ncol('size_min', 'Size min (cm)'),
            ncol('depth_mean', 'Depth mean (m)'), ncol('depth_max', 'Depth max (m)'), ncol('depth_min', 'Depth min (m)'),
            ncol('model', 'From models', { tip: 'Records a model made that count here' })],
        rows, chart: { type: 'hbar', label: 'taxon', top: 25, series: [{ key: 'counted', label: 'Counted' }] },
    };
}

async function counts(p) {
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p, ['Fish', 'Invert'])},
        g AS (SELECT ${gsel(p.groupBy).concat(['count(*)::int AS lines', 'sum(per.m) AS m']).join(', ')}
                FROM lines l LEFT JOIN (SELECT line_id, sum(dm) AS m FROM report_seconds GROUP BY 1) per ON per.line_id = l.id ${gby(p.groupBy)}),
        o AS (SELECT ${gsel(p.groupBy).concat(['l.rtype', 'sum(l.n)::int AS counted', 'count(DISTINCT l.taxon)::int AS taxa']).join(', ')}
                FROM obs l ${gby(p.groupBy, ['l.rtype'])})
        SELECT ${gsel(p.groupBy, 'g').concat(['g.lines', 'g.m',
        `coalesce(max(o.counted) FILTER (WHERE o.rtype = 'Fish'), 0) AS fish`, `coalesce(max(o.taxa) FILTER (WHERE o.rtype = 'Fish'), 0) AS fish_taxa`,
        `coalesce(max(o.counted) FILTER (WHERE o.rtype = 'Invert'), 0) AS inverts`, `coalesce(max(o.taxa) FILTER (WHERE o.rtype = 'Invert'), 0) AS invert_taxa`]).join(', ')}
          FROM g LEFT JOIN o ON ${gjoin(p.groupBy, 'g', 'o')}
         ${gby(p.groupBy, ['g.lines', 'g.m'], 'g')} ${oby(p.groupBy, [], 'g')}`, p);
    const total = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    const fishAll = total('fish'); const invAll = total('inverts');
    for (const r of rows) {
        r.km = r2(r.m / 1000);
        r.fish_km = r.km ? Math.round(r.fish / r.km) : null; r.fish_pct = fishAll ? r1((100 * r.fish) / fishAll) : null;
        r.inverts_km = r.km ? Math.round(r.inverts / r.km) : null; r.inverts_pct = invAll ? r1((100 * r.inverts) / invAll) : null;
    }
    return {
        columns: [...groupColumns(p.groupBy), ncol('lines', 'Lines'), ncol('km', 'Km'), ncol('fish', 'Fish counted'), ncol('fish_taxa', 'Fish taxa'),
            ncol('fish_km', 'Fish per km'), ncol('fish_pct', '% of fish'), ncol('inverts', 'Inverts counted'), ncol('invert_taxa', 'Invert taxa'),
            ncol('inverts_km', 'Inverts per km'), ncol('inverts_pct', '% of inverts')],
        rows, chart: { type: 'bar', series: [{ key: 'fish', label: 'Fish' }, { key: 'inverts', label: 'Invertebrates' }] },
    };
}

/**
 * Density per 100 m² for each group (and side, when `bySide`) and taxon, over the sampling units:
 * the mean over every unit in the group (a unit without the taxon counts as zero), its SD and SE,
 * and the share of units it was in. Taxa below `minDensity` are left out.
 */
async function densityRows(p, { bySide = false, extraGroup = null } = {}) {
    const ex = [...(bySide ? ['side'] : []), ...(extraGroup ? [extraGroup] : [])];
    const exU = ex.map((e) => `u.${e}`);
    const unitsExtra = unitsSql(p, extraGroup ? [extraGroup] : []);
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p)}, ${unitsExtra},
        nn AS (SELECT ${gsel(p.groupBy, 'u').concat(ex.map((e) => `u.${e}`), ['count(*)::int AS units', 'sum(u.area) AS area']).join(', ')}
                 FROM units u ${gby(p.groupBy, exU, 'u')}),
        c AS (SELECT ${gsel(p.groupBy, 'o').concat(ex.map((e) => `o.${e}`), ['o.id AS line_id', 'o.unit', 'o.taxon', 'sum(o.n) AS n']).join(', ')}
                FROM obs o WHERE o.unit IS NOT NULL ${gby(p.groupBy, ex.map((e) => `o.${e}`).concat(['o.id', 'o.unit', 'o.taxon']), 'o')}),
        d AS (SELECT c.*, 100.0 * c.n / u.area AS dens FROM c JOIN units u ON u.line_id = c.line_id AND u.unit = c.unit)
        SELECT ${gsel(p.groupBy, 'd').concat(ex.map((e) => `d.${e}`), ['d.taxon', 'max(nn.units) AS units', 'max(nn.area) AS area',
        'sum(d.n)::int AS counted', 'count(*)::int AS present', 'sum(d.dens) AS s1', 'sum(d.dens * d.dens) AS s2']).join(', ')}
          FROM d JOIN nn ON ${[gjoin(p.groupBy, 'd', 'nn'), ...ex.map((e) => `d.${e} IS NOT DISTINCT FROM nn.${e}`)].join(' AND ')}
         ${gby(p.groupBy, ex.map((e) => `d.${e}`).concat(['d.taxon']), 'd')}`, p);
    const units = await q(`WITH ${linesSql(p)}, ${unitsExtra}
        SELECT ${gsel(p.groupBy, 'u').concat(ex.map((e) => `u.${e}`), ['count(*)::int AS units', 'sum(u.area) AS area']).join(', ')}
          FROM units u ${gby(p.groupBy, exU, 'u')}`, p);
    for (const r of rows) {
        const N = r.units; const mean = r.s1 / N;
        const sd = N > 1 ? Math.sqrt(Math.max(0, (r.s2 - N * mean * mean) / (N - 1))) : null;
        Object.assign(r, { mean, sd, se: sd === null ? null : sd / Math.sqrt(N), fo: (100 * r.present) / N });
    }
    return { rows: rows.filter((r) => r.mean >= p.minDensity), units };
}

const unitLabel = (p) => ({ transect: p.type === 'Invert' ? 'invertebrate transects (30 m²)' : 'fish transects (100 m²)', seg10: '10 m segments', seg20: '20 m segments', line: 'whole lines' }[p.unit]);

async function density(p) {
    const { rows, units } = await densityRows(p);
    rows.sort((a, b) => p.groupBy.map((_, i) => String(a[`g${i}`]).localeCompare(String(b[`g${i}`]))).find((x) => x) || b.mean - a.mean);
    for (const r of rows) Object.assign(r, { mean: r3(r.mean), sd: r3(r.sd), se: r3(r.se), fo: r1(r.fo), area: Math.round(r.area) });
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', p.level === 'group' ? 'Group' : 'Taxon'), ncol('units', 'Units'),
            ncol('area', 'Area (m²)'), ncol('counted', 'Counted in units'), ncol('mean', 'Mean per 100 m²'), ncol('sd', 'SD'), ncol('se', 'SE'),
            ncol('fo', '% of units present', { tip: 'Frequency of occurrence' })],
        rows,
        facts: [`per ${unitLabel(p)}`, `${units.reduce((a, u) => a + u.units, 0)} units`, p.minDensity ? `taxa at ≥ ${p.minDensity} per 100 m²` : null],
        chart: { type: 'hbar', label: 'taxon', top: 25, series: [{ key: 'mean', label: 'Mean per 100 m²' }], error: 'se' },
    };
}

async function mpaRef(p) {
    const { rows } = await densityRows({ ...p, minDensity: 0 }, { bySide: true });
    const byKey = new Map();
    for (const r of rows) {
        if (r.side !== 'MPA' && r.side !== 'Reference') continue;
        const k = [...p.groupBy.map((_, i) => r[`g${i}`]), r.taxon].join('\u0001');
        if (!byKey.has(k)) byKey.set(k, { ...Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), taxon: r.taxon });
        const o = byKey.get(k);
        const s = r.side === 'MPA' ? 'm' : 'r';
        Object.assign(o, { [`${s}_mean`]: r.mean, [`${s}_se`]: r.se, [`${s}_units`]: r.units, [`${s}_fo`]: r.fo });
    }
    // Units in a side where a taxon never appeared still count: fill its zeros.
    const { units } = await densityRows({ ...p, minDensity: 0 }, { bySide: true });
    const unitsOf = (o, side) => units.filter((u) => u.side === side && p.groupBy.every((_, i) => u[`g${i}`] === o[`g${i}`])).reduce((a, u) => a + u.units, 0);
    const out = [];
    for (const o of byKey.values()) {
        o.m_units = o.m_units ?? unitsOf(o, 'MPA'); o.r_units = o.r_units ?? unitsOf(o, 'Reference');
        if (!o.m_units || !o.r_units) continue;
        o.m_mean = o.m_mean ?? 0; o.r_mean = o.r_mean ?? 0; o.m_se = o.m_se ?? 0; o.r_se = o.r_se ?? 0;
        if (Math.max(o.m_mean, o.r_mean) < p.minDensity) continue;
        const rr = Math.log((o.m_mean + p.c) / (o.r_mean + p.c));
        const se = Math.sqrt((o.m_se / (o.m_mean + p.c)) ** 2 + (o.r_se / (o.r_mean + p.c)) ** 2);
        Object.assign(o, { ratio: o.r_mean ? r2(o.m_mean / o.r_mean) : null, rr: r3(rr), rr_lo: r3(rr - 1.96 * se), rr_hi: r3(rr + 1.96 * se),
            verdict: rr - 1.96 * se > 0 ? 'Higher in MPA' : rr + 1.96 * se < 0 ? 'Lower in MPA' : 'Similar',
            m_mean: r3(o.m_mean), r_mean: r3(o.r_mean), m_se: r3(o.m_se), r_se: r3(o.r_se), m_fo: r1(o.m_fo), r_fo: r1(o.r_fo) });
        out.push(o);
    }
    out.sort((a, b) => p.groupBy.map((_, i) => String(a[`g${i}`]).localeCompare(String(b[`g${i}`]))).find((x) => x) || b.rr - a.rr);
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', p.level === 'group' ? 'Group' : 'Taxon'),
            ncol('m_mean', 'MPA per 100 m²'), ncol('m_se', 'MPA SE'), ncol('m_fo', 'MPA % present'), ncol('m_units', 'MPA units'),
            ncol('r_mean', 'Reference per 100 m²'), ncol('r_se', 'Reference SE'), ncol('r_fo', 'Reference % present'), ncol('r_units', 'Reference units'),
            ncol('ratio', 'MPA ÷ reference'), ncol('rr', 'ln ratio', { tip: `ln((MPA + c) / (reference + c)), c = ${p.c}` }),
            ncol('rr_lo', '95% low'), ncol('rr_hi', '95% high'), col('verdict', 'Verdict', { tip: 'Higher or lower when the 95% interval of the ln ratio excludes 0' })],
        rows: out,
        facts: [`per ${unitLabel(p)}`, `MPA or reference from ${p.sideBy === 'track' ? 'the track (inside an MPA or not)' : 'the site table'}`, `c = ${p.c}`],
        chart: { type: 'ratio', label: 'taxon', top: 30 },
    };
}

async function trend(p) {
    const { rows } = await densityRows({ ...p, minDensity: 0 }, { bySide: true, extraGroup: 'year' });
    const taxa = topTaxa(rows);
    const taxon = p.taxon || taxa[0] || null;
    const out = rows.filter((r) => r.taxon === taxon && (r.side === 'MPA' || r.side === 'Reference'))
        .map((r) => ({ ...r, mean: r3(r.mean), se: r3(r.se), fo: r1(r.fo) }))
        .sort((a, b) => a.year - b.year || String(a.side).localeCompare(String(b.side)));
    return {
        columns: [...groupColumns(p.groupBy), ncol('year', 'Year'), col('side', 'MPA or reference'), col('taxon', 'Taxon'), ncol('units', 'Units'),
            ncol('mean', 'Mean per 100 m²'), ncol('se', 'SE'), ncol('fo', '% present')],
        rows: out, taxa, taxon,
        chart: { type: 'trend', x: 'year', series: 'side', value: 'mean', error: 'se' },
    };
}
const topTaxa = (rows) => {
    const tot = new Map();
    for (const r of rows) tot.set(r.taxon, (tot.get(r.taxon) || 0) + (r.counted || 0));
    return [...tot.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
};

async function depthDist(p) {
    const area = p.type === 'Invert' ? 'rs.area_bottom' : 'rs.area_mid';
    const extra = p.type === 'Invert' ? 'rs.inv30 IS NOT NULL' : 'rs.fish100 IS NOT NULL';
    const ex = gcols(p.groupBy);
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p)},
        a AS (SELECT ${gsel(p.groupBy).concat(['floor(rs.depth / :bin) * :bin AS bin', `sum(${area}) AS area`]).join(', ')}
                FROM lines l JOIN report_seconds rs ON rs.line_id = l.id WHERE ${extra} AND rs.depth IS NOT NULL ${gby(p.groupBy, ['floor(rs.depth / :bin) * :bin'])}),
        c AS (SELECT ${gsel(p.groupBy).concat(['floor(l.depth / :bin) * :bin AS bin', 'l.taxon', 'sum(l.n) AS n']).join(', ')}
                FROM obs l WHERE l.unit IS NOT NULL AND l.depth IS NOT NULL ${gby(p.groupBy, ['floor(l.depth / :bin) * :bin', 'l.taxon'])})
        SELECT ${gsel(p.groupBy, 'c').concat(['c.bin', 'c.taxon', 'c.n::int AS counted', 'a.area', '100.0 * c.n / nullif(a.area, 0) AS density']).join(', ')}
          FROM c JOIN a ON a.bin = c.bin AND ${gjoin(p.groupBy, 'a', 'c')}`, p);
    void ex;
    const taxa = topTaxa(rows).slice(0, 20);
    const out = rows.filter((r) => taxa.includes(r.taxon))
        .map((r) => ({ ...r, depth: `${r.bin}–${Number(r.bin) + p.bin} m`, density: r3(r.density), area: Math.round(r.area) }))
        .sort((a, b) => taxa.indexOf(a.taxon) - taxa.indexOf(b.taxon) || a.bin - b.bin);
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', 'Taxon'), col('depth', 'Depth'), ncol('counted', 'Counted in transects'),
            ncol('area', 'Area (m²)'), ncol('density', 'Per 100 m²', { tip: 'Count in the bin ÷ area surveyed in the bin' })],
        rows: out, chart: { type: 'bubble', x: 'depth', y: 'taxon', value: 'density', taxa },
    };
}

async function habitatUse(p) {
    const area = p.type === 'Invert' ? 'rs.area_bottom' : 'rs.area_mid';
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p)},
        a AS (SELECT ${gsel(p.groupBy).concat(['rs.hab', `sum(${area}) AS area`, ...Object.entries(SUBSTRATES).map(([k, b]) => `sum(${area}) FILTER (WHERE rs.subs & ${b} > 0) AS "a_${k}"`)]).join(', ')}
                FROM lines l JOIN report_seconds rs ON rs.line_id = l.id WHERE rs.usable AND rs.hab IN (1, 2, 3) ${gby(p.groupBy, ['rs.hab'])}),
        c AS (SELECT ${gsel(p.groupBy).concat(['l.taxon', 'l.hab', 'sum(l.n) AS n', ...Object.entries(SUBSTRATES).map(([k, b]) => `sum(l.n) FILTER (WHERE l.subs & ${b} > 0) AS "n_${k}"`)]).join(', ')}
                FROM obs l WHERE l.usable AND l.hab IN (1, 2, 3) ${gby(p.groupBy, ['l.taxon', 'l.hab'])})
        SELECT c.*, a.area, ${Object.keys(SUBSTRATES).map((k) => `a."a_${k}"`).join(', ')} FROM c JOIN a ON a.hab = c.hab AND ${gjoin(p.groupBy, 'a', 'c')}`, p);
    const byKey = new Map();
    for (const r of rows) {
        const k = [...p.groupBy.map((_, i) => r[`g${i}`]), r.taxon].join('\u0001');
        if (!byKey.has(k)) byKey.set(k, { ...Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), taxon: r.taxon, n: 0, sub: {} });
        const o = byKey.get(k);
        o.n += Number(r.n); o[`d${r.hab}`] = r2((100 * r.n) / r.area); o[`n${r.hab}`] = Number(r.n);
        for (const s of Object.keys(SUBSTRATES)) { o.sub[s] = o.sub[s] || { n: 0, a: 0 }; o.sub[s].n += Number(r[`n_${s}`] || 0); o.sub[s].a += Number(r[`a_${s}`] || 0); }
    }
    const out = [...byKey.values()].map((o) => ({ ...o, counted: o.n,
        p1: r1((100 * (o.n1 || 0)) / o.n), p2: r1((100 * (o.n2 || 0)) / o.n), p3: r1((100 * (o.n3 || 0)) / o.n),
        ...Object.fromEntries(Object.keys(SUBSTRATES).map((s) => [`s_${s}`, o.sub[s].a ? r2((100 * o.sub[s].n) / o.sub[s].a) : null])) }))
        .sort((a, b) => b.n - a.n);
    for (const o of out) delete o.sub;
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', p.level === 'group' ? 'Group' : 'Taxon'), ncol('counted', 'Counted'),
            ncol('d1', 'Hard per 100 m²'), ncol('d2', 'Mixed per 100 m²'), ncol('d3', 'Soft per 100 m²'),
            ncol('p1', '% of records on hard'), ncol('p2', '% on mixed'), ncol('p3', '% on soft'),
            ...Object.keys(SUBSTRATES).map((s) => ncol(`s_${s}`, `On ${s} per 100 m²`, { tip: `Count where ${s} was logged ÷ the area where ${s} was logged` }))],
        rows: out,
        chart: { type: 'hbarStack', label: 'taxon', top: 25, series: [{ key: 'p1', label: 'Hard' }, { key: 'p2', label: 'Mixed' }, { key: 'p3', label: 'Soft' }], max: 100 },
    };
}

async function profile(p) {
    const taxaRows = await q(`WITH ${linesSql(p)}, ${obsSql(p)} SELECT taxon, sum(n)::int AS n FROM obs GROUP BY 1 ORDER BY 2 DESC`, p);
    const taxa = taxaRows.map((r) => r.taxon);
    const taxon = p.taxon || taxa[0];
    if (!taxon) return { columns: [], rows: [], taxa, chart: null };
    const P = { ...p, taxon };
    const { rows: dens, units } = await densityRows({ ...P, minDensity: 0 });
    const facts = await q(`WITH ${linesSql(P)}, ${obsSql(P)},
        t AS (SELECT ${gsel(P.groupBy).concat(['count(*)::int AS all_lines']).join(', ')} FROM lines l ${gby(P.groupBy)})
        SELECT ${gsel(P.groupBy, 't').concat(['max(t.all_lines) AS all_lines', 'coalesce(sum(l.n), 0)::int AS counted', 'count(DISTINCT l.id)::int AS lines',
        'avg(l.depth) AS depth_mean', 'min(l.depth) AS depth_min', 'max(l.depth) AS depth_max', 'count(l.size)::int AS sized', 'avg(l.size) AS size_mean',
        `count(*) FILTER (WHERE l.size >= (SELECT l50_cm FROM species_traits WHERE comname = :taxon))::int AS mature`]).join(', ')}
          FROM t LEFT JOIN obs l ON l.taxon = :taxon AND ${gjoin(P.groupBy, 'l', 't')} ${gby(P.groupBy, [], 't')} ${oby(P.groupBy, [], 't')}`, P);
    const sizes = await q(`WITH ${linesSql(P)}, ${obsSql(P)} SELECT floor(size / 5) * 5 AS bin, sum(n)::int AS n FROM obs WHERE taxon = :taxon AND size IS NOT NULL GROUP BY 1 ORDER BY 1`, P);
    const [trait] = await q('SELECT l50_cm FROM species_traits WHERE comname = :taxon', P);
    const rows = facts.map((f) => {
        const d = dens.find((x) => x.taxon === taxon && p.groupBy.every((_, i) => x[`g${i}`] === f[`g${i}`]));
        const u = units.find((x) => p.groupBy.every((_, i) => x[`g${i}`] === f[`g${i}`]));
        return { ...f, taxon, lines_pct: r1((100 * f.lines) / f.all_lines), units: u?.units ?? 0, mean: r3(d?.mean ?? 0), se: r3(d?.se ?? 0),
            fo: r1(d?.fo ?? 0), depth_mean: r1(f.depth_mean), depth_min: r1(f.depth_min), depth_max: r1(f.depth_max), size_mean: r1(f.size_mean),
            mature_pct: trait?.l50_cm && f.sized ? r1((100 * f.mature) / f.sized) : null };
    });
    return {
        columns: [...groupColumns(p.groupBy), ncol('counted', 'Counted'), ncol('lines', 'Lines seen on'), ncol('lines_pct', '% of lines'),
            ncol('units', 'Units'), ncol('mean', 'Mean per 100 m²'), ncol('se', 'SE'), ncol('fo', '% of units present'),
            ncol('depth_mean', 'Depth mean'), ncol('depth_min', 'Depth min'), ncol('depth_max', 'Depth max'),
            ncol('sized', 'Sized'), ncol('size_mean', 'Size mean (cm)'), ncol('mature_pct', '% at or over L50')],
        rows, taxa, taxon,
        extra: [{ title: `${taxon}: sizes (cm)`, rows: sizes.map((s) => ({ bin: `${s.bin}–${Number(s.bin) + 5}`, n: s.n })), l50: trait?.l50_cm ?? null }],
        chart: { type: 'bar', series: [{ key: 'mean', label: 'Mean per 100 m²' }], error: 'se' },
    };
}

// ============================================================================ size

async function sizeFreq(p) {
    const P = { ...p, type: 'Fish' };
    const taxaRows = await q(`WITH ${linesSql(P)}, ${obsSql(P)} SELECT taxon, count(size)::int AS n FROM obs WHERE size IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, P);
    const taxa = taxaRows.map((r) => r.taxon);
    const taxon = p.taxon || taxa[0];
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}
        SELECT ${gsel(P.groupBy).concat(['l.side', 'floor(l.size / :bin) * :bin AS bin', 'sum(l.n)::int AS n']).join(', ')}
          FROM obs l WHERE l.taxon = :taxon AND l.size IS NOT NULL ${gby(P.groupBy, ['l.side', 'floor(l.size / :bin) * :bin'])}`, { ...P, taxon });
    const [trait] = await q('SELECT l50_cm, source FROM species_traits WHERE comname = :taxon', { taxon });
    const tot = new Map();
    const key = (r) => [...p.groupBy.map((_, i) => r[`g${i}`]), r.side].join('\u0001');
    for (const r of rows) tot.set(key(r), (tot.get(key(r)) || 0) + r.n);
    const out = rows.map((r) => ({ ...r, side: r.side || '(not set)', size: `${r.bin}–${Number(r.bin) + p.bin}`, pct: r1((100 * r.n) / tot.get(key(r))) }))
        .sort((a, b) => a.bin - b.bin);
    const mature = [];
    if (trait?.l50_cm) {
        for (const [k, n] of tot) {
            const parts = k.split('\u0001');
            const over = rows.filter((r) => key(r) === k && Number(r.bin) >= trait.l50_cm).reduce((a, r) => a + r.n, 0);
            mature.push(`${parts.filter(Boolean).join(' · ') || 'All'}: ${r1((100 * over) / n)}% at or over ${trait.l50_cm} cm (n = ${n})`);
        }
    }
    return {
        columns: [...groupColumns(p.groupBy), col('side', 'MPA or reference'), col('size', 'Size (cm)'), ncol('n', 'Fish'), ncol('pct', '% of fish')],
        rows: out, taxa, taxon,
        facts: [trait?.l50_cm ? `L50 ${trait.l50_cm} cm (${trait.source})` : 'No length at maturity recorded for this taxon', ...mature],
        chart: { type: 'grouped', x: 'size', series: 'side', value: 'pct', label: '% of fish', vline: trait?.l50_cm ? { at: trait.l50_cm, bin: p.bin } : null },
    };
}

async function meanLength(p) {
    const P = { ...p, type: 'Fish' };
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}
        SELECT ${gsel(P.groupBy).concat(['l.taxon', 'l.side', 'count(l.size)::int AS n', 'avg(l.size) AS mean', 'stddev_samp(l.size) AS sd',
        'count(*) FILTER (WHERE l.size >= t.l50_cm)::int AS mature', 'max(t.l50_cm) AS l50']).join(', ')}
          FROM obs l LEFT JOIN species_traits t ON t.comname = l.taxon WHERE l.size IS NOT NULL
         ${gby(P.groupBy, ['l.taxon', 'l.side'])} HAVING count(l.size) >= 5`, P);
    const byKey = new Map();
    for (const r of rows) {
        const k = [...p.groupBy.map((_, i) => r[`g${i}`]), r.taxon].join('\u0001');
        if (!byKey.has(k)) byKey.set(k, { ...Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), taxon: r.taxon, l50: r.l50, total: 0 });
        const o = byKey.get(k); const s = r.side === 'MPA' ? 'm' : r.side === 'Reference' ? 'r' : 'x';
        Object.assign(o, { [`${s}_n`]: r.n, [`${s}_mean`]: r1(r.mean), [`${s}_se`]: r.n > 1 ? r2(r.sd / Math.sqrt(r.n)) : null,
            [`${s}_mature`]: r.l50 ? r1((100 * r.mature) / r.n) : null });
        o.total += r.n;
    }
    const out = [...byKey.values()].sort((a, b) => b.total - a.total);
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', 'Taxon'), ncol('l50', 'L50 (cm)'),
            ncol('m_n', 'MPA sized'), ncol('m_mean', 'MPA mean (cm)'), ncol('m_se', 'MPA SE'), ncol('m_mature', 'MPA % ≥ L50'),
            ncol('r_n', 'Reference sized'), ncol('r_mean', 'Reference mean (cm)'), ncol('r_se', 'Reference SE'), ncol('r_mature', 'Reference % ≥ L50'),
            ncol('x_n', 'Unassigned sized'), ncol('x_mean', 'Unassigned mean')],
        rows: out,
        chart: { type: 'bar', label: 'taxon', top: 20, series: [{ key: 'm_mean', label: 'MPA' }, { key: 'r_mean', label: 'Reference' }] },
    };
}

async function biomass(p) {
    const P = { ...p, type: 'Fish' };
    const { unit, area } = unitSql(P);
    void unit; void area;
    const traits = await q('SELECT comname FROM species_traits WHERE lw_a IS NOT NULL AND lw_b IS NOT NULL');
    if (!traits.length) {
        return { columns: [], rows: [], chart: null,
            notes: ['No length-weight constants are recorded yet. Add a and b for a taxon under Species traits (W = a·L^b, grams and cm) and this report fills in.'] };
    }
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}, ${unitsSql(P)},
        nn AS (SELECT ${gsel(P.groupBy, 'u').concat(['u.side', 'count(*)::int AS units']).join(', ')} FROM units u ${gby(P.groupBy, ['u.side'], 'u')}),
        c AS (SELECT ${gsel(P.groupBy, 'o').concat(['o.side', 'o.id AS line_id', 'o.unit', 'o.taxon', 'sum(o.n * t.lw_a * power(o.size, t.lw_b)) AS g']).join(', ')}
                FROM obs o JOIN species_traits t ON t.comname = o.taxon AND t.lw_a IS NOT NULL
               WHERE o.unit IS NOT NULL AND o.size IS NOT NULL ${gby(P.groupBy, ['o.side', 'o.id', 'o.unit', 'o.taxon'], 'o')}),
        d AS (SELECT c.*, 100.0 * c.g / u.area AS bd FROM c JOIN units u ON u.line_id = c.line_id AND u.unit = c.unit)
        SELECT ${gsel(P.groupBy, 'd').concat(['d.side', 'd.taxon', 'max(nn.units) AS units', 'sum(d.bd) AS s1', 'sum(d.bd * d.bd) AS s2']).join(', ')}
          FROM d JOIN nn ON ${gjoin(P.groupBy, 'd', 'nn')} AND d.side IS NOT DISTINCT FROM nn.side
         ${gby(P.groupBy, ['d.side', 'd.taxon'], 'd')}`, P);
    for (const r of rows) {
        const N = r.units; const mean = r.s1 / N; const sd = N > 1 ? Math.sqrt(Math.max(0, (r.s2 - N * mean * mean) / (N - 1))) : null;
        Object.assign(r, { mean: r1(mean), se: sd === null ? null : r1(sd / Math.sqrt(N)) });
    }
    rows.sort((a, b) => b.mean - a.mean);
    return {
        columns: [...groupColumns(p.groupBy), col('side', 'MPA or reference'), col('taxon', 'Taxon'), ncol('units', 'Units'),
            ncol('mean', 'Grams per 100 m²'), ncol('se', 'SE')],
        rows, facts: [`${traits.length} taxa with length-weight constants`], chart: { type: 'hbar', label: 'taxon', top: 25, series: [{ key: 'mean', label: 'g per 100 m²' }] },
    };
}

// ============================================================================ community

/** Per group: taxa, units each taxon was in, and counts. */
async function communityData(p) {
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p)}, ${unitsSql(p)},
        nn AS (SELECT ${gsel(p.groupBy, 'u').concat(['count(*)::int AS units', 'sum(u.area) AS area']).join(', ')} FROM units u ${gby(p.groupBy, [], 'u')}),
        c AS (SELECT ${gsel(p.groupBy, 'o').concat(['o.taxon', 'sum(o.n)::int AS n', 'count(DISTINCT (o.id, o.unit))::int AS f']).join(', ')}
                FROM obs o WHERE o.unit IS NOT NULL AND o.taxon NOT ILIKE 'UI %' AND o.taxon NOT ILIKE 'Unidentified%' ${gby(p.groupBy, ['o.taxon'], 'o')})
        SELECT c.*, nn.units, nn.area FROM c JOIN nn ON ${gjoin(p.groupBy, 'c', 'nn')}`, p);
    const groups = new Map();
    for (const r of rows) {
        const k = p.groupBy.map((_, i) => r[`g${i}`]).join(' · ') || 'All';
        if (!groups.has(k)) groups.set(k, { label: k, keys: Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), units: r.units, area: r.area, taxa: new Map() });
        groups.get(k).taxa.set(r.taxon, { n: r.n, f: r.f });
    }
    return [...groups.values()];
}

/** Expected taxa in m units drawn from N (sample-based rarefaction). */
function rarefy(freqs, N, m) {
    const logC = (n, k) => { let s = 0; for (let i = 0; i < k; i++) s += Math.log(n - i) - Math.log(k - i); return s; };
    let s = 0;
    for (const f of freqs) s += N - f < m ? 1 : 1 - Math.exp(logC(N - f, m) - logC(N, m));
    return s;
}

async function diversity(p) {
    const groups = await communityData(p);
    const mMin = Math.min(...groups.map((g) => g.units));
    const rows = groups.map((g) => {
        const counts = [...g.taxa.values()].map((t) => t.n); const tot = counts.reduce((a, b) => a + b, 0);
        const shannon = -counts.reduce((a, n) => a + (n / tot) * Math.log(n / tot), 0);
        const simpson = 1 - counts.reduce((a, n) => a + (n / tot) ** 2, 0);
        return { ...g.keys, units: g.units, counted: tot, richness: counts.length, shannon: r3(shannon), simpson: r3(simpson),
            evenness: counts.length > 1 ? r3(shannon / Math.log(counts.length)) : null,
            rarefied: r1(rarefy([...g.taxa.values()].map((t) => t.f), g.units, mMin)) };
    });
    const curves = groups.map((g) => {
        const fs = [...g.taxa.values()].map((t) => t.f);
        const step = Math.max(1, Math.round(g.units / 40));
        const pts = [];
        for (let m = 1; m <= g.units; m += step) pts.push({ x: m, y: r1(rarefy(fs, g.units, m)) });
        if (pts[pts.length - 1]?.x !== g.units) pts.push({ x: g.units, y: r1(rarefy(fs, g.units, g.units)) });
        return { label: g.label, points: pts };
    });
    return {
        columns: [...groupColumns(p.groupBy), ncol('units', 'Units'), ncol('counted', 'Counted'), ncol('richness', 'Taxa'),
            ncol('rarefied', `Taxa in ${mMin} units`, { tip: 'Expected taxa at equal effort (rarefied to the smallest group)' }),
            ncol('shannon', 'Shannon H\''), ncol('simpson', 'Simpson 1−D'), ncol('evenness', 'Evenness J\'')],
        rows, facts: ['unidentified records left out', `per ${unitLabel(p)}`],
        chart: { type: 'curves', curves, xLabel: 'Units', yLabel: 'Taxa' },
    };
}

async function cluster(p) {
    const groups = await communityData(p);
    if (groups.length < 3) return { columns: [], rows: [], chart: null, notes: ['Pick a grouping with at least three groups (sites, for example).'] };
    const taxa = [...new Set(groups.flatMap((g) => [...g.taxa.keys()]))];
    // Mean density per 100 m² for each taxon, square-root transformed (a common choice for count data).
    const vec = groups.map((g) => taxa.map((t) => Math.sqrt((100 * (g.taxa.get(t)?.n || 0)) / g.area)));
    const n = groups.length;
    const D = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => {
        let num = 0; let den = 0;
        for (let k = 0; k < taxa.length; k++) { num += Math.abs(vec[i][k] - vec[j][k]); den += vec[i][k] + vec[j][k]; }
        return den ? num / den : 0;
    }));
    // UPGMA.
    let clusters = groups.map((g, i) => ({ id: i, label: g.label, size: 1, height: 0, members: [i] }));
    const dist = (a, b) => { let s = 0; for (const i of a.members) for (const j of b.members) s += D[i][j]; return s / (a.members.length * b.members.length); };
    while (clusters.length > 1) {
        let best = null;
        for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) {
            const d = dist(clusters[i], clusters[j]);
            if (!best || d < best.d) best = { i, j, d };
        }
        const a = clusters[best.i]; const b = clusters[best.j];
        const merged = { children: [a, b], height: best.d, members: [...a.members, ...b.members] };
        clusters = clusters.filter((_, k) => k !== best.i && k !== best.j).concat([merged]);
    }
    const tree = (c) => (c.children ? { h: r3(c.height), c: c.children.map(tree) } : { label: c.label });
    // PCoA: the two leading axes of the double-centred squared distances.
    const A = D.map((row) => row.map((d) => -0.5 * d * d));
    const rm = A.map((row) => row.reduce((s, v) => s + v, 0) / n); const gm = rm.reduce((s, v) => s + v, 0) / n;
    const B = A.map((row, i) => row.map((v, j) => v - rm[i] - rm[j] + gm));
    const axes = []; let M = B.map((r) => [...r]);
    for (let k = 0; k < 2; k++) {
        let v = Array.from({ length: n }, (_, i) => Math.sin(i + 1 + k)); let lambda = 0;
        for (let it = 0; it < 300; it++) {
            const w = M.map((row) => row.reduce((s, x, j) => s + x * v[j], 0));
            const norm = Math.hypot(...w) || 1; lambda = norm; v = w.map((x) => x / norm);
        }
        axes.push({ v, lambda });
        M = M.map((row, i) => row.map((x, j) => x - lambda * v[i] * v[j]));
    }
    const total = B.reduce((s, row, i) => s + Math.max(0, row[i]), 0);
    const points = groups.map((g, i) => ({ label: g.label, x: r3(axes[0].v[i] * Math.sqrt(Math.max(0, axes[0].lambda))), y: r3(axes[1].v[i] * Math.sqrt(Math.max(0, axes[1].lambda))) }));
    const rows = groups.map((g, i) => ({ ...g.keys, units: g.units, taxa: g.taxa.size, pc1: points[i].x, pc2: points[i].y,
        nearest: groups.map((h, j) => [h.label, j === i ? Infinity : D[i][j]]).sort((a, b) => a[1] - b[1])[0][0],
        similarity: r1(100 * (1 - Math.min(...D[i].filter((_, j) => j !== i)))) }));
    return {
        columns: [...groupColumns(p.groupBy), ncol('units', 'Units'), ncol('taxa', 'Taxa'), col('nearest', 'Most similar'),
            ncol('similarity', '% Bray–Curtis similarity to it'), ncol('pc1', 'PCoA 1'), ncol('pc2', 'PCoA 2')],
        rows, facts: [`PCoA axes explain ${r1((100 * (axes[0].lambda + axes[1].lambda)) / total)}%`, 'square-root mean densities', 'unidentified records left out'],
        chart: { type: 'cluster', tree: tree(clusters[0]), points },
    };
}

// ============================================================================ maps and lines

async function map(p) {
    const tracks = await q(`WITH ${linesSql(p)}
        SELECT l.id, l.cruise, l.dive, l.line, l.site, l.side, l.mpa_name, ps.latitude AS lat, ps.longitude AS lon, rs.hab
          FROM lines l JOIN report_seconds rs ON rs.line_id = l.id
          JOIN position_samples ps ON ps.dive_id = l.dive_id AND ps.recorded_at = rs.t
         WHERE extract(epoch FROM rs.t)::bigint % 5 = 0 AND ps.latitude IS NOT NULL
         ORDER BY l.id, rs.t`, p);
    const lineMap = new Map();
    for (const t of tracks) {
        if (!lineMap.has(t.id)) lineMap.set(t.id, { id: t.id, label: `${t.cruise} · dive ${t.dive} · line ${t.line}`, site: t.site, side: t.side, mpa: t.mpa_name, pts: [] });
        lineMap.get(t.id).pts.push([Number(t.lat.toFixed(6)), Number(t.lon.toFixed(6)), t.hab]);
    }
    let taxa = [];
    let points = [];
    const taxon = p.taxon;
    const taxaRows = await q(`WITH ${linesSql(p)}, ${obsSql(p)} SELECT taxon, sum(n)::int AS n FROM obs GROUP BY 1 ORDER BY 2 DESC LIMIT 200`, p);
    taxa = taxaRows.map((r) => r.taxon);
    if (taxon) {
        points = await q(`WITH ${linesSql(p)}, ${obsSql(p)}
            SELECT o.oid, o.n, o.size, ps.latitude AS lat, ps.longitude AS lon FROM obs o
              JOIN position_samples ps ON ps.dive_id = o.dive_id AND ps.recorded_at = date_trunc('second', o.observed_at)
             WHERE o.taxon = :taxon AND ps.latitude IS NOT NULL LIMIT 20000`, p);
    }
    return { columns: [], rows: [], map: { lines: [...lineMap.values()], points, taxon }, taxa, taxon, chart: null,
        facts: [`${lineMap.size} lines`, taxon ? `${points.length} ${taxon} records` : 'pick a taxon to show its records'] };
}

async function alongLine(p) {
    const lineList = await q(`WITH ${linesSql(p)} SELECT l.id, l.cruise || ' · dive ' || l.dive || ' · line ' || l.line AS label FROM lines l ORDER BY l.start_utc`, p);
    const lineId = p.line && lineList.some((l) => l.id === p.line) ? p.line : lineList[0]?.id;
    if (!lineId) return { columns: [], rows: [], lines: lineList, chart: null };
    const secs = await q(`SELECT round(dist::numeric, 1)::float AS dist, depth, altitude, hab, usable, fish100, inv30,
                                 to_char(t AT TIME ZONE 'UTC', 'HH24') || chr(58) || to_char(t AT TIME ZONE 'UTC', 'MI') || chr(58) || to_char(t AT TIME ZONE 'UTC', 'SS') AS time
                            FROM report_seconds WHERE line_id = :lineId ORDER BY t`, { lineId });
    const P = { ...p, type: 'Fish' };
    const obs = await q(`WITH ${linesSql(P)}, ${obsSql(P, ['Fish', 'Invert'])}
        SELECT o.oid, o.rtype AS type, o.taxon, o.n, o.size, round(o.dist::numeric, 1)::float AS dist, round(o.depth::numeric, 1)::float AS depth,
               CASE o.hab WHEN 1 THEN 'Hard' WHEN 2 THEN 'Mixed' WHEN 3 THEN 'Soft' WHEN 4 THEN 'Off line' ELSE '' END AS habitat,
               o.unit IS NOT NULL AS in_unit, o.ml_model_id IS NOT NULL AS model
          FROM obs o WHERE o.id = :lineId ORDER BY o.dist`, { ...P, lineId });
    return {
        columns: [col('type', 'Records'), col('taxon', 'Taxon'), ncol('n', 'Count'), ncol('size', 'Size (cm)'), ncol('dist', 'Metres along'),
            ncol('depth', 'Depth (m)'), col('habitat', 'Habitat'), col('oid', 'Video', { link: 'video' })],
        rows: obs, lines: lineList, line: lineId,
        chart: { type: 'profile', secs },
    };
}

// ============================================================================ other

async function debris(p) {
    const rows = await q(`SELECT p.name AS g0, o.comname AS category, sum(coalesce(o.count, 1))::int AS counted, count(*)::int AS records,
                                 count(DISTINCT s.dive)::int AS dives
                            FROM observations o JOIN sessions s ON s.session_id = o.session_id JOIN projects p ON p.project_id = o.project_id
                           WHERE o.project_id IN (:projects) AND s.type = 'MarineDebris' ${p.source === 'people' ? 'AND o.ml_model_id IS NULL' : ''}
                           GROUP BY 1, 2 ORDER BY 1, 3 DESC`, p);
    return { columns: [col('g0', 'Cruise'), col('category', 'Category'), ncol('counted', 'Counted'), ncol('records', 'Records'), ncol('dives', 'Dives')],
        rows, chart: { type: 'hbar', label: 'category', top: 25, series: [{ key: 'counted', label: 'Counted' }] },
        notes: rows.length ? [] : ['No debris recorded on these cruises.'] };
}

async function review(p) {
    const rows = await q(`WITH ${linesSql({ ...p, status: 'all' })},
        s AS (SELECT se.transect_id, se.type FROM sessions se WHERE se.transect_id IN (SELECT id FROM lines)),
        o AS (SELECT se.transect_id, o.ml_model_id, rc.decision FROM observations o JOIN sessions se ON se.session_id = o.session_id
               LEFT JOIN observation_review_current rc ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
              WHERE se.transect_id IN (SELECT id FROM lines))
        SELECT ${gsel(p.groupBy).concat(['count(DISTINCT l.id)::int AS lines',
        `count(DISTINCT l.id) FILTER (WHERE EXISTS (SELECT 1 FROM s WHERE s.transect_id = l.id AND s.type = 'Fish'))::int AS fish_lines`,
        `count(DISTINCT l.id) FILTER (WHERE EXISTS (SELECT 1 FROM s WHERE s.transect_id = l.id AND s.type = 'Invert'))::int AS invert_lines`,
        `count(DISTINCT l.id) FILTER (WHERE EXISTS (SELECT 1 FROM s WHERE s.transect_id = l.id AND s.type = 'Habitat'))::int AS habitat_lines`,
        '(SELECT count(*) FROM o JOIN lines l2 ON l2.id = o.transect_id WHERE o.ml_model_id IS NULL' + (p.groupBy.length ? ` AND ${p.groupBy.map((_, i) => `l2.g${i} = l.g${i}`).join(' AND ')}` : '') + ')::int AS people',
        '(SELECT count(*) FROM o JOIN lines l2 ON l2.id = o.transect_id WHERE o.ml_model_id IS NOT NULL' + (p.groupBy.length ? ` AND ${p.groupBy.map((_, i) => `l2.g${i} = l.g${i}`).join(' AND ')}` : '') + ')::int AS model',
        ...['reviewed', 'corrected', 'flagged'].map((d) => `(SELECT count(*) FROM o JOIN lines l2 ON l2.id = o.transect_id WHERE o.ml_model_id IS NOT NULL AND o.decision = '${d}'` + (p.groupBy.length ? ` AND ${p.groupBy.map((_, i) => `l2.g${i} = l.g${i}`).join(' AND ')}` : '') + `)::int AS ${d}`)]).join(', ')}
          FROM lines l ${gby(p.groupBy)} ${oby(p.groupBy)}`, p);
    for (const r of rows) {
        r.fish_pct = r1((100 * r.fish_lines) / r.lines); r.invert_pct = r1((100 * r.invert_lines) / r.lines); r.habitat_pct = r1((100 * r.habitat_lines) / r.lines);
        const checked = r.reviewed + r.corrected + r.flagged;
        r.checked_pct = r.model ? r1((100 * checked) / r.model) : null;
        r.right_pct = checked ? r1((100 * r.reviewed) / checked) : null;
    }
    return {
        columns: [...groupColumns(p.groupBy), ncol('lines', 'Lines'), ncol('fish_pct', '% with fish annotated'), ncol('invert_pct', '% with inverts'),
            ncol('habitat_pct', '% with habitat'), ncol('people', 'People\'s records'), ncol('model', 'Model records'),
            ncol('checked_pct', '% of model records checked'), ncol('reviewed', 'Reviewed right'), ncol('corrected', 'Corrected'), ncol('flagged', 'Flagged wrong'),
            ncol('right_pct', '% right as found', { tip: 'Of the model records checked, the share a reviewer kept unchanged (precision)' })],
        rows, chart: { type: 'bar', series: [{ key: 'people', label: 'People\'s records' }, { key: 'model', label: 'Model records' }] },
    };
}

async function segments(p) {
    const { area } = unitSql(p);
    const units = await q(`WITH ${linesSql(p)}, ${unitsSql(p)},
        meta AS (SELECT l.id, l.cruise, l.dive, l.line, l.site, l.side, l.mpa_name, l.year FROM lines l)
        SELECT m.*, u.unit, round(u.area::numeric, 1)::float AS area, round(u.depth::numeric, 1)::float AS depth,
               round((100 * u.hardshare)::numeric, 1)::float AS hard_mixed,
               (SELECT round(avg(ps.latitude)::numeric, 6)::float FROM report_seconds rs JOIN lines l2 ON l2.id = rs.line_id
                  JOIN position_samples ps ON ps.dive_id = l2.dive_id AND ps.recorded_at = rs.t
                 WHERE rs.line_id = u.line_id AND ${unitSql(p).unit} = u.unit) AS lat,
               (SELECT round(avg(ps.longitude)::numeric, 6)::float FROM report_seconds rs JOIN lines l2 ON l2.id = rs.line_id
                  JOIN position_samples ps ON ps.dive_id = l2.dive_id AND ps.recorded_at = rs.t
                 WHERE rs.line_id = u.line_id AND ${unitSql(p).unit} = u.unit) AS lon
          FROM units u JOIN meta m ON m.id = u.line_id ORDER BY m.cruise, m.dive, m.line, u.unit`, p);
    void area;
    const counts = await q(`WITH ${linesSql(p)}, ${obsSql(p)} SELECT o.id AS line_id, o.unit, o.taxon, sum(o.n)::int AS n FROM obs o WHERE o.unit IS NOT NULL GROUP BY 1, 2, 3`, p);
    const taxa = topTaxa(counts.map((c) => ({ taxon: c.taxon, counted: c.n })));
    const byUnit = new Map(units.map((u) => [`${u.id}:${u.unit}`, u]));
    for (const c of counts) { const u = byUnit.get(`${c.line_id}:${c.unit}`); if (u) u[`t:${c.taxon}`] = c.n; }
    for (const u of units) for (const t of taxa) if (u[`t:${t}`] === undefined) u[`t:${t}`] = 0;
    return {
        columns: [col('cruise', 'Cruise'), col('dive', 'Dive'), col('line', 'Line'), col('site', 'Site'), col('side', 'MPA or reference'),
            col('mpa_name', 'MPA (track)'), ncol('year', 'Year'), ncol('unit', 'Unit'), ncol('area', 'Area (m²)'), ncol('depth', 'Depth (m)'),
            ncol('hard_mixed', '% hard or mixed'), ncol('lat', 'Lat'), ncol('lon', 'Lon'), ...taxa.map((t) => ncol(`t:${t}`, t))],
        rows: units, facts: [`${units.length} ${unitLabel(p)}`, `${taxa.length} taxa`], chart: null,
    };
}

const RUN = { headline, effort, history, lines, depthEffort, habitat, comparability, cover, rugosity, species, counts, density, mpaRef, trend,
    depthDist, habitatUse, profile, sizeFreq, meanLength, biomass, diversity, cluster, map, alongLine, debris, review, segments };

// ============================================================================ the API

/** The reports, their presets and the choices a query can make. */
async function catalogue() {
    const projects = await q(`SELECT p.project_id AS id, p.name, min(t.start_utc)::date AS first, count(*)::int AS lines,
                                     count(r.line_id)::int AS cached
                                FROM projects p JOIN dives d ON d.project_id = p.project_id
                                JOIN transects t ON t.dive_id = d.id AND t.kind = 'survey'
                                LEFT JOIN report_lines r ON r.line_id = t.id
                               GROUP BY 1, 2 ORDER BY min(t.start_utc)`);
    return {
        reports: Object.entries(REPORTS).map(([key, r]) => ({ key, ...r })),
        groups: Object.entries(GROUPS).map(([key, g]) => ({ key, label: g.label })),
        notPossible: NOT_POSSIBLE,
        projects,
    };
}

/**
 * Runs one report, building the per-second cache for any cruise that has none yet.
 *
 * @param {string} key - One of REPORTS.
 * @param {object} body - projects, groupBy and the report's params.
 * @returns {Promise<object>} columns, rows, chart and anything the report adds.
 */
async function run(key, body) {
    const p = checked(key, body);
    const started = Date.now();
    const built = await cache.ensure(p.projects);
    const out = await RUN[key](p);
    return { ...out, query: p, built, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

async function rebuild(body) {
    const projects = [...new Set((body?.projects ?? []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!projects.length) bad('Pick at least one cruise.');
    const started = Date.now();
    await cache.rebuild(projects);
    return { rebuilt: projects, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

const traits = () => q('SELECT comname, l50_cm, lw_a, lw_b, fished, source, updated_at FROM species_traits ORDER BY comname');

async function saveTrait(body) {
    const comname = String(body?.comname ?? '').trim();
    if (!comname) bad('Name the taxon as MARP records it.');
    const n = (v, name) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : bad(`${name} must be a positive number.`));
    const row = { comname, l50: n(body.l50_cm, 'L50'), a: n(body.lw_a, 'a'), b: n(body.lw_b, 'b'),
        fished: body.fished === null || body.fished === undefined || body.fished === '' ? null : Boolean(body.fished), source: body.source ? String(body.source) : null };
    await db.sequelize.query(`INSERT INTO species_traits (comname, l50_cm, lw_a, lw_b, fished, source, updated_at)
        VALUES (:comname, :l50, :a, :b, :fished, :source, now())
        ON CONFLICT (comname) DO UPDATE SET l50_cm = EXCLUDED.l50_cm, lw_a = EXCLUDED.lw_a, lw_b = EXCLUDED.lw_b,
            fished = EXCLUDED.fished, source = EXCLUDED.source, updated_at = now()`, { replacements: row });
    return traits();
}

module.exports = { catalogue, run, rebuild, traits, saveTrait, checked, rarefy, ReportError, REPORTS, GROUPS };
