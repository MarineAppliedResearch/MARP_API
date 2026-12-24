#!/usr/bin/env node
/**
 * Checks MARP's positional processing against PositionalProcessingScript 5.8 on a survey that has
 * already been processed (#405, R17). Reads files only; touches no database.
 *
 *   node scripts/positional-check.js --config <cruise.json> --raw <folder> --dives <Dive_TCs.csv>
 *        --finished <positions.csv> --reference <folder> [--min-identical 0.999]
 *
 * - `--raw`: the cruise's raw files, in SM/, OSD/ and HYPACK_RAW/.
 * - `--dives`: the dive table (Dive, Bsec, Esec), as 5.8's crop table used it.
 * - `--finished`: the delivered per-second positions (Dive, Line, Sec, X, Y).
 * - `--reference`: 5.8's own main-run output, one `Dive<N>.SM.csv` per dive, run one dive at a time.
 * - `--config`: what a person sets for the cruise -- column mappings, corrections, UTM zone:
 *       {"layouts": {"sm": {...}, "osd": {...}}, "smLayoutByDive": {"1": {...}},
 *        "hypack": {"rovDevice": 1}, "corrections": [{"dive": "1", "timeOffsetSeconds": -3600}]}
 *
 * Two checks, both of which must pass:
 * 1. **MARP reproduces 5.8.** Given 5.8's original outlier rule, MARP's smoothed track matches
 *    5.8's output from the same SM files on at least `--min-identical` of seconds, to 1 mm.
 * 2. **The agreed fixes do no harm.** With the agreed outlier rule, the median of MARP's per-line
 *    median distances from the delivered positions is no worse than with 5.8's rule (within 1 cm),
 *    for each source. 5.8's rule in MARP stands in for 5.8 here because check 1 shows they agree.
 *    Both rules use 5.8's timing (the fraction of a second cut off), as the delivered positions
 *    did, so the check compares the rule and nothing else.
 *
 * Reported, not checked (decided 2026-12-22): MARP's own track -- the agreed rule with every reading
 * interpolated to the exact second -- against the delivered positions, as it is and looked at each
 * dive's typical fraction of a second later. The delivered positions were made by cutting the
 * fraction off, so each delivered second shows where the ROV was that fraction later; the second
 * figure shows how much of the difference is that lag.
 *
 * The survey data stays where it is: never copy it into the repository (R18).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readText, readHypackText } = require('../service/positional-read');
const { processDive } = require('../service/positional-process');

const IDENTICAL_M = 0.001;
const NO_WORSE_M = 0.01;

function args(argv) {
    const out = { minIdentical: 0.999 };
    for (let i = 0; i < argv.length; i += 2) {
        const key = argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase());
        out[key] = key === 'minIdentical' ? Number(argv[i + 1]) : argv[i + 1];
    }
    for (const k of ['config', 'raw', 'dives', 'finished', 'reference']) {
        if (!out[k]) throw new Error(`--${k} is required; see the comment at the top of this script`);
    }
    return out;
}

/** A CSV file as objects, quoted fields allowed. */
function csv(file) {
    const [head, ...lines] = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    const split = (l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).slice(0, -1).map((v) => v.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    const cols = split(head);
    return lines.map((l) => { const v = split(l); return Object.fromEntries(cols.map((c, i) => [c, v[i]])); });
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const shifted = (readings, seconds) => (seconds ? readings.map((r) => ({ ...r, stamped_at: new Date(r.stamped_at.getTime() + seconds * 1000) })) : readings);

function main() {
    const a = args(process.argv.slice(2));
    const config = JSON.parse(fs.readFileSync(a.config, 'utf8'));
    const offset = (dive) => (config.corrections ?? []).filter((c) => String(c.dive) === String(dive)).reduce((t, c) => t + c.timeOffsetSeconds, 0);
    const files = (dir) => (fs.existsSync(path.join(a.raw, dir)) ? fs.readdirSync(path.join(a.raw, dir)).map((f) => path.join(a.raw, dir, f)) : []);

    const sensors = files('OSD').flatMap((f) => readText('osd', fs.readFileSync(f, 'latin1'), config.layouts.osd).readings);
    const hypack = config.hypack ? files('HYPACK_RAW').flatMap((f) => readHypackText(fs.readFileSync(f, 'latin1'), config.hypack).readings) : [];
    const smOf = (dive) => {
        const f = path.join(a.raw, 'SM', `Dive${dive}.out`);
        if (!fs.existsSync(f)) return [];
        const layout = config.smLayoutByDive?.[dive] ?? config.layouts.sm;
        return shifted(readText('sm', fs.readFileSync(f, 'latin1'), layout).readings, offset(dive));
    };

    const delivered = new Map(); // dive -> second -> {x, y, line}
    for (const r of csv(a.finished)) {
        if (!delivered.has(r.Dive)) delivered.set(r.Dive, new Map());
        delivered.get(r.Dive).set(Math.round(Number(r.Sec)), { x: Number(r.X), y: Number(r.Y), line: r.Line });
    }

    let compared = 0;
    let identical = 0;
    const lineMedians = { sm: { '5.8': [], agreed: [], marp: [], lagged: [] }, hypack: { '5.8': [], agreed: [], marp: [], lagged: [] } };
    for (const d of csv(a.dives)) {
        const window = { start: Number(d.Bsec), end: Number(d.Esec) };
        const sm = smOf(d.Dive);

        // Check 1: same SM files, 5.8's rule, against 5.8's own output.
        const ref = path.join(a.reference, `Dive${d.Dive}.SM.csv`);
        if (sm.length && fs.existsSync(ref)) {
            const track = processDive({ positions: sm, sensors: [], window, settings: { outlierRule: '5.8', timing: '5.8' } });
            for (const r of csv(ref)) {
                const t = r.X_SMOOTH && track.get(Math.round(Number(r.Sec)));
                if (!t) continue;
                compared += 1;
                if (Math.hypot(t.x - Number(r.X_SMOOTH), t.y - Number(r.Y_SMOOTH)) < IDENTICAL_M) identical += 1;
            }
        }

        // Check 2: each source, each rule, against the delivered positions, line by line.
        const fin = delivered.get(d.Dive);
        if (!fin) continue;
        for (const [source, positions] of [['sm', sm], ['hypack', hypack]]) {
            if (!positions.length) continue;
            // Check 2: the two rules, both with 5.8's timing. Then MARP's own track, reported.
            const fr = positions.map((r) => (r.stamped_at.getTime() % 1000) / 1000).sort((x, y) => x - y);
            const lag = fr[Math.floor(fr.length / 2)];
            const runs = [
                ['5.8', { outlierRule: '5.8', timing: '5.8' }, 0],
                ['agreed', { outlierRule: 'agreed', timing: '5.8' }, 0],
                ['marp', {}, 0],
                ['lagged', {}, lag],
            ];
            for (const [name, settings, later] of runs) {
                const track = processDive({ positions, sensors, window, settings });
                // A second's position looked at `later` of a second after it.
                const at = (s) => {
                    const p = track.get(s);
                    const q = track.get(s + 1);
                    return !p || !later || !q ? p : { x: p.x + (q.x - p.x) * later, y: p.y + (q.y - p.y) * later };
                };
                const per = new Map();
                for (const [s, f] of fin) {
                    const t = at(s);
                    if (!per.has(f.line)) per.set(f.line, []);
                    per.get(f.line).push(t ? Math.hypot(t.x - f.x, t.y - f.y) : Infinity);
                }
                for (const ds of per.values()) lineMedians[source][name].push(median(ds));
            }
        }
    }

    const share = compared ? identical / compared : 0;
    const ok1 = compared > 0 && share >= a.minIdentical;
    console.log(`1. MARP reproduces 5.8: ${identical} of ${compared} seconds identical to 1 mm (${(share * 100).toFixed(2)}%; needs ${(a.minIdentical * 100).toFixed(2)}%) -- ${ok1 ? 'PASS' : 'FAIL'}`);
    let ok2 = true;
    for (const source of ['sm', 'hypack']) {
        const finite = (xs) => xs.filter(Number.isFinite);
        const m58 = median(finite(lineMedians[source]['5.8']));
        const mAg = median(finite(lineMedians[source].agreed));
        if (m58 === null) continue;
        const ok = mAg <= m58 + NO_WORSE_M;
        ok2 = ok2 && ok;
        console.log(`2. ${source}: median line distance ${mAg.toFixed(3)} m with the agreed rule, ${m58.toFixed(3)} m with 5.8's -- ${ok ? 'PASS' : 'FAIL'}`
            + ` (${lineMedians[source].agreed.length} lines; ${lineMedians[source].agreed.filter((x) => !Number.isFinite(x)).length} with no positions)`);
    }
    for (const source of ['sm', 'hypack']) {
        const finite = (xs) => xs.filter(Number.isFinite);
        const mm = median(finite(lineMedians[source].marp));
        const ml = median(finite(lineMedians[source].lagged));
        if (mm === null) continue;
        console.log(`   ${source}, reported: MARP's track (every reading interpolated to the exact second) ${mm.toFixed(3)} m from the delivered`
            + ` positions; ${ml.toFixed(3)} m looked at the delivered data's sub-second lag later`);
    }
    process.exitCode = ok1 && ok2 ? 0 : 1;
}

if (require.main === module) main();

module.exports = { csv, median };
