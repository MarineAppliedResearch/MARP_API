/**
 * Links imported observations to the video they were seen in (#393).
 *
 *   node scripts/link-observation-videos.js --project "CAMPA 2019" [--apply]
 *
 * An observation imported from a processed survey (the Access archives, the MPA survey database)
 * has its second -- `observed_at` -- but names no video, so the Mosaic and the Dive map cannot
 * open it on the recording. This finds each dive's forward-camera recordings on the video server
 * by name (never by a stored item id: they change), gives MARP each recording's clock from its
 * name where MARP has none, and then names, on every observation of the dive with a second and no
 * video, the recording running at that second and how far into it the second falls
 * (`video_source`, `mediaPosition`).
 *
 * An observation that already names a video is left alone, and so is a clock MARP already has
 * (entered or synced is better than the name). A second no recording covers is counted, not guessed.
 * A picture that failed for want of a video is queued again for every observation linked.
 *
 * **Dry by default**: without `--apply` it reports what it would link and changes nothing.
 * Run it after the import, on the same server: it is how the rollout links production.
 */

'use strict';

require('dotenv').config();
const { QueryTypes } = require('sequelize');
const db = require('../model');
const jellyfin = require('../repository/jellyfin.repository');
const videoClock = require('../service/video-clock.service');

const HOUR = 3600e3, DAY = 86400e3;
const FORWARD = /_fwd/i;              // the forward camera, which the observations were read from

const q = (sql, replacements = {}) => db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const fileOf = (item) => String(item.path || item.Path || item.name || item.Name || '').split(/[\\/]/).pop();
const span = (ms) => {
    const s = Math.max(0, ms) / 1000;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec.toFixed(7).padStart(10, '0')}`;
};

async function main() {
    const argv = process.argv.slice(2);
    const name = argv[argv.indexOf('--project') + 1];
    const apply = argv.includes('--apply');
    if (!argv.includes('--project') || !name) throw new Error('Give --project "<name>".');
    const [project] = await q('SELECT project_id FROM projects WHERE name = :name', { name });
    if (!project) throw new Error(`No project called "${name}".`);
    const dives = await q(`SELECT id, dive_number AS dive, start_utc AS start, end_utc AS "end" FROM dives
                            WHERE project_id = :p AND start_utc IS NOT NULL AND end_utc IS NOT NULL ORDER BY start_utc`, { p: project.project_id });
    const totals = { dives: dives.length, recordings: 0, clocksAdded: 0, linked: 0, uncovered: 0, alreadyNamed: 0 };
    const searched = new Map();   // day -> items, so a day two dives share is asked once

    for (const d of dives) {
        const from = new Date(d.start).getTime(), to = new Date(d.end).getTime();
        const recordings = new Map();
        for (let t = Math.floor((from - 6 * HOUR) / DAY) * DAY; t <= to; t += DAY) {
            const day = new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
            if (!searched.has(day)) searched.set(day, await jellyfin.searchVideoItems(day, 500, {}));
            for (const item of searched.get(day)) {
                const file = fileOf(item);
                // A recording, by the name rule the dive processing uses: the recorder puts the
                // moment first, older cruises' files the survey, dive and line ahead of it.
                if (!videoClock.isRecordingName(file) || !FORWARD.test(file)) continue;
                const start = videoClock.startFromName(file);
                if (!start) continue;
                const s = start.getTime(), length = item.runtimeTicks ? Number(item.runtimeTicks) / 1e4 : null;
                if (length && s <= to && s + length >= from) recordings.set(file.toLowerCase(), { file, start: s, length });
            }
        }
        const list = [...recordings.values()].sort((a, b) => a.start - b.start);
        totals.recordings += list.length;
        if (!list.length) { console.log(`dive ${d.dive}: no forward recordings on the video server`); continue; }

        // Clocks MARP lacks, from the names.
        const held = new Set((await q('SELECT lower(video_source) AS n FROM videos WHERE recorded_start IS NOT NULL AND lower(video_source) IN (:names)',
            { names: list.map((r) => r.file.toLowerCase()) })).map((r) => r.n));
        // Written together: a recording MARP has no clock for is one nothing has been timed by yet,
        // so there is nothing for the clock service's per-recording check to protect.
        const missing = list.filter((r) => !held.has(r.file.toLowerCase()));
        totals.clocksAdded += missing.length;
        if (apply && missing.length) {
            await db.sequelize.query(
                `INSERT INTO videos (video_source, recorded_start, start_source, start_set_at, created_at, updated_at)
                 SELECT f, s, 'file-name', NOW(), NOW(), NOW() FROM unnest($1::varchar[], $2::timestamptz[]) AS x(f, s)
                 ON CONFLICT (video_source) DO UPDATE SET recorded_start = EXCLUDED.recorded_start, start_source = 'file-name',
                    start_set_at = NOW(), updated_at = NOW()
                  WHERE videos.recorded_start IS NULL`,
                { bind: [missing.map((r) => r.file), missing.map((r) => new Date(r.start).toISOString())] });
        }

        // Observations of the dive with a second: each to the recording running then.
        const obs = await q(
            `SELECT o.observation_id AS id, o.observed_at AS at, coalesce(o.video_source, '') <> '' AS named
               FROM observations o JOIN sessions s ON s.session_id = o.session_id
              WHERE o.project_id = :p AND s.dive = :dive AND o.observed_at IS NOT NULL AND o.ml_model_id IS NULL`,
            { p: project.project_id, dive: String(d.dive) });
        const ids = [], files = [], positions = [];
        for (const o of obs) {
            if (o.named) { totals.alreadyNamed++; continue; }
            const t = new Date(o.at).getTime();
            const r = list.find((x) => t >= x.start && t < x.start + x.length);
            if (!r) { totals.uncovered++; continue; }
            ids.push(o.id); files.push(r.file); positions.push(span(t - r.start));
        }
        totals.linked += ids.length;
        if (apply && ids.length) {
            await db.sequelize.query(
                `UPDATE observations o SET video_source = x.f, "mediaPosition" = x.m, "updatedAt" = NOW()
                   FROM unnest($1::int[], $2::varchar[], $3::varchar[]) AS x(i, f, m)
                  WHERE o.observation_id = x.i AND coalesce(o.video_source, '') = ''`,
                { bind: [ids, files, positions] });
            // A picture refused for having no video gets its chance now it has one.
            const [, requeued] = await db.sequelize.query(
                `UPDATE observation_thumbnails SET status = 'queued', permanent = false, attempts = 0, last_error = NULL,
                        claimed_at = NULL, completed_at = NULL, requested_at = NOW(), updated_at = NOW()
                  WHERE observation_id = ANY($1::int[]) AND status = 'failed'
                    AND (last_error LIKE 'No Jellyfin video matched%' OR last_error LIKE 'Best Jellyfin match%')`,
                { bind: [ids], type: QueryTypes.UPDATE });
            totals.picturesRequeued = (totals.picturesRequeued || 0) + requeued;
        }
        console.log(`dive ${d.dive}: ${list.length} recordings, ${ids.length} observations linked`);
    }
    console.log(`\n${apply ? 'Applied' : 'Dry run (add --apply to keep it)'} -- ${name}:`, totals);
    await db.sequelize.close();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
