/**
 * What the Mosaic's video page draws: every observation in one video that the Mosaic's query
 * matches, and their keyframes a time window at a time (#181).
 *
 * Two reads, because of size. The busiest video holds 2,798 observations and 47,736
 * keyframes -- about 4 MB, too much to load at once on a phone. So the page loads the
 * observations once, each with the span its keyframes cover, which tells it which are on
 * screen when; and asks for keyframes around the playhead as it moves. Isaac, 2026-10-05
 * (A9).
 *
 * **Every time is in seconds, decided here**, by the rule `mosaic-video-context.service.js`
 * states: a GUI row's frame number counts at an assumed 25, a GPU row's at the video's nominal
 * rate (#231). The page never sees a frame number.
 *
 * @fileoverview The Mosaic video page's observations and windowed keyframes.
 * @module service/mosaic-video
 */

'use strict';

const { QueryTypes } = require('sequelize');

const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const mosaicRepository = require('../repository/mosaic.repository');
const { resolveVideo } = require('./mosaic-video-context.service');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { ASSUMED_FPS, parseTimeSpan } = require('../db/timecode');
const { HABITAT_SESSION_TYPE, derivedKeyframes } = require('../db/habitat-keyframes');
const { PROXY_PATH } = require('../middleware/jellyfin-proxy.middleware');

/** Observations one video's answer may hold: three times the busiest video today. */
const MAX_VIDEO_OBSERVATIONS = 10000;

/** Observations one window may name. */
const MAX_WINDOW_OBSERVATIONS = 2000;

/** The longest window, in seconds. */
const MAX_WINDOW_SECONDS = 600;

/**
 * A number to a fixed count of decimals.
 *
 * @param {number} value - The number.
 * @param {number} places - Decimals kept.
 * @returns {number}
 */
function round(value, places) {
    const scale = 10 ** places;
    return Math.round(value * scale) / scale;
}

/**
 * A 400 for a request that cannot be answered as asked.
 *
 * @param {string} message - Why.
 * @returns {ApiError}
 */
function invalid(message) {
    return new ApiError(400, ERROR_CODES.VALIDATION_ERROR, message);
}

/**
 * The video an observation is in, resolved, and its rate.
 *
 * @async
 * @param {string|null} source - `video_source`.
 * @returns {Promise<Object>} `{ video, nominal }`.
 */
async function videoOf(source) {
    const resolved = source ? await resolveVideo(source) : { itemId: null, reason: 'The observation records no video_source.' };
    const nominal = resolved.frameRate || ASSUMED_FPS;
    return {
        nominal,
        video: {
            video_source: source || null,
            jellyfin_item_id: resolved.itemId,
            unresolved_reason: resolved.itemId ? null : resolved.reason,
            frame_rate: resolved.itemId ? nominal : null,
        },
    };
}

/**
 * Every observation in the opened observation's video that the Mosaic's query matches.
 *
 * @async
 * @param {Object} body - `{ observation_id, filters }`.
 * @returns {Promise<Object>} `{ jellyfin_server, video, opened, observations, truncated }`.
 * @throws {ApiError} 400 for a malformed request, 404 for an observation that does not exist.
 */
async function videoObservations(body = {}) {
    const filters = body.filters == null ? {} : body.filters;
    if (typeof filters !== 'object' || Array.isArray(filters)) {
        throw invalid('filters must be the Mosaic\'s filters object.');
    }
    // Or a recording and a moment in it, with no observation: the Dive map opens the video at a
    // second, which need not be one anything was recorded at (#393).
    if (body.observation_id == null && body.video_source != null) return recordingObservations(body, filters);
    const id = body.observation_id;
    if (!Number.isInteger(id)) {
        throw invalid('observation_id must be an integer.');
    }

    const [opened] = await db.sequelize.query(
        'SELECT observation_id, video_source, session_id, "mediaPosition" AS media_position FROM observations WHERE observation_id = :id',
        { replacements: { id }, type: QueryTypes.SELECT }
    );
    if (!opened) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `Observation ${id} does not exist.`);
    }

    const ms = parseTimeSpan(opened.media_position);
    const { video, nominal } = await videoOf(opened.video_source);
    const answer = {
        jellyfin_server: jellyfinRepository.baseUrl ? PROXY_PATH : null,
        // The video server's own address, for opening a video there from the player (#418).
        jellyfin_web: jellyfinRepository.baseUrl ? String(jellyfinRepository.baseUrl).replace(/\/+$/, '') : null,
        video,
        opened: { observation_id: id, session_id: opened.session_id, moment_s: ms === null ? null : ms / 1000 },
        observations: [],
        unboxed: [],
        truncated: false,
    };
    if (!opened.video_source) {
        return answer;
    }

    let rows;
    try {
        const { sql, bind } = mosaicRepository.buildVideoObservationsQuery({
            filters, videoSource: opened.video_source, include: id, limit: MAX_VIDEO_OBSERVATIONS,
        });
        rows = await db.sequelize.query(sql, { bind, type: QueryTypes.SELECT });
    } catch (error) {
        if (error instanceof mosaicRepository.MosaicRequestError) {
            throw invalid(error.message);
        }
        throw error;
    }

    answer.truncated = rows.length > MAX_VIDEO_OBSERVATIONS;
    // GUI rows count at 25, GPU rows at the video's nominal rate (#231).
    answer.sessions = opened.video_source ? await sessionsInVideo(opened.video_source) : [];
    answer.habitat = await habitatStretches(
        await habitatSessionOf({ videoSource: opened.video_source, sessionId: opened.session_id }),
        opened.video_source, id, nominal);
    /* Opened on a habitat stretch, the picture leaves out every other habitat session in the
       video. Each covers the whole video, so drawn together they stacked one substrate box
       per session at every moment, while the timeline showed the opened one only. Fish,
       invertebrates and the rest are untouched. Isaac, 2026-11-23. */
    const drawn = answer.habitat
        ? rows.slice(0, MAX_VIDEO_OBSERVATIONS).filter((row) =>
            row.session_type !== HABITAT_SESSION_TYPE || row.session_id === answer.habitat.session_id)
        : rows.slice(0, MAX_VIDEO_OBSERVATIONS);
    answer.observations = drawn.map((row) => pageRow(row, nominal));
    const unboxed = await unboxedIn(filters, opened.video_source);
    answer.unboxed = unboxed.rows;
    answer.unboxed_truncated = unboxed.truncated;
    return answer;
}

/**
 * Every observation in a recording that the query matches, opened at a moment rather than at an
 * observation: `{ video_source, moment_s, filters }`. Answers as {@link videoObservations} does,
 * with `opened.observation_id` null and no habitat stretch to open on.
 */
async function recordingObservations(body, filters) {
    const source = body.video_source;
    if (typeof source !== 'string' || !source.trim() || source.length > 500) throw invalid('video_source must be a recording\'s file name.');
    const moment = body.moment_s == null ? 0 : Number(body.moment_s);
    if (!Number.isFinite(moment) || moment < 0) throw invalid('moment_s must be a number of seconds into the recording.');
    const { video, nominal } = await videoOf(source);
    const answer = {
        jellyfin_server: jellyfinRepository.baseUrl ? PROXY_PATH : null,
        // The video server's own address, for opening a video there from the player (#418).
        jellyfin_web: jellyfinRepository.baseUrl ? String(jellyfinRepository.baseUrl).replace(/\/+$/, '') : null,
        video,
        opened: { observation_id: null, session_id: null, moment_s: moment },
        observations: [],
        truncated: false,
        // With the ones the start screen is working in, which may have nothing here yet (#418).
        sessions: await sessionsWith(source, body.session_ids),
        habitat: null,
    };
    let rows;
    try {
        const { sql, bind } = mosaicRepository.buildVideoObservationsQuery({ filters, videoSource: source, include: null, limit: MAX_VIDEO_OBSERVATIONS });
        rows = await db.sequelize.query(sql, { bind, type: QueryTypes.SELECT });
    } catch (error) {
        if (error instanceof mosaicRepository.MosaicRequestError) throw invalid(error.message);
        throw error;
    }
    answer.truncated = rows.length > MAX_VIDEO_OBSERVATIONS;
    // A habitat session being worked in is the timeline's, empty or not (biologists' walkthrough,
    // 2026-12-30): a new one has no stretch yet, and the nearest stretch found somebody else's.
    const working = await workingHabitatSession(body.session_ids);
    answer.habitat = await habitatStretches(working ?? await habitatSessionOf({ videoSource: source, moment }), source, null, nominal);
    // As opened on an observation: the timeline's habitat session is the one drawn (2026-11-23).
    const kept = rows.slice(0, MAX_VIDEO_OBSERVATIONS).filter((row) => !answer.habitat
        || row.session_type !== HABITAT_SESSION_TYPE || row.session_id === answer.habitat.session_id);
    answer.observations = kept.map((row) => pageRow(row, nominal));
    const unboxed = await unboxedIn(filters, source);
    answer.unboxed = unboxed.rows;
    answer.unboxed_truncated = unboxed.truncated;
    return answer;
}

/**
 * One observation as the video page reads it.
 *
 * @param {Object} row - From `buildVideoObservationsQuery`.
 * @param {number} nominal - The video's nominal rate, which a GPU row's frames count at.
 * @returns {Object}
 */
function pageRow(row, nominal) {
    // Every row's frames count at the video's measured rate, a person's as a model's: the old
    // program stored the file's own frames, and MARP now does too (Isaac, 2026-12-29, #418).
    const rate = nominal;
    /* An annotated habitat stretch has no keyframes in the table and is drawn from the
       two worked out from its times (#287, A20 and A22). */
    if (Number(row.keyframe_rows) === 0) {
        const derived = derivedKeyframes({ ...row, mediaPosition: row.media_position });
        row.first_framenum = derived.length ? derived[0].framenum : null;
        row.last_framenum = derived.length ? derived[derived.length - 1].framenum : null;
        row.has_end = derived.some((k) => k.type === 'end');
    }
    return {
        observation_id: row.observation_id,
        species_id: row.species_id,
        comname: row.comname,
        obs_id: row.obs_id,
        count: row.count,
        session_id: row.session_id,
        version: row.version,
        // The scientific review, so the page can show and change it (#337).
        review_decision: row.review_decision || null,
        flag_reason: row.flag_reason || null,
        // Who found it, for the panel (#415): a model and its confidence, or the person.
        machine: Boolean(row.machine),
        confidence: row.confidence == null ? null : Number(row.confidence),
        model_name: row.model_name || null,
        recorded_by: row.recorded_by || null,
        session_type: row.session_type || null,
        ml_model_id: row.ml_model_id ?? null,
        start_s: Number(row.first_framenum) / rate,
        end_s: Number(row.last_framenum) / rate,
        // No `end` keyframe: still being made, so the page draws its last box forward
        // and every window from its start onwards wants its keyframes (2026-10-14).
        open_ended: !row.has_end,
    };
}

/**
 * The observations in a video the query matches that have no box (#415), for the page's list
 * and timeline: each at its position in the video, never drawn on the picture.
 *
 * @async
 * @param {Object} filters - The Mosaic's filters.
 * @param {string} videoSource
 * @returns {Promise<{rows: Array<Object>, truncated: boolean}>}
 */
async function unboxedIn(filters, videoSource) {
    const { sql, bind } = mosaicRepository.buildUnboxedVideoObservationsQuery({ filters, videoSource, limit: MAX_VIDEO_OBSERVATIONS });
    const rows = await db.sequelize.query(sql, { bind, type: QueryTypes.SELECT });
    return {
        truncated: rows.length > MAX_VIDEO_OBSERVATIONS,
        rows: rows.slice(0, MAX_VIDEO_OBSERVATIONS).flatMap((row) => {
            const ms = parseTimeSpan(row.media_position);
            // With no position in the video there is nowhere to put it.
            if (ms === null) return [];
            return [{
                observation_id: row.observation_id,
                species_id: row.species_id,
                comname: row.comname,
                obs_id: row.obs_id,
                count: row.count,
                session_id: row.session_id,
                session_type: row.session_type,
                version: row.version,
                review_decision: row.review_decision || null,
                flag_reason: row.flag_reason || null,
                machine: Boolean(row.machine),
                confidence: row.confidence == null ? null : Number(row.confidence),
                model_name: row.model_name || null,
                recorded_by: row.recorded_by || null,
                ml_model_id: row.ml_model_id ?? null,
                start_s: ms / 1000,
                // With an ETC it is a stretch, drawn as one (biologists' walkthrough, 2026-12-30).
                end_s: endFromTimes(ms / 1000, row.tc, row.etc),
                boxed: false,
            }];
        }),
    };
}

/**
 * Where a record with a TC and an ETC ends in the video: its start plus the time between the two,
 * past midnight when the ETC is earlier in the day. Null without an ETC, or one not after the TC.
 *
 * @param {number} startS - Its start, in seconds into the video.
 * @param {string|null} tc - `HH:MM:SS`.
 * @param {string|null} etc - `HH:MM:SS`, or `d.HH:MM:SS` past midnight as the old program wrote it.
 * @returns {number|null}
 */
function endFromTimes(startS, tc, etc) {
    const secs = (text) => {
        const m = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(String(text || '').trim());
        return m ? Number(m[1] || 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
    };
    const a = secs(tc);
    const b = secs(etc);
    if (a === null || b === null || !Number.isFinite(startS)) return null;
    let span = b - a;
    if (span < 0) span += 86400;
    return span > 0 && span < 86400 ? startS + span : null;
}

/**
 * The habitat session among those handed over by the Session Viewer (#418), or null.
 *
 * @async
 * @param {Array<number>|undefined} ids - `session_ids`.
 * @returns {Promise<number|null>}
 */
async function workingHabitatSession(ids) {
    const list = Array.isArray(ids) ? ids.filter(Number.isInteger) : [];
    if (!list.length) return null;
    const [row] = await db.sequelize.query(
        // The first handed over, as the Session Viewer lists the ones being worked in.
        'SELECT session_id FROM sessions WHERE session_id IN (:ids) AND type = :type ORDER BY array_position(ARRAY[:ids]::int[], session_id) LIMIT 1',
        { replacements: { ids: list, type: HABITAT_SESSION_TYPE }, type: QueryTypes.SELECT }
    );
    return row ? row.session_id : null;
}

/**
 * Which habitat session the page's timeline shows (#287, #415): the opened observation's own,
 * when it is a habitat stretch; otherwise the habitat session of the same project, dive and line
 * in this video -- a fish or an invertebrate opened on a line still gets that line's habitat to
 * see and edit. Opened at a moment with no observation, the habitat session with a stretch
 * nearest that moment. Null when the video has none.
 *
 * @async
 * @param {Object} where - `{ videoSource, sessionId, moment }`.
 * @returns {Promise<number|null>}
 */
async function habitatSessionOf({ videoSource, sessionId, moment = null }) {
    if (!videoSource) return null;
    if (sessionId != null) {
        const [own] = await db.sequelize.query(
            'SELECT session_id, type, project_id, dive, line FROM sessions WHERE session_id = :id',
            { replacements: { id: sessionId }, type: QueryTypes.SELECT }
        );
        if (!own) return null;
        if (own.type === HABITAT_SESSION_TYPE) return own.session_id;
        if (own.dive == null && own.line == null) return null;
        // The line's, with the most stretches in this video should there be two.
        const [line] = await db.sequelize.query(
            `SELECT s.session_id FROM sessions s JOIN observations o ON o.session_id = s.session_id
              WHERE s.type = :type AND o.video_source = :videoSource
                AND s.project_id IS NOT DISTINCT FROM :project AND s.dive IS NOT DISTINCT FROM :dive
                AND s.line IS NOT DISTINCT FROM :line
              GROUP BY s.session_id ORDER BY count(*) DESC, s.session_id LIMIT 1`,
            { replacements: { type: HABITAT_SESSION_TYPE, videoSource, project: own.project_id, dive: own.dive, line: own.line }, type: QueryTypes.SELECT }
        );
        return line ? line.session_id : null;
    }
    // No observation opened: the stretches nearest the moment say which line it is.
    const rows = await db.sequelize.query(
        `SELECT s.session_id, o."mediaPosition" AS media_position FROM sessions s
           JOIN observations o ON o.session_id = s.session_id
          WHERE s.type = :type AND o.video_source = :videoSource`,
        { replacements: { type: HABITAT_SESSION_TYPE, videoSource }, type: QueryTypes.SELECT }
    );
    let best = null;
    for (const row of rows) {
        const ms = parseTimeSpan(row.media_position);
        if (ms === null) continue;
        const gap = Math.abs(ms / 1000 - (Number(moment) || 0));
        if (!best || gap < best.gap) best = { gap, sessionId: row.session_id };
    }
    return best ? best.sessionId : null;
}

/**
 * Every stretch of a habitat session in this video, for the page's habitat timeline (#287, A1
 * and A2): the whole session, whatever the Mosaic is filtered to, so the strip always shows every
 * stretch and what has been reviewed. Null when there is no habitat session to show.
 *
 * @async
 * @param {number|null} sessionId - From {@link habitatSessionOf}.
 * @param {string} videoSource
 * @param {number|null} include - The opened observation, if any.
 * @param {number} nominal - The video's nominal rate.
 * @returns {Promise<Object|null>} `{ session_id, stretches }`, in the page's row shape.
 */
async function habitatStretches(sessionId, videoSource, include, nominal) {
    if (sessionId == null) return null;
    const { sql, bind } = mosaicRepository.buildVideoObservationsQuery({
        filters: { session: [sessionId] }, videoSource, include, limit: MAX_VIDEO_OBSERVATIONS,
    });
    const rows = await db.sequelize.query(sql, { bind, type: QueryTypes.SELECT });
    return {
        session_id: sessionId,
        stretches: rows.slice(0, MAX_VIDEO_OBSERVATIONS).map((row) => pageRow(row, nominal)),
        truncated: rows.length > MAX_VIDEO_OBSERVATIONS,
    };
}

/**
 * The keyframes of the named observations within a time window, plus each track's nearest
 * keyframe either side of it, so a box crossing the window's edge interpolates across it.
 *
 * @async
 * @param {Object} body - `{ observation_ids, from_s, to_s }`.
 * @returns {Promise<Object>} `{ frame_rate, keyframes }`, ascending by observation, subset, time.
 * @throws {ApiError} 400 for a malformed request, or observations from more than one video.
 */
async function videoKeyframes(body = {}) {
    const ids = body.observation_ids;
    const from = body.from_s;
    const to = body.to_s;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((value) => !Number.isInteger(value))) {
        throw invalid('observation_ids must be a non-empty array of integers.');
    }
    if (ids.length > MAX_WINDOW_OBSERVATIONS) {
        throw invalid(`At most ${MAX_WINDOW_OBSERVATIONS} observations per window.`);
    }
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
        throw invalid('from_s and to_s must be numbers with from_s at or before to_s.');
    }
    if (to - from > MAX_WINDOW_SECONDS) {
        throw invalid(`A window is at most ${MAX_WINDOW_SECONDS} seconds.`);
    }

    const rows = await db.sequelize.query(
        'SELECT observation_id, video_source, (gpu_job_id IS NOT NULL) AS machine FROM observations WHERE observation_id IN (:ids)',
        { replacements: { ids }, type: QueryTypes.SELECT }
    );
    const sources = new Set(rows.map((row) => row.video_source));
    if (sources.size > 1) {
        throw invalid('A window is one video\'s: these observations are in more than one.');
    }
    if (rows.length === 0) {
        return { frame_rate: null, keyframes: [] };
    }

    const { nominal, video } = await videoOf([...sources][0]);
    const rateOf = new Map(rows.map((row) => [row.observation_id, nominal]));

    // The window in each row's own frame numbers.
    const windowIds = [];
    const lows = [];
    const highs = [];
    for (const row of rows) {
        const rate = rateOf.get(row.observation_id);
        windowIds.push(row.observation_id);
        lows.push(Math.floor(from * rate));
        highs.push(Math.ceil(to * rate));
    }

    const stored = await db.sequelize.query(
        `WITH w(observation_id, lo, hi) AS (SELECT * FROM unnest($1::int[], $2::int[], $3::int[]))
         SELECT k.keyframe_id, k.observation_id, k.subset, k.type, k.framenum, k.x, k.y, k.width, k.height
           FROM keyframes k JOIN w USING (observation_id)
          WHERE k.framenum BETWEEN w.lo AND w.hi
         UNION
         SELECT * FROM (
             SELECT DISTINCT ON (k.observation_id, k.subset)
                    k.keyframe_id, k.observation_id, k.subset, k.type, k.framenum, k.x, k.y, k.width, k.height
               FROM keyframes k JOIN w USING (observation_id)
              WHERE k.framenum < w.lo
              ORDER BY k.observation_id, k.subset, k.framenum DESC) before_window
         UNION
         SELECT * FROM (
             SELECT DISTINCT ON (k.observation_id, k.subset)
                    k.keyframe_id, k.observation_id, k.subset, k.type, k.framenum, k.x, k.y, k.width, k.height
               FROM keyframes k JOIN w USING (observation_id)
              WHERE k.framenum > w.hi
              ORDER BY k.observation_id, k.subset, k.framenum ASC) after_window`,
        { bind: [windowIds, lows, highs], type: QueryTypes.SELECT }
    );

    /* An annotated habitat stretch has its start and end keyframe worked out from its times
       (#287, A20 and A22). Both are sent: two boxes are the whole track, so they are what
       interpolates across any window. They have no `keyframe_id`: nothing is stored to edit. */
    const withStored = new Set(stored.map((k) => k.observation_id));
    const bare = ids.filter((obsId) => !withStored.has(obsId));
    const keyframes = stored;
    if (bare.length) {
        const habitat = await db.sequelize.query(
            `SELECT o.observation_id, o.comname, o."mediaPosition", o.tc, o.etc
               FROM observations o JOIN sessions s ON s.session_id = o.session_id
              WHERE o.observation_id IN (:bare) AND s.type = :type
                AND NOT EXISTS (SELECT 1 FROM keyframes k WHERE k.observation_id = o.observation_id)`,
            { replacements: { bare, type: HABITAT_SESSION_TYPE }, type: QueryTypes.SELECT }
        );
        for (const row of habitat) {
            for (const k of derivedKeyframes(row)) keyframes.push({ keyframe_id: null, ...k });
        }
    }

    return {
        frame_rate: video.frame_rate,
        keyframes: keyframes
            // Rounded: a 60-second window of the busiest video is 2,800 keyframes, and
            // a box to 0.0001 of the picture is a fifth of a pixel at 1080p, a time to
            // 0.1 ms is a four-hundredth of a frame.
            .map((row) => ({
                keyframe_id: row.keyframe_id,
                observation_id: row.observation_id,
                subset: row.subset,
                type: row.type,
                t: round(Number(row.framenum) / rateOf.get(row.observation_id), 4),
                x: round(Number(row.x), 4),
                y: round(Number(row.y), 4),
                width: round(Number(row.width), 4),
                height: round(Number(row.height), 4),
                // Worked out from a habitat stretch's times, not stored: shown, never edited.
                ...(row.derived ? { derived: true } : {}),
            }))
            .sort((a, b) => a.observation_id - b.observation_id
                || String(a.subset).localeCompare(String(b.subset))
                || a.t - b.t),
    };
}

/**
 * The sessions with observations in a video: the ones a new observation may join (#181 A8).
 *
 * @async
 * @param {string} videoSource
 * @param {Object} [transaction]
 * @returns {Promise<Array<Object>>} `{ session_id, project_id, dive, line, type, observations, species_list, recorded_by, added_at, project_name }`.
 */
function sessionsInVideo(videoSource, transaction) {
    return db.sequelize.query(
        // The species list its type names, the same expression the Mosaic's rows carry, so a
        // new observation's species is searched where its correction would be.
        // Who did it and when it was added, for the page's list of sessions to show or hide (#415).
        `SELECT s.session_id, s.project_id, s.dive, s.line, s.type, count(*)::int AS observations,
                ${mosaicRepository.SPECIES_LIST_CASE} AS species_list,
                COALESCE(NULLIF(u.name, ''), u.username) AS recorded_by, s."createdAt" AS added_at,
                pr.name AS project_name
           FROM observations o JOIN sessions s ON s.session_id = o.session_id
           LEFT JOIN users u ON u.user_id = s.user_id
           LEFT JOIN projects pr ON pr.project_id = s.project_id
          WHERE o.video_source = :videoSource
          GROUP BY s.session_id, u.user_id, pr.project_id ORDER BY s.session_id`,
        { replacements: { videoSource }, type: QueryTypes.SELECT, transaction }
    );
}

/**
 * Sessions named by id, shaped as {@link sessionsInVideo} shapes them, with `observations`
 * counting only their rows in this video -- often none (#418).
 *
 * The start screen hands the video page the sessions a biologist is working in, and a new
 * line's sessions have nothing in the video yet; the old program let them join it all the same.
 *
 * @async
 * @param {Array<number>} ids
 * @param {string} videoSource
 * @param {Object} [transaction]
 * @returns {Promise<Array<Object>>}
 */
function sessionsNamed(ids, videoSource, transaction) {
    const wanted = [...new Set((ids || []).filter(Number.isInteger))];
    if (!wanted.length) return Promise.resolve([]);
    return db.sequelize.query(
        `SELECT s.session_id, s.project_id, s.dive, s.line, s.type,
                (SELECT count(*)::int FROM observations o
                  WHERE o.session_id = s.session_id AND o.video_source = :videoSource) AS observations,
                ${mosaicRepository.SPECIES_LIST_CASE} AS species_list,
                COALESCE(NULLIF(u.name, ''), u.username) AS recorded_by, s."createdAt" AS added_at,
                pr.name AS project_name
           FROM sessions s
           LEFT JOIN users u ON u.user_id = s.user_id
           LEFT JOIN projects pr ON pr.project_id = s.project_id
          WHERE s.session_id IN (:ids) ORDER BY s.session_id`,
        { replacements: { ids: wanted, videoSource: videoSource || '' }, type: QueryTypes.SELECT, transaction }
    );
}

/** The video's sessions, then any named ones it does not already list. */
async function sessionsWith(videoSource, ids, transaction) {
    const found = await sessionsInVideo(videoSource, transaction);
    const listed = new Set(found.map((row) => row.session_id));
    const named = (await sessionsNamed(ids, videoSource, transaction)).filter((row) => !listed.has(row.session_id));
    return [...found, ...named];
}

module.exports = {
    pageRow,
    endFromTimes,
    sessionsInVideo,
    sessionsNamed,
    videoObservations,
    videoKeyframes,
    MAX_VIDEO_OBSERVATIONS,
    MAX_WINDOW_OBSERVATIONS,
    MAX_WINDOW_SECONDS,
};
