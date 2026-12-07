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
 *   - **Jellyfin still has the item**: the file name from its path.
 *   - **It does not**: the one other video the same session names, if every session using
 *     the id names exactly one, looked up in Jellyfin by name for its file name. A
 *     session is one dive annotated once, so its id rows and its named rows are one video.
 *   - Otherwise it is left as it is and reported.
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
 * Decide each id's file name, asking Jellyfin. Reads only.
 *
 * @async
 * @returns {Promise<Array<Object>>} `{ id, rows, name, how }`, `name` null where undecided.
 */
async function plan() {
    const ids = await db.sequelize.query(
        `SELECT o.video_source AS id, COUNT(*)::int AS rows,
                array_agg(DISTINCT o.session_id) AS sessions
           FROM observations o
          WHERE o.video_source ~ :pattern
          GROUP BY o.video_source
          ORDER BY o.video_source`,
        { replacements: { pattern: ITEM_ID }, type: QueryTypes.SELECT }
    );

    const decided = [];

    for (const { id, rows, sessions } of ids) {
        let item = null;
        try {
            item = await jellyfin.getItem(id);
        } catch (error) {
            item = null;
        }

        if (item && fileName(item.path)) {
            decided.push({ id, rows, name: fileName(item.path), how: `Jellyfin item ${id} is ${item.path}` });
            continue;
        }

        // Gone from Jellyfin: the one video its sessions name otherwise, if they agree.
        const named = await db.sequelize.query(
            `SELECT DISTINCT o.video_source AS name
               FROM observations o
              WHERE o.session_id IN (:sessions)
                AND o.video_source !~ :pattern
                AND btrim(coalesce(o.video_source, '')) <> ''`,
            { replacements: { sessions, pattern: ITEM_ID }, type: QueryTypes.SELECT }
        );

        if (named.length !== 1) {
            decided.push({ id, rows, name: null, how: `not in Jellyfin; its sessions name ${named.length} other videos` });
            continue;
        }

        try {
            const match = await jellyfin.resolveVideoSource(named[0].name);
            decided.push({
                id, rows, name: fileName(match.item.path),
                how: `not in Jellyfin; session ${sessions.join(',')} names ${named[0].name}, which is ${match.item.path}`,
            });
        } catch (error) {
            decided.push({ id, rows, name: null, how: `not in Jellyfin; its session names ${named[0].name}, which Jellyfin has no match for` });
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

        for (const { id, name, how } of decided.filter((d) => d.name)) {
            await db.sequelize.query(
                `INSERT INTO video_source_renames (observation_id, old_video_source, old_video_location, new_name, how)
                 SELECT observation_id, video_source, "videoLocation", :name, :how
                   FROM observations WHERE video_source = :id`,
                { replacements: { id, name, how }, transaction }
            );
            const [, result] = await db.sequelize.query(
                `UPDATE observations SET video_source = :name, "videoLocation" = :name WHERE video_source = :id`,
                { replacements: { id, name }, transaction }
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
        console.log(`${d.id}  ${String(d.rows).padStart(5)}  ${d.name || 'LEFT AS IT IS'}  (${d.how})`);
    }

    const named = decided.filter((d) => d.name);
    const rows = named.reduce((sum, d) => sum + d.rows, 0);
    console.log(`\n${named.length} of ${decided.length} ids named, ${rows} observations.`);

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
