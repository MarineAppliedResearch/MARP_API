/**
 * Moves annotation into the cruise its dives belong to (#408).
 *
 * A survey annotated before it was split into two cruises has all its sessions in the one
 * project that existed then. CAMPA 2026's June dives (1-60) were annotated from August to
 * November in the project that later became CAMPA 2026-B, the September cruise (dives
 * 61-87), and CAMPA 2026-A was added on 2026-12-23. A session is linked to a survey line
 * only within its own project, so none of that work reached 2026-A's reports.
 *
 * A session moves when its dive is one of the destination's dives and not one of its own
 * project's -- so a dive number both cruises use is never moved. Its observations move with
 * it where they name the project; most annotation leaves theirs empty, which is kept. The
 * destination's sessions are then linked to its lines, and the moved records timed by their
 * videos' clocks -- on every run, so a run stopped partway is finished by the next.
 *
 * Usage (from the repository root):
 *   node scripts/move-sessions-to-cruise.js "CAMPA 2026-B" "CAMPA 2026-A"           what it would move
 *   node scripts/move-sessions-to-cruise.js "CAMPA 2026-B" "CAMPA 2026-A" --apply
 *
 * Re-runnable: a second run finds nothing to move.
 *
 * @fileoverview Move sessions to the cruise their dives belong to.
 * @module scripts/move-sessions-to-cruise
 */

'use strict';

require('dotenv').config();

const db = require('../model');
const positional = require('../service/positional.service');
const videoClock = require('../service/video-clock.service');

const { QueryTypes } = db.Sequelize;
const q = (sql, replacements, transaction) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

/** The project by its exact name, or a refusal naming it. */
async function projectNamed(name) {
    const rows = await q('SELECT project_id AS id, name FROM projects WHERE name = :name', { name });
    if (rows.length !== 1) throw new Error(`${rows.length ? 'More than one' : 'No'} project is named "${name}".`);
    return rows[0];
}

/** The sessions in `from` whose dive is one of `to`'s and not one of `from`'s. */
const MOVABLE = `SELECT s.session_id FROM sessions s
                  WHERE s.project_id = :from
                    AND s.dive IN (SELECT dive_number::text FROM dives WHERE project_id = :to)
                    AND s.dive NOT IN (SELECT dive_number::text FROM dives WHERE project_id = :from)`;

async function main() {
    const [fromName, toName] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const apply = process.argv.includes('--apply');
    if (!fromName || !toName) throw new Error('Name the project to move from and the one to move to.');
    const from = await projectNamed(fromName);
    const to = await projectNamed(toName);
    const ids = { from: from.id, to: to.id };

    const summary = await q(`SELECT s.type, s.is_automated AS model, count(DISTINCT s.session_id)::int AS sessions, count(o.observation_id)::int AS records
                               FROM sessions s LEFT JOIN observations o ON o.session_id = s.session_id
                              WHERE s.session_id IN (${MOVABLE}) GROUP BY 1, 2 ORDER BY 1, 2`, ids);
    console.log(`From ${from.name} to ${to.name}:`);
    console.table(summary);
    if (!apply) { console.log(summary.length ? 'Nothing changed. --apply to move them.' : 'Nothing to move.'); return; }
    if (summary.length) await move(ids, to);
    else console.log('Nothing to move.');
    // Every run, so a run stopped partway is finished by the next one.
    await timeUntimed(to);
}

/** Move the sessions, then link the destination's sessions to its lines. */
async function move(ids, to) {
    const moved = await db.sequelize.transaction(async (t) => {
        const sessions = (await q(MOVABLE, ids, t)).map((r) => r.session_id);
        await db.sequelize.query('UPDATE observations SET project_id = :to WHERE session_id IN (:sessions) AND project_id = :from',
            { replacements: { ...ids, sessions }, transaction: t });
        await db.sequelize.query('UPDATE sessions SET project_id = :to, transect_id = NULL WHERE session_id IN (:sessions)',
            { replacements: { ...ids, sessions }, transaction: t });
        return sessions;
    });
    await positional.linkSessions(to.id);
    const [linked] = await q('SELECT count(*) FILTER (WHERE transect_id IS NOT NULL)::int AS linked, count(*)::int AS n FROM sessions WHERE session_id IN (:moved)', { moved });
    console.log(`Moved ${moved.length} sessions; ${linked.linked} of them are on a line of ${to.name}.`);
}

/** Time the destination's untimed records by their videos' clocks, under the name each clock is kept by. */
async function timeUntimed(to) {
    const sameName = videoClock.sameName;
    // Records saved with a stream link take their session's video first, lines or not.
    const sessionIds = (await q('SELECT session_id FROM sessions WHERE project_id = :to', { to: to.id })).map((r) => r.session_id);
    const named = await videoClock.nameStreamLinks({ sessionIds });
    if (named.length) console.log(`Records saved with a stream link given their session's video: ${named.length} video(s).`);
    const videos = await q(`SELECT DISTINCT v.video_source AS name FROM videos v
                             WHERE v.recorded_start IS NOT NULL AND ${sameName('v.video_source')} IN
                                   (SELECT ${sameName('o.video_source')} FROM observations o JOIN sessions s ON s.session_id = o.session_id
                                     WHERE s.project_id = :to AND o.observed_at IS NULL)`, { to: to.id });
    let timed = 0;
    for (const [i, { name }] of videos.entries()) {
        timed += await videoClock.retime(name);
        if ((i + 1) % 25 === 0) console.log(`  ${i + 1} of ${videos.length} videos, ${timed} records timed`);
    }
    console.log(`Timed ${timed} records by the clocks of ${videos.length} videos.`);
}

main()
    .catch((error) => { console.error(error.message); process.exitCode = 1; })
    .finally(() => db.sequelize.close());
