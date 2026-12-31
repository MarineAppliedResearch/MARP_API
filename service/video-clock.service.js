/**
 * A video's clock: when its recording started, and the moment each observation in it was seen (#76).
 *
 * Settled with Isaac on 2026-11-09 (MARP_API#76):
 *
 * - **The clock belongs to the video file.** A session spans several files and a file can
 *   sit in several sessions, so a session-wide sync is wrong for all but one of its files.
 * - **A clock is set only when somebody sets it**: when a run is queued, by reading the
 *   clock burnt into a frame, or by typing it. The time in the file name
 *   (`20210614_164041_Fwd.mp4` -> 2021-06-14 16:40:41 UTC) is *offered* as the suggestion,
 *   never applied on its own. A video with no clock keeps video-position times, and says so.
 *   One exception, approved for #405: finding a dive's recordings applies the name's time to a
 *   camera recording that has no clock, as set by whoever processed the dive or pressed Find.
 *   It never replaces a clock.
 * - **Setting it corrects every observation in that video**, in every session: `observed_at`
 *   becomes start + position, and the clock time (`actualPosition`, and `tc`, `frame`,
 *   `etc` where they still follow from it) becomes the time of day of that moment. Positions
 *   in the video are never touched. A value something else wrote -- one the derivation does
 *   not reproduce -- is left exactly as found, the rule the session resync already keeps.
 *
 * File-name times are taken as UTC (Isaac: "usually set at UTC").
 *
 * @fileoverview Reading, suggesting and setting a video's clock.
 * @author Isaac Travers
 * @module service/video-clock
 */

'use strict';

const db = require('../model');
const logger = require('../logger/api.logger');
const { guardDataIntegrity } = require('../db/data-integrity');
const { parseTimeSpan, formatTimeSpan, deriveTc, deriveFrame, shiftTruncated, classifyRow } = require('../db/timecode');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const jellyfinRepository = require('../repository/jellyfin.repository');
const { MEDIA_CLIENT_IDENTITY } = require('../config/gpu-orchestration');

const { QueryTypes } = db.Sequelize;

/** How a start was learned. */
const START_SOURCES = ['file-name', 'entered', 'synced'];

/** Milliseconds in a day. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYYMMDD_HHMMSS` anywhere in a file name, not run into other digits. */
const NAME_TIME = /(?:^|[^0-9])((?:19|20)\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?![0-9])/;

/**
 * A video's name as matched, as SQL over `expr`: case, a space for an underscore, and a video
 * extension do not count. Annotation GUI builds wrote '20240730_190910 Fwd.mp4' for the file
 * '20240730_190910_Fwd.mp4', and some wrote '20260601_190053_Fwd' with no extension (#408).
 * The same text as the index `observations_video_name` is built on, so it is used.
 */
const sameName = (expr) => `regexp_replace(lower(replace(${expr}, ' ', '_')), '\\.(mp4|mov|m4v|mkv|avi|mts)$', '')`;

const invalid = (message) => new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);

/**
 * The recording start a file name states, as UTC, or null when it states none.
 *
 * A name whose digits are not a real moment -- month 13, 25 o'clock -- states none, rather
 * than one `Date` quietly rolls over into the next month.
 *
 * @param {string} name - A file name such as `20210614_164041_Fwd.mp4`.
 * @returns {Date|null}
 */
function startFromName(name) {
    const match = NAME_TIME.exec(String(name || ''));
    if (!match) return null;
    const [, y, mo, d, h, mi, s] = match.map(Number);
    const at = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    const real = at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d
        && at.getUTCHours() === h && at.getUTCMinutes() === mi && at.getUTCSeconds() === s;
    return real ? at : null;
}

/**
 * A camera recording's file name: its start, then its camera (`20300102_160000_Fwd.mp4`), or the
 * older cruises' survey, dive and line ahead of the same (`CIAP2014B_Dive23_Line1730_20140611_171819_Fwd.mp4`).
 * Clips cut from a recording carry other words around the stamp and are not recordings.
 */
const RECORDING_NAME = /^(?:[A-Za-z0-9-]+_Dive\d+_Line\d+_)?\d{8}_\d{6}_[A-Za-z]+\.[A-Za-z0-9]+$/i;

/** Whether a file name is a camera recording's, by {@link RECORDING_NAME}. */
const isRecordingName = (name) => RECORDING_NAME.test(String(name || ''));

/** Milliseconds into its UTC day. */
const msOfDay = (date) => ((date.getTime() % DAY_MS) + DAY_MS) % DAY_MS;

/**
 * The clock-derived columns for one observation at `mediaMs` into a video started at `start`.
 *
 * `actualPosition` keeps the record's shape -- a time of day, which counts past 24 hours as
 * `1.hh:mm:ss` when a video runs over midnight, as the annotation GUI writes it -- and
 * `observed_at` carries the date.
 *
 * @param {Date} start - The video's recorded start.
 * @param {number} mediaMs - Position in the video.
 * @returns {{actualMs: number, observedAt: Date}}
 */
function clockAt(start, mediaMs) {
    return { actualMs: msOfDay(start) + mediaMs, observedAt: new Date(start.getTime() + mediaMs) };
}

class VideoClockService {
    /**
     * Name the video: the file name observations record, from a Jellyfin item when that is
     * what the caller has. The same derivation a run uses, so they cannot disagree.
     *
     * @async
     * @param {{videoSource?: string, jellyfinItemId?: string}} video
     * @returns {Promise<{videoSource: string, jellyfinItemId: (string|null)}>}
     */
    async resolve({ videoSource, jellyfinItemId } = {}) {
        const source = typeof videoSource === 'string' ? videoSource.trim() : '';
        const item = typeof jellyfinItemId === 'string' ? jellyfinItemId.trim() : '';
        if (!source && !item) throw invalid('Name the video: video_source or jellyfin_item_id.');
        if (source) return { videoSource: source, jellyfinItemId: item || null };

        const found = await jellyfinRepository.getItem(item, MEDIA_CLIENT_IDENTITY);
        if (!found) throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `Jellyfin has no item ${item}.`);
        const name = String(found.path || '').replace(/\\/g, '/').split('/').pop() || found.name || '';
        if (!name) throw invalid(`Jellyfin item ${item} has neither a path nor a name.`);
        return { videoSource: name, jellyfinItemId: item };
    }

    /**
     * What is known about a video's clock, and what its name suggests.
     *
     * @async
     * @param {string} videoSource
     * @returns {Promise<Object>} `{ video_source, recorded_start, start_source, start_set_by,
     *   start_set_at, suggested_start }`, the clock fields null when none is set.
     */
    async describe(videoSource) {
        const video = await db.videos.findOne({ where: { video_source: videoSource } });
        const suggested = startFromName(videoSource);
        return {
            video_source: videoSource,
            recorded_start: video && video.recorded_start ? video.recorded_start.toISOString() : null,
            start_source: video ? video.start_source : null,
            start_set_by: video ? video.start_set_by : null,
            start_set_at: video && video.start_set_at ? video.start_set_at.toISOString() : null,
            suggested_start: suggested ? suggested.toISOString() : null,
        };
    }

    /**
     * The start a video's clock is set to, or null. What a run's results are timed by.
     *
     * @async
     * @param {string} videoSource
     * @param {Object} [transaction]
     * @returns {Promise<Date|null>}
     */
    async startOf(videoSource, transaction) {
        if (!videoSource) return null;
        const video = await db.videos.findOne({ where: { video_source: videoSource }, transaction });
        if (video) return video.recorded_start ? new Date(video.recorded_start) : null;
        // Named another way -- no extension, a space for an underscore: the clocked file it names.
        const [alike] = await db.sequelize.query(
            `SELECT recorded_start FROM videos WHERE recorded_start IS NOT NULL AND ${sameName('video_source')} = ${sameName(':videoSource')}
              ORDER BY id LIMIT 1`,
            { replacements: { videoSource }, type: QueryTypes.SELECT, transaction }
        );
        return alike ? new Date(alike.recorded_start) : null;
    }

    /**
     * When an observation at `mediaPosition` in a video was seen, by its clock, or null when
     * the video has none or the position does not parse. For a writer that has the row but
     * not the moment -- the annotation GUI's create (#76).
     *
     * @async
     * @param {string|null} videoSource
     * @param {string|null} mediaPosition - `.NET TimeSpan` text.
     * @param {Object} [transaction]
     * @returns {Promise<Date|null>}
     */
    async observedAtFor(videoSource, mediaPosition, transaction) {
        const mediaMs = parseTimeSpan(mediaPosition);
        if (mediaMs === null) return null;
        const start = await this.startOf(videoSource, transaction);
        return start ? clockAt(start, mediaMs).observedAt : null;
    }

    /**
     * Set a video's clock and correct every observation in it.
     *
     * `start` is when the recording started. A reading off the picture is given instead as
     * `clock` -- the date and time the burnt-in clock shows -- and `atMediaPosition`, the
     * position of that frame, and the start is worked out from the two.
     *
     * @async
     * @param {Object} request
     * @param {string} [request.videoSource] - The file, as observations name it.
     * @param {string} [request.jellyfinItemId] - Or the Jellyfin item.
     * @param {string} [request.start] - ISO date and time the recording started, UTC.
     * @param {string} [request.clock] - ISO date and time read off a frame, UTC.
     * @param {string} [request.atMediaPosition] - That frame's position, `hh:mm:ss.fff`.
     * @param {string} request.source - `file-name`, `entered` or `synced`.
     * @param {number|null} [request.userId] - Who set it.
     * @returns {Promise<Object>} The clock as now set, and what changed.
     */
    async setClock(request = {}) {
        const { videoSource, jellyfinItemId } = await this.resolve(request);
        if (!START_SOURCES.includes(request.source)) {
            throw invalid(`source must be one of ${START_SOURCES.join(', ')}.`);
        }

        let start;
        if (request.start !== undefined && request.start !== null) {
            start = new Date(request.start);
            if (Number.isNaN(start.getTime())) throw invalid('start must be an ISO date and time.');
        } else {
            const clock = new Date(request.clock);
            const at = parseTimeSpan(request.atMediaPosition);
            if (Number.isNaN(clock.getTime()) || at === null) {
                throw invalid('Give start, or clock with at_media_position.');
            }
            start = new Date(clock.getTime() - at);
        }

        // Repeatable read, so the guard's before and after counts come from one snapshot: at
        // read committed, an observation somebody else deleted meanwhile read as this losing
        // one, and the clock was refused.
        const transaction = await db.sequelize.transaction({
            isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
        });
        try {
            const counts = await guardDataIntegrity({
                sequelize: db.sequelize,
                transaction,
                tables: ['observations', 'videos'],
                label: 'video clock',
                work: async () => {
                    const [video] = await db.videos.findOrCreate({
                        where: { video_source: videoSource },
                        defaults: { video_source: videoSource },
                        transaction,
                    });
                    await video.update({
                        jellyfin_item_id: jellyfinItemId || video.jellyfin_item_id,
                        recorded_start: start,
                        start_source: request.source,
                        start_set_by: request.userId ?? null,
                        start_set_at: new Date(),
                        updated_at: new Date(),
                    }, { transaction });
                    return this.applyClock(videoSource, start, transaction);
                },
            });
            await transaction.commit();
            logger.info(`video clock: ${videoSource} starts ${start.toISOString()} (${request.source}) -- `
                + `${counts.observations} observation(s) timed, ${counts.unreadable} left alone`);
            return { ...(await this.describe(videoSource)), ...counts };
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    }

    /**
     * Time a clocked video's observations that have no moment yet -- ones written, or found to
     * name it, after its clock was set. Nothing happens when the video has no clock or every
     * observation in it is timed. Finding a dive's recordings calls it for each one MARP already
     * had, so annotation never has to be timed by hand (#408).
     *
     * @async
     * @param {string} videoSource
     * @returns {Promise<number>} How many observations were timed.
     */
    async retime(videoSource) {
        const video = await db.videos.findOne({ where: { video_source: videoSource } });
        if (!video || !video.recorded_start) return 0;
        const [{ n }] = await db.sequelize.query(
            `SELECT count(*)::int AS n FROM observations WHERE observed_at IS NULL AND ${sameName('video_source')} = ${sameName(':videoSource')}`,
            { replacements: { videoSource }, type: QueryTypes.SELECT }
        );
        if (!n) return 0;
        const transaction = await db.sequelize.transaction({
            isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
        });
        try {
            const counts = await guardDataIntegrity({
                sequelize: db.sequelize,
                transaction,
                tables: ['observations', 'videos'],
                label: 'video clock',
                work: () => this.applyClock(videoSource, new Date(video.recorded_start), transaction),
            });
            await transaction.commit();
            logger.info(`video clock: ${videoSource} -- ${n} untimed observation(s) found, ${counts.observations} timed`);
            return n;
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    }

    /**
     * Give untimed observations saved with a streaming link, not a file name, the video their
     * session's other observations name -- when those name exactly one. Some annotation GUI
     * builds saved the Jellyfin stream URL, sometimes with no item in it, so nothing else names
     * the file. Checked on CAMPA 2026-A: the session's clock and each record's position gave the
     * time the GUI saved with it, for all 261 (#408). Sessions on two videos are left alone.
     *
     * @async
     * @param {{diveId?: number, sessionIds?: number[]}} [options] - Only sessions on this dive's lines, or
     *   these sessions; the whole database when neither is given.
     * @returns {Promise<string[]>} The videos observations were given.
     */
    async nameStreamLinks({ diveId, sessionIds } = {}) {
        // A stream link: a URL, or the bare 'stream?static=true&...' some builds wrote.
        const link = (expr) => `${expr} ~* '^(https?://|stream[?])'`;
        let onDive = '';
        if (diveId) onDive = 'AND session_id IN (SELECT se.session_id FROM sessions se JOIN transects t ON t.id = se.transect_id WHERE t.dive_id = :diveId)';
        else if (sessionIds) onDive = sessionIds.length ? 'AND session_id IN (:sessionIds)' : 'AND false';
        const sessionVideo = `SELECT session_id, min(video_source) AS name FROM observations
             WHERE coalesce(video_source, '') <> '' AND NOT ${link('video_source')} ${onDive}
             GROUP BY session_id HAVING count(DISTINCT ${sameName('video_source')}) = 1`;
        const from = `FROM (${sessionVideo}) v WHERE o.session_id = v.session_id AND o.observed_at IS NULL AND ${link('o.video_source')}`;
        const [{ n }] = await db.sequelize.query(`SELECT count(*)::int AS n FROM observations o, (${sessionVideo}) v
            WHERE o.session_id = v.session_id AND o.observed_at IS NULL AND ${link('o.video_source')}`,
        { replacements: { diveId, sessionIds }, type: QueryTypes.SELECT });
        if (!n) return [];
        const transaction = await db.sequelize.transaction({
            isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
        });
        try {
            let names = [];
            await guardDataIntegrity({
                sequelize: db.sequelize,
                transaction,
                tables: ['observations'],
                label: 'video names',
                work: async () => {
                    const rows = await db.sequelize.query(`UPDATE observations o SET video_source = v.name, "updatedAt" = now() ${from}
                        RETURNING o.video_source AS name`, { replacements: { diveId, sessionIds }, type: QueryTypes.SELECT, transaction });
                    names = [...new Set(rows.map((r) => r.name))];
                },
            });
            await transaction.commit();
            logger.info(`video clock: ${n} observation(s) saved with a stream link given their session's video (${names.length} video(s))`);
            return names;
        } catch (error) {
            await transaction.rollback();
            throw error;
        }
    }

    /**
     * Time every observation in one video by its clock.
     *
     * @async
     * @param {string} videoSource
     * @param {Date} start
     * @param {Object} transaction
     * @returns {Promise<{observations: number, unreadable: number, tcLeftAlone: number,
     *   frameLeftAlone: number}>}
     */
    async applyClock(videoSource, start, transaction) {
        const rows = await db.sequelize.query(
            `SELECT observation_id, "mediaPosition", "actualPosition", tc, frame, etc
               FROM observations
              -- The same video however it was typed (sameName).
              WHERE ${sameName('video_source')} = ${sameName(':videoSource')}
              ORDER BY observation_id FOR UPDATE`,
            { replacements: { videoSource }, type: QueryTypes.SELECT, transaction }
        );
        const counts = { observations: 0, unreadable: 0, tcLeftAlone: 0, frameLeftAlone: 0 };
        // Column by column, for one UPDATE: the busiest video holds about 2,800 observations.
        const set = { id: [], observedAt: [], actual: [], tc: [], frame: [], etc: [] };

        for (const row of rows) {
            const verdict = classifyRow(row);
            if (verdict.mediaMs === null || verdict.actualMs === null) {
                counts.unreadable += 1;
                continue;
            }
            const { actualMs, observedAt } = clockAt(start, verdict.mediaMs);
            const shiftMs = actualMs - verdict.actualMs;
            if (!verdict.tcDerivable) counts.tcLeftAlone += 1;
            if (!verdict.frameDerivable) counts.frameLeftAlone += 1;

            set.id.push(row.observation_id);
            set.observedAt.push(observedAt.toISOString());
            set.actual.push(formatTimeSpan(actualMs));
            set.tc.push(verdict.tcDerivable ? deriveTc(actualMs) : row.tc);
            set.frame.push(verdict.frameDerivable ? deriveFrame(actualMs) : (row.frame === null ? null : String(row.frame)));
            set.etc.push(shiftTruncated(row.etc, shiftMs));
            counts.observations += 1;
        }

        if (set.id.length) {
            await db.sequelize.query(
                `UPDATE observations o
                    SET observed_at = v.observed_at, "actualPosition" = v.actual, tc = v.tc, frame = v.frame, etc = v.etc
                   FROM unnest($1::int[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::text[])
                        AS v(id, observed_at, actual, tc, frame, etc)
                  WHERE o.observation_id = v.id`,
                { bind: [set.id, set.observedAt, set.actual, set.tc, set.frame, set.etc], transaction }
            );
        }
        return counts;
    }
}

module.exports = new VideoClockService();
module.exports.startFromName = startFromName;
module.exports.isRecordingName = isRecordingName;
module.exports.clockAt = clockAt;
module.exports.START_SOURCES = START_SOURCES;
module.exports.sameName = sameName;
