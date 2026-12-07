/**
 * Renames observations that name their video by Jellyfin item id to the video's file name.
 *
 * Older annotation GUI builds saved a video played from Jellyfin as its item id:
 * `video_source` the bare id, `videoLocation` `jellyfin:item:<id>`. Item ids change when
 * items change on the server -- Isaac, 2026-12-07: "we don't want to run things by
 * jellyfin id, because those ids change" -- so these rows cannot be found by name, and a
 * dataset build stops at the first one (#381).
 *
 * Each id becomes a file name, extension included, the way current GUI builds and the GPU
 * ingest name a video:
 *
 *   - **Jellyfin still has the item**: the file name from its path -- or, where the same
 *     session already names that video in another spelling, that spelling.
 *   - **It does not**: the one other video the same session names, if Jellyfin has it. A
 *     session is one dive annotated once, so its id rows and its named rows are one video.
 *   - Otherwise it is left as it is and reported.
 *
 * Decided per session, because a dataset build compares names to keep a video's scenes in
 * one split, and one session spelling its video two ways leaked frames across them.
 *
 * Re-runnable, because older GUI builds are still writing ids. Every rename is recorded in
 * `video_source_renames` with both old values, and `--undo` puts them back.
 *
 * Usage (from the repository root):
 *   node scripts/name-videos-by-file.js            what it would rename
 *   node scripts/name-videos-by-file.js --apply
 *   node scripts/name-videos-by-file.js --undo
 *
 * @fileoverview Rename Jellyfin-id video references to file names.
 * @module scripts/name-videos-by-file
 */

'use strict';

require('dotenv').config();

const db = require('../model');
const jellyfin = require('../repository/jellyfin.repository');

const { QueryTypes } = db.Sequelize;

/** A bare Jellyfin item id, as older GUI builds saved one. */
const ITEM_ID = '^[0-9a-f]{32}$';

/**
 * The file name in a Jellyfin path, which uses forward slashes.
 *
 * @param {string} path - The item's path.
 * @returns {string} The last segment, or '' for none.
 */
function fileName(path) {
    return String(path || '').split(/[\\/]/).pop() || '';
}

/**
 * The same video however it was typed: case, spaces for underscores, and `.mp4` aside.
 *
 * @param {string} name - A video name.
 * @returns {string} The comparison key.
 */
function sameVideo(name) {
    return String(name || '').toLowerCase().replace(/\.mp4$/, '').replace(/ /g, '_');
}

/**
 * Decide each id's name, per session, asking Jellyfin. Reads only.
 *
 * **Per session, and in the session's own spelling.** A dataset build keeps a video's
 * scenes in one split by comparing names, so a session whose renamed rows said
 * `X_Fwd.mp4` while its other rows said `X_Fwd` became two videos and leaked frames
 * across splits. Where the session already names this video, that spelling is used.
 *
 * @async
 * @returns {Promise<Array<Object>>} `{ id, session, rows, name, how }`, `name` null where undecided.
 */
async function plan() {
    const pairs = await db.sequelize.query(
        `SELECT o.video_source AS id, o.session_id AS session, COUNT(*)::int AS rows,
                (SELECT array_agg(DISTINCT o2.video_source) FROM observations o2
                  WHERE o2.session_id = o.session_id AND o2.video_source !~ :pattern
                    AND btrim(coalesce(o2.video_source, '')) <> '') AS others
           FROM observations o
          WHERE o.video_source ~ :pattern
          GROUP BY o.video_source, o.session_id
          ORDER BY o.video_source, o.session_id`,
        { replacements: { pattern: ITEM_ID }, type: QueryTypes.SELECT }
    );

    const items = new Map();
    const decided = [];

    for (const { id, session, rows, others: named } of pairs) {
        const others = named || [];

        if (!items.has(id)) {
            let item = null;
            try {
                item = await jellyfin.getItem(id);
            } catch (error) {
                item = null;
            }
            items.set(id, item);
        }
        const item = items.get(id);

        if (item && fileName(item.path)) {
            const file = fileName(item.path);
            const own = others.filter((n) => sameVideo(n) === sameVideo(file));
            const name = own.length === 1 ? own[0] : file;
            decided.push({ id, session, rows, name, how: `Jellyfin item ${id} is ${item.path}${own.length === 1 ? `; session ${session} spells it ${own[0]}` : ''}` });
            continue;
        }

        // Gone from Jellyfin: the one other video this session names, if Jellyfin has it.
        if (others.length !== 1) {
            decided.push({ id, session, rows, name: null, how: `not in Jellyfin; session ${session} names ${others.length} other videos` });
            continue;
        }

        try {
            const match = await jellyfin.resolveVideoSource(others[0]);
            decided.push({ id, session, rows, name: others[0], how: `not in Jellyfin; session ${session} names ${others[0]}, which is ${match.item.path}` });
        } catch (error) {
            decided.push({ id, session, rows, name: null, how: `not in Jellyfin; session ${session} names ${others[0]}, which Jellyfin has no match for` });
        }
    }

    return decided;
}

/**
 * Rename, recording the old values first. One transaction.
 *
 * @async
 * @param {Array<Object>} decided - From {@link plan}; only those with a name are applied.
 * @returns {Promise<number>} Observations renamed.
 */
async function apply(decided) {
    return db.sequelize.transaction(async (transaction) => {
        let renamed = 0;

        for (const { id, session, name, how } of decided.filter((d) => d.name)) {
            await db.sequelize.query(
                `INSERT INTO video_source_renames (observation_id, old_video_source, old_video_location, new_name, how)
                 SELECT observation_id, video_source, "videoLocation", :name, :how
                   FROM observations WHERE video_source = :id AND session_id = :session`,
                { replacements: { id, session, name, how }, transaction }
            );
            const [, result] = await db.sequelize.query(
                `UPDATE observations SET video_source = :name, "videoLocation" = :name WHERE video_source = :id AND session_id = :session`,
                { replacements: { id, session, name }, transaction }
            );
            renamed += result.rowCount;
        }

        return renamed;
    });
}

/**
 * Put every recorded rename back, and empty the record.
 *
 * @async
 * @returns {Promise<number>} Observations restored.
 */
async function undo() {
    return db.sequelize.transaction(async (transaction) => {
        const [, result] = await db.sequelize.query(
            `UPDATE observations o
                SET video_source = r.old_video_source, "videoLocation" = r.old_video_location
               FROM video_source_renames r
              WHERE r.observation_id = o.observation_id`,
            { transaction }
        );
        await db.sequelize.query('DELETE FROM video_source_renames', { transaction });

        return result.rowCount;
    });
}

(async () => {
    const mode = process.argv.includes('--undo') ? 'undo' : process.argv.includes('--apply') ? 'apply' : 'dry';

    if (mode === 'undo') {
        console.log(`Restored ${await undo()} observations to their Jellyfin ids.`);
        process.exit(0);
    }

    const decided = await plan();

    for (const d of decided) {
        console.log(`${d.id}  ${String(d.session).padStart(5)}  ${String(d.rows).padStart(5)}  ${d.name || 'LEFT AS IT IS'}  (${d.how})`);
    }

    const named = decided.filter((d) => d.name);
    const rows = named.reduce((sum, d) => sum + d.rows, 0);
    console.log(`\n${named.length} of ${decided.length} id-session pairs named, ${rows} observations.`);

    if (mode === 'apply') {
        console.log(`Renamed ${await apply(decided)} observations.`);
    } else {
        console.log('Dry run. --apply to rename.');
    }

    process.exit(0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
