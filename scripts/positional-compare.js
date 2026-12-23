#!/usr/bin/env node
/**
 * How close a cruise processed in MARP is to the same cruise's finished positions (#405).
 * Reads both from MARP's database; writes nothing.
 *
 *   node scripts/positional-compare.js --processed "<cruise>" --finished "<cruise>" [--lines] [--dive <n>]
 *
 * - `--processed`: the cruise run through MARP's positional processing.
 * - `--finished`: the cruise's delivered positions, as imported (#393).
 * - `--lines`: a row for every line as well as every dive.
 *
 * Dives are matched by number and seconds by time. For each dive (and line): the seconds each side
 * has, how many both have, and how far apart they are -- the middle distance, the 90th percentile,
 * the largest, and the share within 1 m and 3 m. Lines are the processed cruise's line table.
 *
 * The survey's own numbers are printed to the terminal only: never copy them into the repository,
 * an issue or a release (R18).
 */

'use strict';

require('dotenv').config();
process.env.DB_LOGGING = 'false';
const db = require('../model');

const SELECT = { type: db.Sequelize.QueryTypes.SELECT };
const q = (sql, replacements) => db.sequelize.query(sql, { replacements, ...SELECT });

function args(argv) {
    const out = { lines: false };
    for (let i = 0; i < argv.length; i++) {
        const k = argv[i].replace(/^--/, '');
        if (k === 'lines') out.lines = true;
        else { out[k] = argv[i + 1]; i += 1; }
    }
    if (!out.processed || !out.finished) throw new Error('--processed and --finished are required; see the top of this script.');
    return out;
}

/** A cruise's project id, by name, or a refusal. */
async function projectId(name) {
    const rows = await q('SELECT project_id AS id FROM projects WHERE name = :name', { name });
    if (rows.length !== 1) throw new Error(`${rows.length ? 'More than one' : 'No'} cruise called "${name}".`);
    return rows[0].id;
}

/** Every second of every dive: dive number -> Map(epoch second -> {x, y, lat, lon}). */
async function seconds(project, dive) {
    const rows = await q(`SELECT d.dive_number AS dive, EXTRACT(EPOCH FROM p.recorded_at)::bigint AS t,
                                 p.easting AS x, p.northing AS y, p.latitude AS lat, p.longitude AS lon
                            FROM position_samples p JOIN dives d ON d.id = p.dive_id
                           WHERE d.project_id = :project ${dive ? 'AND d.dive_number = :dive' : ''}`, { project, dive });
    const out = new Map();
    for (const r of rows) {
        const k = String(r.dive);
        if (!out.has(k)) out.set(k, new Map());
        out.get(k).set(Number(r.t), r);
    }
    return out;
}

/** Metres between two seconds: by easting and northing when both have them, else by latitude and longitude. */
function apart(a, b) {
    if ([a.x, a.y, b.x, b.y].every((v) => v !== null && v !== undefined)) return Math.hypot(a.x - b.x, a.y - b.y);
    if ([a.lat, a.lon, b.lat, b.lon].some((v) => v === null || v === undefined)) return null;
    const r = Math.PI / 180;
    const dy = (a.lat - b.lat) * 111320;
    const dx = (a.lon - b.lon) * 111320 * Math.cos(((a.lat + b.lat) / 2) * r);
    return Math.hypot(dx, dy);
}

/** The figures for one set of seconds. */
function figures(mine, theirs, from = -Infinity, to = Infinity) {
    // The whole set when no stretch is named: its keys need not be times (dive|second).
    const inside = from === -Infinity && to === Infinity ? () => true : (t) => t >= from && t <= to;
    const d = [];
    let onlyMine = 0;
    let onlyTheirs = 0;
    for (const [t, a] of mine) {
        if (!inside(t)) continue;
        const b = theirs.get(t);
        if (!b) { onlyMine += 1; continue; }
        const m = apart(a, b);
        if (m !== null) d.push(m);
    }
    for (const t of theirs.keys()) if (inside(t) && !mine.has(t)) onlyTheirs += 1;
    d.sort((x, y) => x - y);
    const at = (p) => (d.length ? d[Math.min(d.length - 1, Math.floor(p * d.length))] : null);
    const share = (m) => (d.length ? d.filter((v) => v <= m).length / d.length : null);
    return { both: d.length, onlyProcessed: onlyMine, onlyFinished: onlyTheirs, median: at(0.5), p90: at(0.9), max: d.length ? d[d.length - 1] : null, within1: share(1), within3: share(3) };
}

const m = (v) => (v === null ? '-' : v.toFixed(2));
const pct = (v) => (v === null ? '-' : `${(v * 100).toFixed(1)}%`);
const row = (label, f) => [label.padEnd(14), String(f.both).padStart(7), String(f.onlyProcessed).padStart(8), String(f.onlyFinished).padStart(8),
    m(f.median).padStart(8), m(f.p90).padStart(8), m(f.max).padStart(9), pct(f.within1).padStart(8), pct(f.within3).padStart(8)].join(' ');

async function main() {
    const a = args(process.argv.slice(2));
    const [processed, finished] = [await projectId(a.processed), await projectId(a.finished)];
    const [mine, theirs] = [await seconds(processed, a.dive), await seconds(finished, a.dive)];
    const lines = a.lines ? await q(`SELECT d.dive_number AS dive, x.label, EXTRACT(EPOCH FROM x.start_utc)::bigint AS a, EXTRACT(EPOCH FROM x.end_utc)::bigint AS b
                                       FROM transects x JOIN dives d ON d.id = x.dive_id
                                      WHERE d.project_id = :processed AND x.kind = 'survey' AND x.start_utc IS NOT NULL ORDER BY x.start_utc`, { processed }) : [];
    console.log(`${a.processed} against ${a.finished}: metres apart at the same second\n`);
    console.log(['where'.padEnd(14), 'both'.padStart(7), 'only MARP'.padStart(8), 'only fin.'.padStart(8), 'median'.padStart(8), 'p90'.padStart(8), 'max'.padStart(9), '<=1 m'.padStart(8), '<=3 m'.padStart(8)].join(' '));
    const all = { mine: new Map(), theirs: new Map() };
    const dives = [...new Set([...mine.keys(), ...theirs.keys()])].sort((x, y) => Number(x) - Number(y) || x.localeCompare(y));
    for (const dv of dives) {
        const s1 = mine.get(dv) || new Map(); const s2 = theirs.get(dv) || new Map();
        console.log(row(`dive ${dv}`, figures(s1, s2)));
        for (const l of lines.filter((x) => String(x.dive) === dv)) console.log(row(`  line ${l.label}`, figures(s1, s2, Number(l.a), Number(l.b))));
        for (const [t, v] of s1) all.mine.set(`${dv}|${t}`, v);
        for (const [t, v] of s2) all.theirs.set(`${dv}|${t}`, v);
    }
    console.log(row('all dives', figures(all.mine, all.theirs)));
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
