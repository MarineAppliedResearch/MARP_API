'use strict';

/**
 * Test reports (#408): every table and figure the MARE/CDFW MPA reports print, and the products
 * the #408 research asked for, regenerated from MARP's records.
 *
 * Each report is one query over the selected cruises' survey lines (transects of kind 'survey'),
 * grouped as the caller asks, and works out what it needs as it runs -- nothing is stored. The
 * per-second values follow the reports' method (statewide 2014-16 report, Methods):
 *
 * - Distance: planar, between consecutive position seconds.
 * - Swath width: forward range x Beagle's screen-width constant for the date (mid-screen for fish,
 *   bottom of the screen for invertebrates). Every dive is taken to be Beagle's; North Coast
 *   2014-15 reproduces the published 19 ha that way.
 * - Habitat: hard is rock and/or boulder (or old asphalt), soft is cobble, gravel, sand and/or
 *   mud, mixed is both at once, from the overlapping Habitat-session stretches.
 * - Usable: not in a pull, stop or off segment, and not marked off the line in the habitat.
 * - Fish transects: the usable seconds joined up and cut into 25 m² subunits; subunits under 50%
 *   hard or mixed are dropped; four in a row make a 100 m² transect, then one is a spacer. That
 *   reproduces the statewide report's transect counts (Table 3) to within a few percent for four
 *   of its five cruises.
 * - Invertebrate transects: the usable seconds cut into 30 m² of bottom-screen area.
 *
 * Records counted: people's, plus model-made ones whose current review is "reviewed". A species
 * correction renames the record itself and clears its review until someone approves the new
 * name, so a corrected record counts, under its new name, once it is reviewed again.
 * `source` can narrow that to people's only, or widen it to every record.
 *
 * @module service/reports.service
 */

const db = require('../model');
const { mpaAt } = require('./report-mpa');

class ReportError extends Error {
    constructor(message) { super(message); this.status = 400; }
}

/**
 * A query. A report's query (it starts WITH report_lines) runs with nested-loop joins off: the
 * planner cannot size its worked-out steps and otherwise compares every row with every other
 * (137 million comparisons for rugosity). The index lookups it does need -- positions per line,
 * observations per session -- are written as LATERAL, which still runs as a loop.
 */
const q = (sql, replacements) => {
    const run = (transaction) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT, transaction });
    if (!sql.trimStart().startsWith('WITH report_lines')) return run();
    return db.sequelize.transaction(async (t) => {
        await db.sequelize.query('SET LOCAL enable_nestloop = off; SET LOCAL enable_mergejoin = off', { transaction: t });
        return run(t);
    });
};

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
    // The name the reports give the site (Harris Point SMR, Ten Mile Reference); its code when it has none.
    sitename: { label: 'Site name', sql: 'coalesce(l.site_name, l.site)' },
    // That name without SMR, SMCA or Reference: the reports' study areas, by name.
    area: { label: 'Study area (name)', sql: "coalesce(nullif(regexp_replace(l.site_name, ' (SMR|SMCA|SMR/SMCA|SMCA/SMR|Reference)$', ''), ''), l.sitegroup)" },
    protection: { label: 'Protection (site table)', sql: 'l.protection' },
    dive: { label: 'Dive', sql: "l.cruise || ' · dive ' || l.dive" },
    line: { label: 'Line', sql: "l.cruise || ' · dive ' || l.dive || ' · line ' || l.line" },
    // The line's kind (index site, rocky reef...): the one stored on it, else what the query's `kinds` make of its label.
    linekind: { label: 'Line kind', sql: "coalesce(l.linekind, '(no kind)')" },
};

/** The kinds a line can have stored on it (`transects.line_kind`), by the names reports show. */
const STORED_KINDS = { index_site: 'Index site', rocky_reef: 'Rocky reef', soft_bottom: 'Soft bottom', canyon: 'Canyon' };
const STORED_KIND_SQL = `CASE t.line_kind ${Object.entries(STORED_KINDS).map(([k, name]) => `WHEN '${k}' THEN '${name}'`).join(' ')} END`;

const HAB = { 1: 'Hard', 2: 'Mixed', 3: 'Soft' };
const SUBSTRATES = { rock: 1, boulder: 2, cobble: 4, gravel: 8, sand: 16, mud: 32 };
const COVER_CLASS = { 1: '<25%', 2: '25–50%', 3: '50–75%', 4: '>75%' };

/**
 * Length at 50% maturity for females, as the North Coast 2017 MPA baseline report prints it with
 * its size-frequency figures (and the source it cites). A query can give another with `l50`.
 */
const L50 = {
    'Black Rockfish': [41, 'Love et al. 2002'], 'Blue Rockfish': [29, 'CDFW 2016'], 'Blue/Deacon Rockfish': [29, 'CDFW 2016 (Blue)'],
    'Canary Rockfish': [44.5, 'Thorson and Wetzel 2016'], 'Copper Rockfish': [31.4, 'Love et al. 2002'], 'Quillback Rockfish': [28, 'Love et al. 2002'],
    'Vermilion Rockfish': [38.2, 'MacCall 2005'], 'Yelloweye Rockfish': [39.6, 'Stewart et al. 2009'], Lingcod: [57.1, 'Hamel et al. 2009'],
    'Kelp Greenling': [29.5, 'CDFW 2016'],
};
const L50_JSON = JSON.stringify(Object.entries(L50).map(([comname, [l50]]) => ({ comname, l50_cm: l50 })));

const STATEWIDE = ['CIAP 2014A', 'CIAP 2014B', 'CIAP 2014C', 'CIAP 2015D', 'CIAP 2016E'];
const NORTH_COAST = ['NCMPA 2014', 'NCMPA 2015'];
const CHANNEL_ISLANDS = ['CIMPA 2005', 'CIMPA 2006', 'CIMPA 2007', 'CIMPA 2008'];
const NCC = ['NCCMPA 2011'];
const CENTRAL = ['CCMPA 2007', 'CCMPA 2008', 'CCMPA 2009'];
// The same Channel Islands and North Coast sites surveyed again after the reports were written.
const CHANNEL_ISLANDS_LATER = [...CHANNEL_ISLANDS, 'CIMPA 2009', 'CIMPA 2014', 'CIMPA 2015'];
const NORTH_COAST_LATER = [...NORTH_COAST, 'CAMPA 2025'];
const NORTH_COAST_SITES = 'PSG1, PSG2, RR1, RR2, MC1, MC2, SL2, TM1, TM2';
const CI_SIX = 'Blacksmith, Lingcod, Senorita, Kelp Bass, Pile Perch, California Sheephead';

// How a preset first shows its rows on the page's table-or-figure builder; any can be changed there.
const HABITAT_BARS = { type: 'bar', x: 'g0', values: ['hard', 'mixed', 'soft'], labels: true, yTitle: '% of line',
    names: { '% hard': 'Hard', '% mixed': 'Mixed', '% soft': 'Soft' } };
/** A table that lists these columns in this order, with these headings; every other column is hidden. */
const cols = (list) => list.map(([key, label, extra = {}]) => ({ key, label, show: true, total: '', dp: '', pm: '', as: '', only: true, ...extra }));
const SW_TABLE1 = { type: 'table', grand: true, grandLabel: 'Totals:', dp: 0, cols: cols([['g0', 'Cruise'], ['first', 'From'], ['last', 'To'],
    ['sites', 'Total number of survey sites', { total: 'sum' }], ['lines', 'Total no. of survey lines completed', { total: 'sum' }],
    ['km', 'Total km surveyed', { total: 'sum' }], ['depth_min', 'Min depth (m)', { total: 'min' }], ['depth_mean', 'Avg. depth (m)', { total: 'mean' }],
    ['depth_max', 'Max depth (m)', { total: 'max' }]]) };
const SW_TABLE2 = { type: 'table', grand: true, grandLabel: 'Averages:', dp: 0, cols: cols([['g0', 'Cruise'],
    ...['rock', 'boulder', 'cobble', 'sand', 'mud'].map((k) => [`s_${k}`, k[0].toUpperCase() + k.slice(1), { total: 'mean' }])]) };
const SW_COUNTS = (what) => ({ type: 'table', grand: true, grandLabel: 'Totals:', cols: cols([['g0', 'Cruise'], ['lines', 'Total no. of survey lines completed', { total: 'sum' }],
    [what === 'fish' ? 'fish' : 'inverts', what === 'fish' ? 'Fish counted' : 'Invertebrates counted', { total: 'sum' }],
    [what === 'fish' ? 'fish_taxa' : 'invert_taxa', `No. of ${what === 'fish' ? 'fish' : 'invertebrate'} taxa`],
    [what === 'fish' ? 'fish_km' : 'inverts_km', `${what === 'fish' ? 'Fish' : 'Invertebrates'} per km`],
    [what === 'fish' ? 'fish_pct' : 'inverts_pct', `% of total ${what === 'fish' ? 'fish' : 'invertebrates'}`, { dp: 0 }]]) });
const NC_TABLE1 = { type: 'table', sub: 'g0', grand: true, totalLabel: 'Total:', grandLabel: 'Grand Totals:', cols: cols([['g0', 'Study Area'], ['g1', ''],
    ['dives', 'No. of Dives', { total: 'sum' }], ['lines', 'No. of Transects', { total: 'sum' }], ['km', 'Total km', { total: 'sum' }],
    ['ha', 'Total Area (ha)', { total: 'sum', dp: 1 }], ['fish', 'Count of Fish', { total: 'sum' }], ['inverts', 'Count of Inverts', { total: 'sum' }],
    ['depth_max', 'Depth max', { dp: 0 }], ['depth_min', 'Depth min', { dp: 0 }], ['depth_mean', 'Depth avg', { dp: 0 }]]) };
const NC_TABLE2 = { type: 'table', dp: 0, cols: cols([['taxon', 'Common Name'], ['scientific', 'Scientific Name'], ['counted', 'Total Count'], ['size_mean', 'Size avg (cm)'], ['size_max', 'Size max'],
    ['size_min', 'Size min'], ['depth_mean', 'Depth avg (m)'], ['depth_max', 'Depth max'], ['depth_min', 'Depth min']]) };
const NC_TEN = 'Black Rockfish, Blue/Deacon Rockfish, Canary Rockfish, Copper Rockfish, Kelp Greenling, Lingcod, Olive/Yellowtail Rockfish complex, Quillback Rockfish, Vermilion Rockfish, Yelloweye Rockfish';
const NC_TABLE4 = { type: 'table', onlyCol: 'taxon', only: NC_TEN, sortCol: 'taxon', cols: cols([['taxon', 'Species'], ['counted', 'Total Observations'],
    ['mean', 'Overall Mean Density (no. 100 m-2) ±SE', { pm: 'se', dp: 2 }], ['fo', 'FO (% of transects observed)', { dp: 0 }]]) };
const NC_TABLE6 = { type: 'pivot', rows: 'taxon', across: 'g0', values: ['m_mean', 'r_mean'], agg: 'mean', rowTotal: true, dp: 1, onlyCol: 'taxon', only: NC_TEN,
    names: { 'MPA mean (cm)': 'MPA', 'Reference mean (cm)': 'Reference', Total: 'Average' } };
const NC_FIG5 = { type: 'bar', x: '__cols', values: ['s_rock', 's_boulder', 's_cobble', 's_sand', 's_mud'], panels: 'g0', perRow: 1, h: 200, w: 560,
    yTitle: '% of line', xTitle: 'Substrate type', names: { '% rock': 'Rock', '% boulder': 'Boulder', '% cobble': 'Cobble', '% sand': 'Sand', '% mud': 'Mud' } };
// The report left out depth bins with under 200 m² surveyed: a few fish there make a huge density.
const NC_FIG27 = { type: 'bubble', x: 'depth', y: 'taxon', size: 'density', panels: 'g0', xTitle: 'Depth (m)', minCol: 'area', min: 200, onlyCol: 'taxon',
    only: 'Black Rockfish, Blue/Deacon Rockfish, Canary Rockfish, Copper Rockfish, Olive/Yellowtail Rockfish complex, Quillback Rockfish, UI Sebastomus rockfish, Vermilion Rockfish, Yelloweye Rockfish, Lingcod, Kelp Greenling' };
const SIZE_FIG = { type: 'bar', x: 'size', values: ['pct'], panels: 'g0', perRow: 1, h: 170, w: 520, yTitle: '% Frequency', xTitle: 'Size (cm)' };
const CI_TABLE2 = { type: 'table', sortCol: 'taxon', cols: cols([['taxon', 'Common Name'], ['m_mean', 'SMR (no. per 100 m²)', { dp: 3 }], ['r_mean', 'Fished (no. per 100 m²)', { dp: 3 }]]),
    onlyCol: 'taxon', only: 'Blacksmith, Lingcod, Senorita, Kelp Bass, Pile Perch, Gopher Rockfish, Copper Rockfish, Vermilion Rockfish, Blue/Deacon Rockfish, Olive/Yellowtail Rockfish complex, Treefish, UI Sebastomus rockfish, California Sheephead' };
const CI_TABLE6 = { type: 'table', grand: true, grandLabel: 'Average', dp: 0, cols: cols([['g0', 'Site'],
    ...['rock', 'boulder', 'cobble', 'sand'].map((k) => [`s_${k}`, k[0].toUpperCase() + k.slice(1), { total: 'mean' }]),
    ...['hard', 'mixed', 'soft'].map((k) => [k, k[0].toUpperCase() + k.slice(1), { total: 'mean' }])]) };
const KARPOV_12 = 'Blacksmith, Vermilion Rockfish, Copper Rockfish, Gopher Rockfish, California Sheephead, Treefish, Pile Perch, Lingcod, Senorita, Blue/Deacon Rockfish, Olive/Yellowtail Rockfish complex, UI Sebastomus rockfish';
const KARPOV_FIG5 = { type: 'interval', y: 'taxon', value: 'rr', lo: 'rr_lo', hi: 'rr_hi', onlyCol: 'taxon', only: KARPOV_12, sortCol: 'rr', sortDir: 'desc',
    xTitle: 'Density response ratio ln(MPA ÷ fished)' };
const KARPOV_FIG4 = { type: 'line', x: 'depth', values: ['density'], panels: 'taxon', perRow: 4, h: 170, yTitle: 'Density (100 m-2)', onlyCol: 'taxon', only: KARPOV_12 };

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
    effort: { section: 'Survey', title: 'Survey effort', icon: 'bi-signpost-split', params: ['sideBy', 'source'],
        about: 'Sites, lines, km, area, hours, transects and depth of the survey lines, and the fish and invertebrates counted.',
        presets: [
            { name: 'Statewide 2014–16 · Table 1', projects: STATEWIDE, groupBy: ['cruise'], view: SW_TABLE1 },
            { name: 'North Coast 2017 · Table 1', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], sideBy: 'track', source: 'people', view: NC_TABLE1 },
            { name: 'North Coast Table 1 with 2025', projects: ['CAMPA 2025'], groupBy: ['sitegroup', 'side'], sites: NORTH_COAST_SITES, sideBy: 'track', source: 'reviewed', view: NC_TABLE1 },
            { name: 'North Coast: 2014–15 against 2025', projects: NORTH_COAST_LATER, groupBy: ['year', 'sitegroup', 'side'], sites: NORTH_COAST_SITES, sideBy: 'track' },
            { name: 'Channel Islands 2008 · Table 4', projects: ['CIMPA 2008'], groupBy: ['site'] },
            { name: 'North Central Coast 2011 · effort', projects: NCC, groupBy: ['site'] },
        ] },
    history: { section: 'Survey', title: 'Survey history', icon: 'bi-grid-3x3', params: ['value', 'sideBy'],
        about: 'Sites (or MPAs) down the side, years across, with lines, km or transects.',
        presets: [
            { name: 'Channel Islands 2008 · Table 1', projects: CHANNEL_ISLANDS, groupBy: ['site'], value: 'km',
                view: { type: 'table', grand: true, grandLabel: 'Totals', totals: 'sum', dp: 0, cols: [{ key: 'years', show: false }] } },
            { name: 'Channel Islands Table 1 with every year since', projects: [...CHANNEL_ISLANDS_LATER, 'CAMPA 2026-A'], groupBy: ['site'], value: 'km',
                sites: 'AI1, AI3, SCI-2, SMI-1, SMI-2, SRI-2, SRI-3, SRI-6, SRI-7, SRI-8',
                view: { type: 'table', grand: true, grandLabel: 'Totals', totals: 'sum', dp: 0, cols: [{ key: 'years', show: false }] } },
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
            { name: 'Statewide 2014–16 · Figure 1', projects: STATEWIDE, groupBy: ['cruise'], view: HABITAT_BARS },
            { name: 'Statewide 2014–16 · Table 2', projects: STATEWIDE, groupBy: ['cruise'], view: SW_TABLE2 },
            { name: 'North Coast 2017 · Figure 5', projects: NORTH_COAST, groupBy: ['side'], sites: 'PSG1, PSG2', sideBy: 'track', view: NC_FIG5 },
            { name: 'Channel Islands 2008 · Table 6', projects: ['CIMPA 2008'], groupBy: ['site'], view: CI_TABLE6 },
            { name: 'Channel Islands Table 6 with CIMPA 2015', projects: ['CIMPA 2015'], groupBy: ['site'], sites: 'AI1, AI3, SCI-2, SMI-1, SMI-2, SRI-2, SRI-3, SRI-6, SRI-7, SRI-8', view: CI_TABLE6 },
            { name: 'North Coast 2017 · Figures 5–6', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], sideBy: 'track' },
            { name: 'Channel Islands 2008 · Tables 6–7', projects: ['CIMPA 2008'], groupBy: ['site'] },
            { name: 'Channel Islands habitat by year, 2005–2026', projects: [...CHANNEL_ISLANDS_LATER, 'CAMPA 2026-A'], groupBy: ['year'], sites: 'AI1, AI3, SCI-2, SMI-1, SMI-2, SRI-2, SRI-3, SRI-6, SRI-7, SRI-8' },
            { name: 'Channel Islands 2008 · Appendix 7', projects: ['CIMPA 2008'], groupBy: ['line'] },
        ] },
    comparability: { section: 'Habitat', title: 'Site comparability', icon: 'bi-arrow-left-right', params: ['sideBy', 'bin'],
        about: 'Are MPA and reference sites alike? Depth and hard-bottom share of their fish transects.',
        presets: [
            { name: 'Karpov et al. 2012 · Table 1 / Figure 3', projects: CHANNEL_ISLANDS, groupBy: ['site'], sideBy: 'track', bin: 10,
                view: { type: 'bar', data: 1, x: 'bin', values: ['MPA', 'Reference'], yTitle: 'Fish transects' } },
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
            { name: 'North Coast 2017 · Table 2 (fish)', projects: NORTH_COAST, groupBy: [], type: 'Fish', source: 'people', view: NC_TABLE2 },
            { name: 'North Coast fish: 2014–15 against 2025', projects: NORTH_COAST_LATER, groupBy: ['year'], type: 'Fish', sites: NORTH_COAST_SITES, source: 'people' },
            { name: 'North Coast 2017 · Table 3 (invertebrates)', projects: NORTH_COAST, groupBy: [], type: 'Invert', source: 'people' },
            { name: 'Statewide 2014–16 · appendix species tables', projects: STATEWIDE, groupBy: ['cruise'], type: 'Fish', source: 'people' },
            { name: 'Channel Islands 2008 · Appendix 3', projects: ['CIMPA 2008'], groupBy: ['site'], type: 'Fish', source: 'people' },
        ] },
    counts: { section: 'Species', title: 'Counts', icon: 'bi-123', params: ['source'],
        about: 'Fish and invertebrates counted, the taxa, and the count per kilometre of line.',
        presets: [
            { name: 'Statewide 2014–16 · Table 3 (fish)', projects: STATEWIDE, groupBy: ['cruise'], source: 'people', view: SW_COUNTS('fish') },
            { name: 'Statewide 2014–16 · Table 4 (invertebrates)', projects: STATEWIDE, groupBy: ['cruise'], source: 'people', view: SW_COUNTS('inverts') },
        ] },
    density: { section: 'Species', title: 'Density', icon: 'bi-grid-1x2', params: ['type', 'level', 'unit', 'minDensity', 'source', 'sideBy'],
        about: 'Mean density per 100 m², with SD, SE and the share of transects it was on.',
        presets: [
            { name: 'North Coast 2017 · Table 4', projects: NORTH_COAST, groupBy: [], type: 'Fish', sideBy: 'track', source: 'people', view: NC_TABLE4 },
            { name: 'North Coast Table 4 with 2025', projects: ['CAMPA 2025'], groupBy: [], type: 'Fish', sites: NORTH_COAST_SITES, sideBy: 'track', source: 'reviewed', view: NC_TABLE4 },
            { name: 'Channel Islands 2008 · Table 8', projects: ['CIMPA 2008'], groupBy: ['site'], type: 'Fish', minDensity: 0.05, source: 'people' },
            { name: 'North Coast 2017 · Appendix 3 (per site)', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figures 7 (groups)', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], type: 'Fish', level: 'group', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · invertebrates', projects: STATEWIDE, groupBy: ['cruise'], type: 'Invert', source: 'people' },
        ] },
    mpaRef: { section: 'MPA effects', title: 'MPA vs reference', icon: 'bi-shield-check', params: ['type', 'level', 'unit', 'minDensity', 'source', 'sideBy', 'c'],
        about: 'Density inside and outside, the ratio, ln(MPA/reference) with its 95% interval, and higher / similar / lower.',
        presets: [
            { name: 'Channel Islands 2008 · Table 2', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', sites: '-AI1, -AI3', sideBy: 'track', source: 'people', view: CI_TABLE2 },
            { name: 'Channel Islands · symposium verdicts', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', minDensity: 0.05, sideBy: 'track', source: 'people', view: { type: 'table' } },
            { name: 'Karpov et al. 2012 · Figure 5 (response ratios)', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', sites: '-AI1, -AI3', minDensity: 0.05, sideBy: 'track', source: 'people', view: KARPOV_FIG5 },
            { name: 'Karpov Figure 5 with 2009–2015 added', projects: CHANNEL_ISLANDS_LATER, groupBy: [], type: 'Fish', sites: '-AI1, -AI3', minDensity: 0.05, sideBy: 'track', source: 'people', view: KARPOV_FIG5 },
            { name: 'North Coast 2017 · MPA vs reference', projects: NORTH_COAST, groupBy: [], type: 'Fish', sideBy: 'track', source: 'people', view: { type: 'table' } },
            { name: 'North Coast 2017 · per MPA pair', projects: NORTH_COAST, groupBy: ['sitegroup'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'North Coast: 2014–15 against 2025', projects: NORTH_COAST_LATER, groupBy: ['year'], type: 'Fish', sites: NORTH_COAST_SITES, minDensity: 0.05, sideBy: 'track', source: 'people' },
        ] },
    trend: { section: 'MPA effects', title: 'Trends', icon: 'bi-graph-up', params: ['type', 'level', 'unit', 'source', 'sideBy', 'taxon'],
        about: 'Density by year, MPA and reference shown apart, for one taxon at a time.',
        presets: [
            { name: 'Channel Islands 2008 · Figure 25 (six finfish)', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', taxon: CI_SIX, sites: '-AI1, -AI3', sideBy: 'track', source: 'people' },
            { name: 'Figure 25 with 2009, 2014 and 2015 added', projects: CHANNEL_ISLANDS_LATER, groupBy: [], type: 'Fish', taxon: CI_SIX, sites: '-AI1, -AI3', sideBy: 'track', source: 'people' },
            { name: 'Channel Islands 2008 · Figures 12–13', projects: CHANNEL_ISLANDS, groupBy: ['site'], type: 'Fish', taxon: 'Blacksmith, Lingcod', sideBy: 'track', source: 'people',
                view: { type: 'line', x: 'year', values: ['mean'], series: 'g0', panels: 'taxon', perRow: 1, h: 260, w: 700, yTitle: 'No. per 100 m²', xTitle: 'Year' } },
            { name: 'Channel Islands · density by site and year (Figs 12–24)', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009'], groupBy: ['site'], type: 'Fish', sideBy: 'track', source: 'people' },
        ] },
    depthDist: { section: 'Species', title: 'Density by depth', icon: 'bi-water', params: ['type', 'level', 'bin', 'source', 'sideBy'],
        about: 'Density in each depth bin, per taxon (the reports draw it as bubbles).',
        presets: [
            { name: 'Karpov et al. 2012 · Figure 4', projects: CHANNEL_ISLANDS, groupBy: [], type: 'Fish', bin: 10, source: 'people',
                view: KARPOV_FIG4 },
            { name: 'North Coast 2017 · Figure 27', projects: NORTH_COAST, groupBy: ['side'], sites: 'PSG1, PSG2', type: 'Fish', bin: 10, sideBy: 'track', source: 'people', view: NC_FIG27 },
            { name: 'North Coast 2017 · Figures 27–32', projects: NORTH_COAST, groupBy: ['side'], type: 'Fish', bin: 10, sideBy: 'track', source: 'people' },
        ] },
    habitatUse: { section: 'Species', title: 'Species and habitat', icon: 'bi-diagram-3', params: ['type', 'level', 'source'],
        about: 'Density on hard, mixed and soft bottom and on each substrate; share of records on each.',
        presets: [
            { name: 'North Coast 2017 · App. 4 (habitat use)', projects: NORTH_COAST, groupBy: [], type: 'Fish', source: 'people' },
            { name: 'North Coast 2017 · Figures 7 (groups by habitat)', projects: NORTH_COAST, groupBy: [], type: 'Fish', level: 'group', source: 'people' },
        ] },
    profile: { section: 'Species', title: 'Species profile', icon: 'bi-person-vcard', params: ['type', 'level', 'unit', 'source', 'sideBy', 'taxon', 'l50'],
        about: 'One taxon across sites and years: count, lines seen on, density, depth and size.',
        presets: [
            { name: 'Copper Rockfish · statewide 2014–16 by cruise', projects: STATEWIDE, groupBy: ['cruise', 'side'], type: 'Fish', taxon: 'Copper Rockfish', source: 'people' },
            { name: 'Lingcod · North Coast by site', projects: NORTH_COAST, groupBy: ['sitegroup', 'side', 'year'], type: 'Fish', taxon: 'Lingcod', sideBy: 'track', source: 'people' },
        ] },
    sizeFreq: { section: 'Size', title: 'Size frequency', icon: 'bi-bar-chart', params: ['taxon', 'bin', 'l50', 'pool', 'source', 'sideBy'],
        about: 'Percent of fish in each size bin, MPA and reference, with the length at 50% maturity.',
        presets: [
            { name: 'North Coast 2017 · Figure 36 (Copper)', projects: NORTH_COAST, groupBy: ['sitegroup'], sites: '-SL2', taxon: 'Copper Rockfish', bin: 5, pool: true, sideBy: 'track', source: 'people', view: SIZE_FIG },
            { name: 'Figure 36 with 2025', projects: ['CAMPA 2025'], groupBy: ['sitegroup'], sites: 'PSG1, PSG2, RR1, RR2, MC1, MC2, TM1, TM2', taxon: 'Copper Rockfish', bin: 5, pool: true, sideBy: 'track', source: 'reviewed', view: SIZE_FIG },
            { name: 'Copper: 2014–15 against 2025', projects: NORTH_COAST_LATER, groupBy: ['year'], taxon: 'Copper Rockfish', bin: 5, sites: NORTH_COAST_SITES, sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figure 41 (Lingcod)', projects: NORTH_COAST, groupBy: ['sitegroup'], sites: '-SL2', taxon: 'Lingcod', bin: 5, pool: true, sideBy: 'track', source: 'people', view: SIZE_FIG },
            { name: 'Lingcod: 2014–15 against 2025', projects: NORTH_COAST_LATER, groupBy: ['year'], taxon: 'Lingcod', bin: 5, sites: NORTH_COAST_SITES, sideBy: 'track', source: 'people' },
            { name: 'North Coast 2017 · Figure 35 (Canary)', projects: NORTH_COAST, groupBy: [], taxon: 'Canary Rockfish', bin: 5, sideBy: 'track', source: 'people' },
        ] },
    meanLength: { section: 'Size', title: 'Mean length', icon: 'bi-rulers', params: ['source', 'sideBy'],
        about: 'Mean length per taxon, MPA and reference, and the share at or over the length at maturity.',
        presets: [
            { name: 'North Coast 2017 · Table 6', projects: NORTH_COAST, groupBy: ['sitegroup'], sites: '-SL2', sideBy: 'track', source: 'people', view: NC_TABLE6 },
            { name: 'North Coast Table 6 with 2025', projects: ['CAMPA 2025'], groupBy: ['sitegroup'], sites: 'PSG1, PSG2, RR1, RR2, MC1, MC2, TM1, TM2', sideBy: 'track', source: 'reviewed', view: NC_TABLE6 },
            { name: 'Channel Islands · mean length by year', projects: [...CHANNEL_ISLANDS, 'CIMPA 2009'], groupBy: ['year'], sideBy: 'track', source: 'people' },
        ] },
    biomass: { section: 'Size', title: 'Biomass', icon: 'bi-box', params: ['taxon', 'a', 'b', 'unit', 'source', 'sideBy'],
        about: 'Biomass per 100 m² for one taxon, from its lengths and the length-weight constants given (W = a·L^b).',
        presets: [{ name: 'North Coast 2017 · Lingcod, MPA vs reference', projects: NORTH_COAST, groupBy: [], taxon: 'Lingcod', sideBy: 'track', source: 'people' }] },
    diversity: { section: 'Community', title: 'Diversity', icon: 'bi-tree', params: ['type', 'unit', 'source', 'sideBy'],
        about: 'Richness, Shannon, Simpson and evenness, and richness at equal effort (rarefied).',
        presets: [
            { name: 'North Coast 2017 · diversity MPA vs reference', projects: NORTH_COAST, groupBy: ['side'], type: 'Fish', sideBy: 'track', source: 'people' },
            { name: 'Statewide 2014–16 · diversity by cruise', projects: STATEWIDE, groupBy: ['cruise'], type: 'Fish', source: 'people' },
        ] },
    cluster: { section: 'Community', title: 'Community similarity', icon: 'bi-diagram-2', params: ['type', 'unit', 'source', 'sideBy'],
        about: 'Bray–Curtis similarity of the groups\' mean densities: a dendrogram and an ordination (PCoA).',
        presets: [
            { name: 'North Coast 2017 · Figure 25', projects: NORTH_COAST, groupBy: ['sitegroup', 'side'], sites: '-SL2', type: 'Fish', sideBy: 'track', source: 'people',
                view: { type: 'tree', xTitle: 'Bray–Curtis dissimilarity' } },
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
    l50: (v) => (v === undefined || v === null || v === '' ? null : num(v, null, 0.1, 500, 'The length at maturity')),
    a: (v) => (v === undefined || v === null || v === '' ? null : num(v, null, 1e-9, 100, 'a')),
    b: (v) => (v === undefined || v === null || v === '' ? null : num(v, null, 0.5, 6, 'b')),
    line: (v) => (v === undefined || v === null || v === '' ? null : Number(v)),
    // Site codes to keep ("PSG1, PSG2") or, with a minus, to leave out ("-AI1, -AI3").
    sites: (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
    pool: (v) => v === true || v === 'true',
    // Where habitat comes from: people's logging, or also the habitat model on lines nobody logged (#408).
    habitat: (v) => (v === undefined ? 'people' : ['people', 'model'].includes(v) ? v : bad('Habitat is people or model.')),
    // Every line, or only lines a model has written this kind of record on: a cruise part-way through its runs (#408).
    lines: (v) => (v === undefined ? 'all' : ['all', 'modelled'].includes(v) ? v : bad('Lines are all or modelled.')),
    // Kinds of line by label, first match wins: [["Index site", "^[0-9]+$"], ["Soft bottom", "^S[0-9]+$"]].
    // For lines with no kind stored on them: each cruise names its lines its own way, so the rule
    // comes with the query, never built in.
    kinds: (v) => lineKinds(v),
    // Only lines of these kinds, by the names `kinds` gives.
    onlyKinds: (v) => (v === undefined || v === null || v === '' ? [] : (Array.isArray(v) ? v : [v]).map(String)),
};

/** The `kinds` param checked: up to ten [name, label pattern] pairs, each pattern a plain regex. */
function lineKinds(v) {
    if (v === undefined || v === null || v === '') return [];
    if (!Array.isArray(v) || v.length > 10) bad('Kinds are up to ten [name, label pattern] pairs.');
    return v.map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2) bad('Each kind is a [name, label pattern] pair.');
        const [name, pattern] = pair.map(String);
        if (!name || name.length > 60) bad('A kind needs a name of up to 60 characters.');
        // Letters, digits and ordinary regex marks only, so it means the same to PostgreSQL as here.
        if (!pattern || pattern.length > 100 || !/^[\w^$|()[\]\-+*?.{}, ]+$/.test(pattern)) bad(`The pattern for ${name} is not a plain regular expression.`);
        try { new RegExp(pattern); } catch { bad(`The pattern for ${name} is not a regular expression.`); }
        return [name, pattern];
    });
}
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
    const named = new Set([...Object.values(STORED_KINDS), ...p.kinds.map(([name]) => name)]);
    const strange = p.onlyKinds.filter((k) => !named.has(k));
    if (strange.length) bad(`No kind is called ${strange.join(', ')}.`);
    p.onlySites = p.sites.filter((s) => !s.startsWith('-'));
    p.skipSites = p.sites.filter((s) => s.startsWith('-')).map((s) => s.slice(1));
    return p;
}

// ============================================================================ SQL pieces

/**
 * The selected cruises' survey lines, with site, MPA, side and the grouping columns g0..gN, then
 * each line's seconds worked out (`report_seconds`). Unreferenced pieces are not computed.
 */
function linesSql(p) {
    const keys = p.groupBy.map((g, i) => `coalesce((${GROUPS[g].sql})::text, '(not set)') AS g${i}`);
    const side = p.sideBy === 'track'
        ? "CASE WHEN rl.mpa_name IS NOT NULL THEN 'MPA' WHEN rl.line_id IS NOT NULL THEN 'Reference' END"
        : 's.designation';
    return `report_lines AS (
        SELECT * FROM json_to_recordset(:mpaJson::json) AS x(line_id int, mpa_name text, mpa_type text, mpa_region text, mpa_year int,
               lat float, lon float, start_lat float, start_lon float, end_lat float, end_lon float)),
        traits AS (SELECT * FROM json_to_recordset(:l50Json::json) AS x(comname text, l50_cm float)),
        line_kinds AS (SELECT * FROM json_to_recordset(:kindsJson::json) AS x(ord int, name text, pattern text)),
        lines AS (
        SELECT l.*${keys.length ? `, ${keys.join(', ')}` : ''} FROM (
          SELECT t.id, t.dive_id, t.start_utc, t.end_utc, p.project_id, p.name AS cruise, d.dive_number AS dive, t.label AS line,
                 extract(year FROM t.start_utc)::int AS year, s.code AS site, nullif(s.name, s.code) AS site_name, s.designation AS designation,
                 nullif(regexp_replace(coalesce(s.code, ''), '[-_ ]?[0-9]+[A-Za-z_]*$', ''), '') AS sitegroup,
                 s.protection_type AS protection, ${side} AS side,
                 rl.mpa_name, rl.mpa_type, rl.mpa_region, rl.mpa_year, rl.lat, rl.lon, rl.start_lat, rl.start_lon, rl.end_lat, rl.end_lon,
                 coalesce(${STORED_KIND_SQL}, (SELECT k.name FROM line_kinds k WHERE t.label ~ k.pattern ORDER BY k.ord LIMIT 1)) AS linekind
            FROM transects t JOIN dives d ON d.id = t.dive_id JOIN projects p ON p.project_id = d.project_id
            LEFT JOIN sites s ON s.id = t.site_id
            LEFT JOIN report_lines rl ON rl.line_id = t.id
           WHERE d.project_id IN (:projects) AND t.kind = 'survey'${p.onlySites.length ? ' AND s.code IN (:onlySites)' : ''}${
             p.skipSites.length ? ' AND (s.code IS NULL OR s.code NOT IN (:skipSites))' : ''}${p.onlyLine ? ' AND t.id = :onlyLine' : ''}${p.lines === 'modelled' ? `
             AND EXISTS (SELECT 1 FROM sessions s3 JOIN observations o3 ON o3.session_id = s3.session_id
                          WHERE s3.transect_id = t.id AND s3.type = :type AND o3.ml_model_id IS NOT NULL)` : ''}) l
        WHERE ${p.status === 'all' ? 'true' : 'l.side = :status'}${p.onlyKinds.length ? ' AND l.linekind IN (:onlyKinds)' : ''}),
        ${SECONDS}`;
}

/** Each line's seconds: distance, area, habitat, usable, and the 25 m², 100 m² and 30 m² units. */
const SECONDS = `
    -- The lines somebody logged habitat on; with habitat 'model', the others take the habitat model's records (#408).
    people_habitat AS (SELECT DISTINCT l.id AS line_id FROM lines l JOIN sessions se ON se.transect_id = l.id AND se.type = 'Habitat'
            WHERE :habitat = 'model' AND EXISTS (SELECT 1 FROM observations o WHERE o.session_id = se.session_id AND o.ml_model_id IS NULL)),
    k AS (SELECT l.id AS line_id, v.width_midscreen AS kmid, v.width_bottomscreen AS kbot FROM lines l
            CROSS JOIN LATERAL (SELECT vv.* FROM vehicle_versions vv JOIN vehicles ve ON ve.id = vv.vehicle_id
                                 WHERE ve.name = 'Beagle' AND (vv.effective_from IS NULL OR vv.effective_from <= l.start_utc)
                                 ORDER BY vv.effective_from DESC NULLS LAST LIMIT 1) v),
    ps AS (SELECT l.id AS line_id, x.* FROM lines l CROSS JOIN LATERAL (
             SELECT p.recorded_at AS t, p.depth_m AS depth, p.altitude_m AS altitude, p.forward_range_m AS fr, p.latitude AS lat, p.longitude AS lon,
                    coalesce(sqrt((p.easting - lag(p.easting) OVER w) ^ 2 + (p.northing - lag(p.northing) OVER w) ^ 2), 0) AS dm
               FROM position_samples p WHERE p.dive_id = l.dive_id AND p.recorded_at BETWEEN l.start_utc AND l.end_utc
             WINDOW w AS (ORDER BY p.recorded_at)) x),
    -- A habitat stretch runs from its time code to its end time code (rolling over midnight); its whole seconds.
    hst AS (SELECT se.transect_id AS line_id, lower(o.comname) AS kind, o.observed_at AS s0,
                  o.observed_at + make_interval(secs => mod((extract(epoch FROM o.etc::interval - o.tc::interval) + 86400)::numeric, 86400)::float) AS s1
             FROM lines l JOIN sessions se ON se.transect_id = l.id AND se.type = 'Habitat'
            CROSS JOIN LATERAL (SELECT * FROM observations o WHERE o.session_id = se.session_id) o
            WHERE (o.ml_model_id IS NULL OR (:habitat = 'model' AND l.id NOT IN (SELECT line_id FROM people_habitat))) AND o.coarsesize IS NULL
              AND o.etc ~ '^\\d{1,2}:\\d{2}:\\d{2}$' AND o.tc ~ '^\\d{1,2}:\\d{2}:\\d{2}$'
           -- Pulls, stops and off segments, as stretches too: one pass marks every second (a lookup per second was most of the time).
           UNION ALL
           SELECT g.transect_id, 'cut', g.start_utc, g.end_utc + interval '1 second' FROM transect_segments g WHERE g.transect_id IN (SELECT id FROM lines)),
    hs AS (SELECT hst.line_id, g.t, bool_or(hst.kind = 'cut') AS cut,
                  bool_or(hst.kind IN ('rock', 'boulder', 'old asphalt')) AS hard, bool_or(hst.kind IN ('cobble', 'gravel', 'sand', 'mud')) AS soft,
                  bool_or(hst.kind IN ('off transect', 'off bottom', 'backside', 'stop', 'pull')) AS off,
                  bit_or(CASE hst.kind WHEN 'rock' THEN 1 WHEN 'boulder' THEN 2 WHEN 'cobble' THEN 4 WHEN 'gravel' THEN 8 WHEN 'sand' THEN 16 WHEN 'mud' THEN 32 ELSE 0 END) AS subs
             FROM hst CROSS JOIN LATERAL generate_series(
                    date_trunc('second', hst.s0) + CASE WHEN hst.s0 = date_trunc('second', hst.s0) THEN interval '0' ELSE interval '1 second' END,
                    hst.s1 - interval '1 microsecond', interval '1 second') g(t)
            GROUP BY 1, 2),
    s0 AS (SELECT ps.*, ps.fr * k.kmid AS width_mid, ps.dm * ps.fr * k.kmid AS area_mid, ps.dm * ps.fr * k.kbot AS area_bottom,
                  CASE WHEN h.off THEN 4 WHEN h.hard AND h.soft THEN 2 WHEN h.hard THEN 1 WHEN h.soft THEN 3 ELSE 0 END AS hab, coalesce(h.subs, 0) AS subs,
                  NOT coalesce(h.off, false) AND NOT coalesce(h.cut, false) AS usable
             FROM ps JOIN k ON k.line_id = ps.line_id LEFT JOIN hs h ON h.line_id = ps.line_id AND h.t = ps.t),
    s1 AS (SELECT s0.*, sum(dm) OVER w AS dist,
                  sum(CASE WHEN usable THEN coalesce(area_mid, 0) ELSE 0 END) OVER w AS cum_mid,
                  sum(CASE WHEN usable THEN coalesce(area_bottom, 0) ELSE 0 END) OVER w AS cum_bot
             FROM s0 WINDOW w AS (PARTITION BY line_id ORDER BY t)),
    s2 AS (SELECT s1.*, CASE WHEN usable AND cum_mid > 0 THEN floor((cum_mid - 1e-9) / 25)::int END AS sub,
                  CASE WHEN usable AND cum_bot > 0 THEN floor((cum_bot - 1e-9) / 30)::int END AS inv FROM s1),
    -- 25 m² subunits (the last, unfinished one dropped); runs of kept ones make transects of four then a spacer.
    subs AS (SELECT line_id, sub, sum(area_mid) AS a, sum(area_mid) FILTER (WHERE hab IN (1, 2)) AS h,
                    sub = max(sub) OVER (PARTITION BY line_id) AS last
               FROM s2 WHERE sub IS NOT NULL GROUP BY 1, 2),
    kept AS (SELECT line_id, sub, sub - row_number() OVER (PARTITION BY line_id ORDER BY sub) AS island
               FROM subs WHERE NOT last AND coalesce(h, 0) / nullif(a, 0) >= 0.5),
    blk AS (SELECT line_id, sub, island, p / 5 AS b
              FROM (SELECT kept.*, row_number() OVER (PARTITION BY line_id, island ORDER BY sub) - 1 AS p FROM kept) x WHERE p % 5 < 4),
    tr AS (SELECT line_id, sub, dense_rank() OVER (PARTITION BY line_id ORDER BY island, b) - 1 AS fish
             FROM (SELECT blk.*, count(*) OVER (PARTITION BY line_id, island, b) AS n FROM blk) x WHERE n = 4),
    invlast AS (SELECT line_id, max(inv) AS m FROM s2 GROUP BY 1),
    report_seconds AS (
           SELECT s2.line_id, s2.t, s2.dist, s2.dm, s2.depth, s2.altitude, s2.fr, s2.lat, s2.lon, s2.width_mid, s2.area_mid, s2.area_bottom, s2.hab, s2.subs, s2.usable,
                  s2.sub AS sub25, tr.fish AS fish100, CASE WHEN s2.inv < il.m THEN s2.inv END AS inv30
             FROM s2 LEFT JOIN tr ON tr.line_id = s2.line_id AND tr.sub = s2.sub JOIN invlast il ON il.line_id = s2.line_id)`;

/** Which records count. */
function sourceSql(p) {
    if (p.source === 'people') return 'o.ml_model_id IS NULL';
    if (p.source === 'all') return 'true';
    // Never 'corrected': the current-review view does not hold corrections, by design.
    return `(o.ml_model_id IS NULL OR rc.decision = 'reviewed')`;
}

/** The taxon a record counts under: its name or group. A correction has already renamed the record. */
function taxonSql(p) {
    const name = 'o.comname';
    return p.level === 'group' ? `coalesce(sp.report_group, '(no group) ' || ${name})` : name;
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

/** Records on the lines (`obs0`: names, counts, sizes -- cheap), then at their second (`obs`: depth, habitat, unit). */
function obsSql(p, types = [p.type]) {
    const { unit } = unitSql(p);
    // The records first, then each matched to its second on both keys: left to itself the planner
    // paired every session with every second of its line and checked 28 million rows for 23 thousand.
    return `obs0 AS MATERIALIZED (
        SELECT l.*, ${taxonSql(p)} AS taxon, coalesce(o.count, 1) AS n, o.coarsesize AS size, o.observation_id AS oid, se.type AS rtype, o.observed_at,
               date_trunc('second', o.observed_at) AS sec, o.ml_model_id,
               sp.species AS sci, lower(nullif(trim(sp.taxonomic_level), '')) AS rank
          FROM lines l JOIN sessions se ON se.transect_id = l.id
          CROSS JOIN LATERAL (SELECT * FROM observations o WHERE o.session_id = se.session_id) o
          LEFT JOIN species sp ON sp.id = o.species_id
          LEFT JOIN observation_review_current rc ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
         WHERE se.type IN (${types.map((t) => `'${t}'`).join(', ')}) AND ${sourceSql(p)}),
        obs AS (
        SELECT obs0.*, rs.depth, rs.hab, rs.subs, rs.usable, rs.dist, rs.lat AS at_lat, rs.lon AS at_lon, ${unit} AS unit
          FROM obs0 LEFT JOIN report_seconds rs ON rs.line_id = obs0.id AND rs.t = obs0.sec)`;
}

/** Each sampling unit: its group, line, area and mean depth; `extra` carries more line columns. */
function unitsSql(p, extra = []) {
    const { unit, area } = unitSql(p);
    const keep = [...gcols(p.groupBy), 'l.side', ...extra.map((e) => `l.${e}`)];
    return `units AS (
        SELECT ${keep.join(', ')}, l.id AS line_id, ${unit} AS unit,
               sum(${area}) AS area, avg(rs.depth) AS depth, avg(rs.lat) AS lat, avg(rs.lon) AS lon,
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
    // Fish and invertebrates counted sit beside the effort, as the reports' survey-totals tables have them.
    const rows = await q(`WITH ${linesSql(p)}, ${obsSql(p, ['Fish', 'Invert'])},
        o AS (SELECT ${gsel(p.groupBy).concat([`coalesce(sum(l.n) FILTER (WHERE l.rtype = 'Fish'), 0)::int AS fish`,
                `coalesce(sum(l.n) FILTER (WHERE l.rtype = 'Invert'), 0)::int AS inverts`]).join(', ')} FROM obs l ${gby(p.groupBy)}),
        per AS (SELECT rs.line_id, sum(rs.dm) AS m, sum(rs.dm) FILTER (WHERE rs.usable) AS um, sum(rs.area_mid) AS a,
                       count(DISTINCT rs.fish100) AS ft, count(DISTINCT rs.inv30) AS it,
                       min(rs.depth) AS dmin, max(rs.depth) AS dmax, sum(rs.depth) AS dsum, count(rs.depth) AS dn
                  FROM report_seconds rs WHERE rs.line_id IN (SELECT id FROM lines) GROUP BY 1),
        e AS (SELECT ${gsel(p.groupBy).concat([`to_char(min(l.start_utc), 'YYYY-MM-DD') AS first`, `to_char(max(l.end_utc), 'YYYY-MM-DD') AS last`,
        'count(DISTINCT l.dive_id)::int AS dives', 'count(DISTINCT l.site)::int AS sites', 'count(*)::int AS lines',
        'sum(per.m) / 1000 AS km', 'sum(per.um) / 1000 AS usable_km', 'sum(per.a) / 10000 AS ha',
        'sum(extract(epoch FROM l.end_utc - l.start_utc)) / 3600 AS hours',
        'sum(per.m) / nullif(sum(extract(epoch FROM l.end_utc - l.start_utc)), 0) AS speed',
        'sum(per.ft)::int AS fish_transects', 'sum(per.it)::int AS invert_transects',
        'min(per.dmin) AS depth_min', 'sum(per.dsum) / nullif(sum(per.dn), 0) AS depth_mean', 'max(per.dmax) AS depth_max']).join(', ')}
          FROM lines l LEFT JOIN per ON per.line_id = l.id ${gby(p.groupBy)})
        SELECT e.*, coalesce(o.fish, 0) AS fish, coalesce(o.inverts, 0) AS inverts FROM e LEFT JOIN o ON ${gjoin(p.groupBy, 'e', 'o')}
         ${p.groupBy.length ? `ORDER BY ${p.groupBy.map((_, i) => `e.g${i}`).join(', ')}` : ''}`, p);
    for (const r of rows) {
        for (const k of ['km', 'usable_km', 'hours', 'depth_min', 'depth_mean', 'depth_max']) r[k] = r1(r[k]);
        r.ha = r2(r.ha); r.speed = r2(r.speed);
    }
    return {
        columns: [...groupColumns(p.groupBy), col('first', 'From'), col('last', 'To'), ncol('dives', 'Dives'), ncol('sites', 'Sites'), ncol('lines', 'Lines'),
            ncol('km', 'Km'), ncol('usable_km', 'Usable km', { tip: 'Less pulls, stops and stretches marked off the line' }),
            ncol('ha', 'Area (ha)', { tip: 'Forward range × Beagle\'s mid-screen constant for the date × distance, every second' }), ncol('hours', 'Hours'),
            ncol('speed', 'Speed (m/s)'), ncol('fish_transects', 'Fish transects'), ncol('invert_transects', 'Invert transects'),
            ncol('depth_min', 'Depth min (m)'), ncol('depth_mean', 'Depth mean (m)'), ncol('depth_max', 'Depth max (m)'),
            ncol('fish', 'Fish counted'), ncol('inverts', 'Inverts counted')],
        rows,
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
                       avg(rs.width_mid) AS width, min(rs.depth) AS dmin, max(rs.depth) AS dmax, avg(rs.depth) AS dmean,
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
    const units = await q(`WITH ${linesSql(P)}, ${unitsSql(P)}
        SELECT ${gsel(P.groupBy, 'u').concat(['u.side', 'u.depth', 'u.hardshare', 'u.area']).join(', ')} FROM units u`, P);
    // Per group and side: transects, mean depth with its 95% interval, hard-bottom share, area.
    const bySite = new Map();
    for (const u of units) {
        const k = [...P.groupBy.map((_, i) => u[`g${i}`]), u.side].join('\u0001');
        if (!bySite.has(k)) bySite.set(k, { ...Object.fromEntries(P.groupBy.map((_, i) => [`g${i}`, u[`g${i}`]])), side: u.side, d: [], h: 0, a: 0 });
        const o = bySite.get(k); if (u.depth !== null) o.d.push(u.depth); o.h += u.hardshare || 0; o.a += u.area;
    }
    const sites = [...bySite.values()].map((o) => {
        const n = o.d.length; const mean = n ? o.d.reduce((a, x) => a + x, 0) / n : null;
        const sd = n > 1 ? Math.sqrt(o.d.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : null;
        const ci = sd === null ? null : (1.96 * sd) / Math.sqrt(n);
        const transects = units.filter((u) => u.side === o.side && P.groupBy.every((_, i) => u[`g${i}`] === o[`g${i}`])).length;
        return { ...o, d: undefined, transects, depth_mean: r1(mean), depth_lo: ci === null ? null : r1(mean - ci), depth_hi: ci === null ? null : r1(mean + ci),
            hard: r1((100 * o.h) / transects), area: Math.round(o.a) };
    }).sort((a, b) => P.groupBy.map((_, i) => String(a[`g${i}`]).localeCompare(String(b[`g${i}`]))).find((x) => x) || String(a.side).localeCompare(String(b.side)));
    const bins = units.map((u) => ({ side: u.side, bin: Math.floor(u.depth / p.bin) * p.bin, hb: Math.floor((u.hardshare || 0) * 10) * 10, n: 1 }));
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
                 FROM lines l JOIN sessions se ON se.transect_id = l.id
                CROSS JOIN LATERAL (SELECT * FROM observations o WHERE o.session_id = se.session_id) o
                WHERE ${where}
                  AND o.etc ~ '^\\d{1,2}:\\d{2}:\\d{2}$' AND o.tc ~ '^\\d{1,2}:\\d{2}:\\d{2}$'),
        len AS (SELECT ${gsel(p.groupBy).concat(['sum(rs.dm) AS m']).join(', ')} FROM lines l JOIN report_seconds rs ON rs.line_id = l.id
                 WHERE rs.usable ${gby(p.groupBy)}),
        -- Each stretch's whole seconds first, then matched to the line's seconds in bulk.
        stsec AS MATERIALIZED (SELECT DISTINCT st.line_id, st.taxon, st.cls, g.t FROM st
                 CROSS JOIN LATERAL generate_series(
                       date_trunc('second', st.s0) + CASE WHEN st.s0 = date_trunc('second', st.s0) THEN interval '0' ELSE interval '1 second' END,
                       st.s1 - interval '1 microsecond', interval '1 second') g(t)),
        cov AS (SELECT ${gsel(p.groupBy).concat(['x.taxon', 'x.cls', 'rs.line_id', 'rs.t', 'rs.dm']).join(', ')}
                  FROM stsec x JOIN report_seconds rs ON rs.line_id = x.line_id AND rs.t = x.t AND rs.usable JOIN lines l ON l.id = x.line_id)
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
        'count(*) FILTER (WHERE l.ml_model_id IS NOT NULL)::int AS model',
        // The catalogue's scientific name and how far the taxon is identified (species, genus, complex...).
        "CASE WHEN count(DISTINCT l.sci) = 1 THEN max(l.sci) END AS scientific", "CASE WHEN count(DISTINCT l.rank) = 1 THEN max(l.rank) END AS rank"]).join(', ')}
          FROM obs l JOIN t ON ${gjoin(p.groupBy, 'l', 't')}
         ${gby(p.groupBy, ['l.taxon'])} ${oby(p.groupBy, ['sum(l.n) DESC'])}`, p);
    for (const r of rows) {
        Object.assign(r, { lines_pct: r1((100 * r.lines) / r.all_lines), size_mean: r1(r.size_mean), depth_mean: r1(r.depth_mean),
            depth_min: r1(r.depth_min), depth_max: r1(r.depth_max) });
    }
    return {
        columns: [...groupColumns(p.groupBy), col('taxon', p.level === 'group' ? 'Group' : 'Taxon'), col('scientific', 'Scientific name'),
            col('rank', 'Identified to', { tip: 'The catalogue\'s taxonomic level: species, genus, family, complex...' }),
            ncol('counted', 'Counted'), ncol('records', 'Records'), ncol('lines', 'Lines seen on'), ncol('lines_pct', '% of lines'), ncol('sized', 'Sized'),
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
    void exU;
    const all = await q(`WITH ${linesSql(p)}, ${obsSql(p)}, ${unitsExtra},
        nn AS (SELECT ${gsel(p.groupBy, 'u').concat(ex.map((e) => `u.${e}`), ['count(*)::int AS units', 'sum(u.area) AS area']).join(', ')}
                 FROM units u ${gby(p.groupBy, exU, 'u')}),
        c AS (SELECT ${gsel(p.groupBy, 'o').concat(ex.map((e) => `o.${e}`), ['o.id AS line_id', 'o.unit', 'o.taxon', 'sum(o.n) AS n']).join(', ')}
                FROM obs o WHERE o.unit IS NOT NULL ${gby(p.groupBy, ex.map((e) => `o.${e}`).concat(['o.id', 'o.unit', 'o.taxon']), 'o')}),
        d AS (SELECT c.*, 100.0 * c.n / u.area AS dens FROM c JOIN units u ON u.line_id = c.line_id AND u.unit = c.unit),
        agg AS (SELECT ${gsel(p.groupBy, 'd').concat(ex.map((e) => `d.${e}`), ['d.taxon',
        'sum(d.n)::int AS counted', 'count(*)::int AS present', 'sum(d.dens) AS s1', 'sum(d.dens * d.dens) AS s2']).join(', ')}
                  FROM d ${gby(p.groupBy, ex.map((e) => `d.${e}`).concat(['d.taxon']), 'd')})
        -- Every group's units, with its taxa where it has any: one row per group and taxon.
        SELECT ${gsel(p.groupBy, 'nn').concat(ex.map((e) => `nn.${e}`), ['nn.units', 'nn.area', 'agg.taxon', 'agg.counted', 'agg.present', 'agg.s1', 'agg.s2']).join(', ')}
          FROM nn LEFT JOIN agg ON ${[gjoin(p.groupBy, 'agg', 'nn'), ...ex.map((e) => `agg.${e} IS NOT DISTINCT FROM nn.${e}`)].join(' AND ')}`, p);
    const seen = new Set();
    const units = all.filter((r) => { const k = [...p.groupBy.map((_, i) => r[`g${i}`]), ...ex.map((e) => r[e])].join('\u0001'); if (seen.has(k)) return false; seen.add(k); return true; })
        .map((r) => ({ ...Object.fromEntries(p.groupBy.map((_, i) => [`g${i}`, r[`g${i}`]])), ...Object.fromEntries(ex.map((e) => [e, r[e]])), units: r.units, area: r.area }));
    const rows = all.filter((r) => r.taxon !== null);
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
    const { rows, units } = await densityRows({ ...p, minDensity: 0 }, { bySide: true });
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
    // One taxon, several ("Blacksmith, Lingcod"), or the six commonest: one panel each.
    const picked = p.taxon ? p.taxon.split(',').map((t) => t.trim()).filter(Boolean) : taxa.slice(0, 6);
    const taxon = picked.join(', ');
    const out = rows.filter((r) => picked.includes(r.taxon) && (r.side === 'MPA' || r.side === 'Reference'))
        .map((r) => ({ ...r, mean: r3(r.mean), se: r3(r.se), fo: r1(r.fo) }))
        .sort((a, b) => picked.indexOf(a.taxon) - picked.indexOf(b.taxon) || a.year - b.year || String(a.side).localeCompare(String(b.side)));
    return {
        columns: [...groupColumns(p.groupBy), ncol('year', 'Year', { plain: true }), col('side', 'MPA or reference'), col('taxon', 'Taxon'), ncol('units', 'Units'),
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
    const taxaRows = await q(`WITH ${linesSql(p)}, ${obsSql(p)} SELECT taxon, sum(n)::int AS n FROM obs0 GROUP BY 1 ORDER BY 2 DESC`, p);
    const taxa = taxaRows.map((r) => r.taxon);
    const taxon = p.taxon || taxa[0];
    if (!taxon) return { columns: [], rows: [], taxa, chart: null };
    const P = { ...p, taxon };
    const { rows: dens, units } = await densityRows({ ...P, minDensity: 0 });
    const l50v = p.l50 ?? L50[taxon]?.[0] ?? null;
    const facts = await q(`WITH ${linesSql(P)}, ${obsSql(P)},
        t AS (SELECT ${gsel(P.groupBy).concat(['count(*)::int AS all_lines']).join(', ')} FROM lines l ${gby(P.groupBy)})
        SELECT ${gsel(P.groupBy, 't').concat(['max(t.all_lines) AS all_lines', 'coalesce(sum(l.n), 0)::int AS counted', 'count(DISTINCT l.id)::int AS lines',
        'avg(l.depth) AS depth_mean', 'min(l.depth) AS depth_min', 'max(l.depth) AS depth_max', 'count(l.size)::int AS sized', 'avg(l.size) AS size_mean',
        'count(*) FILTER (WHERE l.size >= :l50v)::int AS mature']).join(', ')}
          FROM t LEFT JOIN obs l ON l.taxon = :taxon AND ${gjoin(P.groupBy, 'l', 't')} ${gby(P.groupBy, [], 't')} ${oby(P.groupBy, [], 't')}`, { ...P, l50v });
    const sizes = await q(`WITH ${linesSql(P)}, ${obsSql(P)} SELECT floor(size / 5) * 5 AS bin, sum(n)::int AS n FROM obs0 WHERE taxon = :taxon AND size IS NOT NULL GROUP BY 1 ORDER BY 1`, P);
    const trait = l50v ? { l50_cm: l50v } : null;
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
    const taxaRows = await q(`WITH ${linesSql(P)}, ${obsSql(P)} SELECT taxon, count(size)::int AS n FROM obs0 WHERE size IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, P);
    const taxa = taxaRows.map((r) => r.taxon);
    const taxon = p.taxon || taxa[0];
    // MPA and reference apart, or pooled as the North Coast report's size figures pool them.
    const side = p.pool ? "'MPA and reference'" : 'l.side';
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}
        SELECT ${gsel(P.groupBy).concat([`${side} AS side`, 'floor(l.size / :bin) * :bin AS bin', 'sum(l.n)::int AS n']).join(', ')}
          FROM obs0 l WHERE l.taxon = :taxon AND l.size IS NOT NULL ${gby(P.groupBy, [...(p.pool ? [] : [side]), 'floor(l.size / :bin) * :bin'])}`, { ...P, taxon });
    const trait = p.l50 ? { l50_cm: p.l50, source: 'as given' } : L50[taxon] ? { l50_cm: L50[taxon][0], source: `${L50[taxon][1]}, as cited by the North Coast 2017 report` } : null;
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
        facts: [trait?.l50_cm ? `L50 ${trait.l50_cm} cm (${trait.source})` : 'No length at maturity for this taxon: give one in the query', ...mature],
        chart: { type: 'grouped', x: 'size', series: 'side', value: 'pct', label: '% of fish', vline: trait?.l50_cm ? { at: trait.l50_cm, bin: p.bin } : null },
    };
}

async function meanLength(p) {
    const P = { ...p, type: 'Fish' };
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}
        SELECT ${gsel(P.groupBy).concat(['l.taxon', 'l.side', 'count(l.size)::int AS n', 'avg(l.size) AS mean', 'stddev_samp(l.size) AS sd',
        'count(*) FILTER (WHERE l.size >= t.l50_cm)::int AS mature', 'max(t.l50_cm) AS l50']).join(', ')}
          FROM obs0 l LEFT JOIN traits t ON t.comname = l.taxon WHERE l.size IS NOT NULL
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
    const taxaRows = await q(`WITH ${linesSql(P)}, ${obsSql(P)} SELECT taxon, count(size)::int AS n FROM obs0 WHERE size IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, P);
    const taxa = taxaRows.map((r) => r.taxon);
    const taxon = p.taxon || taxa[0];
    if (!taxon || p.a === null || p.b === null) {
        return { columns: [], rows: [], chart: null, taxa, taxon,
            notes: ['Give the taxon\'s length-weight constants a and b (W = a·L^b, grams and cm; FishBase lists them) and run.'] };
    }
    const rows = await q(`WITH ${linesSql(P)}, ${obsSql(P)}, ${unitsSql(P)},
        nn AS (SELECT ${gsel(P.groupBy, 'u').concat(['u.side', 'count(*)::int AS units']).join(', ')} FROM units u ${gby(P.groupBy, ['u.side'], 'u')}),
        c AS (SELECT ${gsel(P.groupBy, 'o').concat(['o.side', 'o.id AS line_id', 'o.unit', 'sum(o.n * :a * power(o.size, :b)) AS g', 'sum(o.n)::int AS n']).join(', ')}
                FROM obs o WHERE o.taxon = :taxon AND o.unit IS NOT NULL AND o.size IS NOT NULL ${gby(P.groupBy, ['o.side', 'o.id', 'o.unit'], 'o')}),
        d AS (SELECT c.*, 100.0 * c.g / u.area AS bd FROM c JOIN units u ON u.line_id = c.line_id AND u.unit = c.unit),
        agg AS (SELECT ${gsel(P.groupBy, 'd').concat(['d.side', 'sum(d.n)::int AS sized', 'sum(d.bd) AS s1', 'sum(d.bd * d.bd) AS s2']).join(', ')}
                  FROM d ${gby(P.groupBy, ['d.side'], 'd')})
        SELECT ${gsel(P.groupBy, 'nn').concat(['nn.side', 'nn.units', 'coalesce(agg.sized, 0) AS sized', 'coalesce(agg.s1, 0) AS s1', 'coalesce(agg.s2, 0) AS s2']).join(', ')}
          FROM nn LEFT JOIN agg ON ${gjoin(P.groupBy, 'agg', 'nn')} AND agg.side IS NOT DISTINCT FROM nn.side
         ${oby(P.groupBy, ['nn.side'], 'nn')}`, { ...P, taxon });
    for (const r of rows) {
        const N = r.units; const mean = r.s1 / N; const sd = N > 1 ? Math.sqrt(Math.max(0, (r.s2 - N * mean * mean) / (N - 1))) : null;
        Object.assign(r, { side: r.side || '(not set)', mean: r1(mean), se: sd === null ? null : r1(sd / Math.sqrt(N)) });
    }
    return {
        columns: [...groupColumns(p.groupBy), col('side', 'MPA or reference'), ncol('units', 'Units'), ncol('sized', 'Fish sized in units'),
            ncol('mean', 'Grams per 100 m²'), ncol('se', 'SE')],
        rows, taxa, taxon, facts: [`W = ${p.a} · L^${p.b}`, `per ${unitLabel(P)}`, 'fish with no size are left out'],
        chart: { type: 'bar', series: [{ key: 'mean', label: 'g per 100 m²' }], error: 'se' },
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
        SELECT l.id, l.cruise, l.dive, l.line, l.site, l.side, l.mpa_name, rs.lat, rs.lon, rs.hab
          FROM lines l JOIN report_seconds rs ON rs.line_id = l.id
         WHERE extract(epoch FROM rs.t)::bigint % 5 = 0 AND rs.lat IS NOT NULL
         ORDER BY l.id, rs.t`, p);
    const lineMap = new Map();
    for (const t of tracks) {
        if (!lineMap.has(t.id)) lineMap.set(t.id, { id: t.id, label: `${t.cruise} · dive ${t.dive} · line ${t.line}`, site: t.site, side: t.side, mpa: t.mpa_name, pts: [] });
        lineMap.get(t.id).pts.push([Number(t.lat.toFixed(6)), Number(t.lon.toFixed(6)), t.hab]);
    }
    let taxa = [];
    let points = [];
    const taxon = p.taxon;
    const taxaRows = await q(`WITH ${linesSql(p)}, ${obsSql(p)} SELECT taxon, sum(n)::int AS n FROM obs0 GROUP BY 1 ORDER BY 2 DESC LIMIT 200`, p);
    taxa = taxaRows.map((r) => r.taxon);
    if (taxon) {
        points = await q(`WITH ${linesSql(p)}, ${obsSql(p)}
            SELECT o.oid, o.n, o.size, o.at_lat AS lat, o.at_lon AS lon FROM obs o WHERE o.taxon = :taxon AND o.at_lat IS NOT NULL LIMIT 20000`, p);
    }
    return { columns: [], rows: [], map: { lines: [...lineMap.values()], points, taxon }, taxa, taxon, chart: null,
        facts: [`${lineMap.size} lines`, taxon ? `${points.length} ${taxon} records` : 'pick a taxon to show its records'] };
}

async function alongLine(p) {
    const lineList = await q(`WITH ${linesSql(p)} SELECT l.id, l.cruise || ' · dive ' || l.dive || ' · line ' || l.line AS label FROM lines l ORDER BY l.start_utc`, p);
    const lineId = p.line && lineList.some((l) => l.id === p.line) ? p.line : lineList[0]?.id;
    if (!lineId) return { columns: [], rows: [], lines: lineList, chart: null };
    const P = { ...p, type: 'Fish', onlyLine: lineId };
    const secs = await q(`WITH ${linesSql(P)}
        SELECT round(dist::numeric, 1)::float AS dist, depth, altitude, hab, usable, fish100, inv30 FROM report_seconds ORDER BY t`, P);
    const obs = await q(`WITH ${linesSql(P)}, ${obsSql(P, ['Fish', 'Invert'])}
        SELECT o.oid, o.rtype AS type, o.taxon, o.n, o.size, round(o.dist::numeric, 1)::float AS dist, round(o.depth::numeric, 1)::float AS depth,
               CASE o.hab WHEN 1 THEN 'Hard' WHEN 2 THEN 'Mixed' WHEN 3 THEN 'Soft' WHEN 4 THEN 'Off line' ELSE '' END AS habitat,
               o.unit IS NOT NULL AS in_unit, o.ml_model_id IS NOT NULL AS model
          FROM obs o ORDER BY o.dist`, P);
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
        -- Corrections live only in the review history: the current-review view never holds one.
        -- A record the reviewer renamed counts as corrected, even once its new name is approved.
        o AS (SELECT se.transect_id, o.ml_model_id,
                     CASE WHEN EXISTS (SELECT 1 FROM observation_reviews cr WHERE cr.observation_id = o.observation_id
                                          AND cr.purpose = 'scientific' AND cr.decision = 'corrected')
                          THEN 'corrected' ELSE rc.decision END AS decision
                FROM lines l JOIN sessions se ON se.transect_id = l.id
               CROSS JOIN LATERAL (SELECT * FROM observations o WHERE o.session_id = se.session_id) o
               LEFT JOIN observation_review_current rc ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific')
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
               round(u.lat::numeric, 6)::float AS lat, round(u.lon::numeric, 6)::float AS lon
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
    const projects = await q(`SELECT p.project_id AS id, p.name, min(t.start_utc)::date AS first, count(*)::int AS lines
                                FROM projects p JOIN dives d ON d.project_id = p.project_id
                                JOIN transects t ON t.dive_id = d.id AND t.kind = 'survey'
                               GROUP BY 1, 2 ORDER BY min(t.start_utc)`);
    return {
        reports: Object.entries(REPORTS).map(([key, r]) => ({ key, ...r })),
        groups: Object.entries(GROUPS).map(([key, g]) => ({ key, label: g.label })),
        notPossible: NOT_POSSIBLE,
        projects,
    };
}

/**
 * Each line's middle, start and end, and the MPA its middle lies in: worked out before the
 * report's query and handed to it as JSON, since the boundaries are a file rather than a table.
 */
async function linePlaces(projects) {
    const rows = await q(`SELECT t.id AS line_id,
            (SELECT array[p.latitude, p.longitude] FROM position_samples p WHERE p.dive_id = t.dive_id AND p.latitude IS NOT NULL
               AND p.recorded_at >= t.start_utc + (t.end_utc - t.start_utc) / 2 ORDER BY p.recorded_at LIMIT 1) AS mid,
            (SELECT array[p.latitude, p.longitude] FROM position_samples p WHERE p.dive_id = t.dive_id AND p.latitude IS NOT NULL
               AND p.recorded_at >= t.start_utc ORDER BY p.recorded_at LIMIT 1) AS first,
            (SELECT array[p.latitude, p.longitude] FROM position_samples p WHERE p.dive_id = t.dive_id AND p.latitude IS NOT NULL
               AND p.recorded_at <= t.end_utc ORDER BY p.recorded_at DESC LIMIT 1) AS last
          FROM transects t JOIN dives d ON d.id = t.dive_id WHERE d.project_id IN (:projects) AND t.kind = 'survey'`, { projects });
    return JSON.stringify(rows.map((r) => {
        const m = r.mid ? mpaAt(r.mid[0], r.mid[1]) : null;
        return { line_id: r.line_id, mpa_name: m?.name ?? null, mpa_type: m?.type ?? null, mpa_region: m?.region ?? null, mpa_year: m?.year ?? null,
            lat: r.mid?.[0] ?? null, lon: r.mid?.[1] ?? null, start_lat: r.first?.[0] ?? null, start_lon: r.first?.[1] ?? null,
            end_lat: r.last?.[0] ?? null, end_lon: r.last?.[1] ?? null };
    }));
}

/**
 * Runs one report: a query worked out as it runs, from the records as they are now.
 *
 * @param {string} key - One of REPORTS.
 * @param {object} body - projects, groupBy and the report's params.
 * @returns {Promise<object>} columns, rows, chart and anything the report adds.
 */
async function run(key, body) {
    const p = checked(key, body);
    const started = Date.now();
    p.mpaJson = await linePlaces(p.projects);
    p.l50Json = L50_JSON;
    p.kindsJson = JSON.stringify(p.kinds.map(([name, pattern], ord) => ({ ord, name, pattern })));
    const out = await RUN[key](p);
    const { mpaJson, l50Json, kindsJson, ...query } = p;
    void mpaJson; void l50Json; void kindsJson;
    return { ...out, query, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

module.exports = { catalogue, run, checked, rarefy, ReportError, REPORTS, GROUPS };
