/**
 * A session's highlights, cut from their videos and joined into one file.
 *
 * A highlight is an observation of the Highlight item: the annotation GUI's Start HL
 * records its TC, Stop HL its ETC. Exporting takes **every** highlight in the session,
 * cuts each from its Jellyfin video and joins them, in time order, into one MP4 -- all
 * decided on #396.
 *
 * **A fast cut, by decision.** Each clip is a stream copy (`-c copy`), so nothing is
 * re-encoded and a clip of minutes costs about what reading it costs. The price is that
 * a copy can only start on a keyframe, so a clip begins at the keyframe before its TC --
 * up to ten seconds early on the dive videos checked, whose keyframes are ten seconds
 * apart. It ends where it should. Audio is kept where the video has it; nothing else is.
 *
 * **Where a clip starts and ends.** `mediaPosition` is the TC's position in the video
 * and is never moved by a clock change; `tc`, `etc` and `actualPosition` are clock time.
 * So the end is the start plus the clock time from `actualPosition` to `etc` -- the same
 * arithmetic the GUI's Go-to-ETC uses (`FishWindow.etcMediaPosition`), including the day
 * added back to an ETC that crossed midnight before the day was kept (GUI #185).
 *
 * **The video is the media-server item the highlight was recorded in**, where the row
 * names one. Unlike the thumbnail extractor, which never trusts `jellyfin_item_id`
 * because inference writes it as opaque provenance, a highlight is only ever made by
 * the GUI's Start HL, which saves the item that was playing -- the most exact answer
 * there is. It is also the only one for a row whose `video_source` holds the item id
 * rather than a file name, which the GUI writes after reopening a session by its item
 * (seen while building this). Without an item, or when the item has gone, the video is
 * found by `video_source` through the extractor's exact-match rule, for its reason: a
 * weaker match is a clip of the wrong dive.
 *
 * Streams are opened one at a time, because the media server's few streams are shared
 * with the people watching it.
 *
 * **No stream URL may reach a log or an error message**: it carries the media server's
 * access token.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Exports a session's highlights as one video.
 * @author Isaac Travers
 * @module service/highlight-export
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const { ApiError, ERROR_CODES } = require('../middleware/error-contract.middleware');
const { parseTimeSpan } = require('../db/timecode');
const { FFMPEG_PATH, MIN_MATCH_SCORE } = require('../config/thumbnails');

/** The species item a highlight is recorded as. Matches the migration. */
const HIGHLIGHT_NAME = 'Highlight';

/**
 * How long one ffmpeg call may run. Far longer than the thumbnail extractor's two
 * minutes: a clip is copied whole from the media server, and a long one is a lot of
 * video to read.
 */
const CLIP_TIMEOUT_MS = 15 * 60 * 1000;

/** How the export names itself to the media server, beside the thumbnail extractor. */
const CLIENT_IDENTITY = { client: 'MARP API', device: 'Highlight Export' };

/** Half a day: an ETC further behind its TC than this crossed midnight. */
const HALF_DAY_MS = 12 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/**
 * Removes the media server's access token from anything before it is logged or sent.
 *
 * @param {*} text - Anything that might contain a stream URL.
 * @returns {string} The same text with the token replaced.
 */
function elideToken(text) {
    return String(text == null ? '' : text).replace(/api_key=[^&\s"']*/g, 'api_key=<elided>');
}

/**
 * The clip one highlight row asks for, or why it cannot be cut.
 *
 * @param {Object} row - An observations row.
 * @returns {{clip: ?Object, problem: ?string}} Exactly one of the two.
 */
function clipFor(row) {
    const label = `Highlight ${row.obsID != null ? row.obsID : row.observation_id}`;
    const start = parseTimeSpan(row.mediaPosition);
    const actual = parseTimeSpan(row.actualPosition);
    const etc = parseTimeSpan(row.etc);

    const videoSource = row.video_source ? String(row.video_source).trim() : '';
    const jellyfinItemId = row.jellyfin_item_id ? String(row.jellyfin_item_id).trim() : '';

    if (!videoSource && !jellyfinItemId) {
        return { problem: `${label} does not say which video it is in.` };
    }

    if (row.etc == null || String(row.etc).trim() === '') {
        return { problem: `${label} has no end time (ETC). Press Stop HL, or type one.` };
    }

    if (start === null || actual === null || etc === null) {
        return { problem: `${label} has a time that cannot be read (TC position ${row.mediaPosition}, ETC ${row.etc}).` };
    }

    let span = etc - actual;

    // Recorded before the day was kept, an ETC past midnight reads hours early.
    if (span < -HALF_DAY_MS) {
        span += DAY_MS;
    }

    if (span <= 0) {
        return { problem: `${label} ends (${row.etc}) before it starts.` };
    }

    return {
        clip: {
            observationId: row.observation_id,
            obsID: row.obsID,
            videoSource,
            jellyfinItemId,
            startMs: start,
            durationMs: span,
            // Its time code, for the exported file's name.
            tc: row.tc == null ? null : String(row.tc).trim(),
            observedAt: row.observed_at ? new Date(row.observed_at).getTime() : null,
        },
    };
}

/**
 * The clips a session's highlight rows ask for, in time order.
 *
 * Time order is the moment each was seen where the video's clock is set; otherwise
 * the video -- its item, else its name, which for this survey's cameras starts with
 * when it was recorded -- and then the position in it.
 *
 * @param {Array<Object>} rows - The session's highlight rows.
 * @returns {{clips: Array<Object>, problems: Array<string>}} Every row lands in one.
 */
function planClips(rows) {
    const clips = [];
    const problems = [];

    for (const row of rows) {
        const { clip, problem } = clipFor(row);

        if (clip) {
            clips.push(clip);
        } else {
            problems.push(problem);
        }
    }

    clips.sort((a, b) => {
        if (a.observedAt !== null && b.observedAt !== null && a.observedAt !== b.observedAt) {
            return a.observedAt - b.observedAt;
        }

        // By item first, so two highlights in one video stay in order even when one
        // of them records the item id where its file name belongs.
        const left = a.jellyfinItemId || a.videoSource;
        const right = b.jellyfinItemId || b.videoSource;

        if (left !== right) {
            return left < right ? -1 : 1;
        }

        return a.startMs - b.startMs;
    });

    return { clips, problems };
}

/**
 * Runs ffmpeg to completion, keeping the end of its output for an error.
 *
 * Kept on an object so a test can stand in for it.
 *
 * @param {Array<string>} args - Arguments.
 * @returns {Promise<{code: ?number, stderr: string, timedOut: boolean}>} The outcome.
 */
function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(FFMPEG_PATH, args, { windowsHide: true });
        let stderr = '';
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, CLIP_TIMEOUT_MS);

        // Only the tail is ever reported; do not hold a long copy's whole log.
        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });

        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stderr, timedOut });
        });
    });
}

/*
 * The exported video's file name (Isaac, 2026-12-30):
 * projectname_dive_line_TC-of-start-of-highlight_HIGHLIGHTVID.mp4. Underscores part the fields,
 * so anything else in a name that a file name cannot carry -- a space, a colon in the time
 * code -- becomes a hyphen: "CAMPA 2021", dive 126, line 2, from 23:35:28 is
 * CAMPA-2021_126_2_23-35-28_HIGHLIGHTVID.mp4. The time code is the first highlight's, in time
 * order, as the clips are joined.
 */
function exportName(projectName, session, firstClip) {
    const part = (value) => String(value ?? '').trim().replace(/[^A-Za-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
    const fields = [part(projectName) || 'project', part(session && session.dive) || 'dive', part(session && session.line) || 'line',
        part(String((firstClip && firstClip.tc) || '').replace(/(\d:\d{2}:\d{2})\.\d+$/, '$1')) || 'TC', 'HIGHLIGHTVID'];
    return `${fields.join('_')}.mp4`;
}

const internals = { runFfmpeg };

/**
 * Runs ffmpeg and turns a failure into a client-safe error.
 *
 * @async
 * @param {Array<string>} args - Arguments.
 * @param {string} what - What was being done, for the message.
 * @returns {Promise<void>} Resolves when ffmpeg succeeded.
 * @throws {ApiError} 503 when ffmpeg is not installed, 502 when it failed.
 */
async function ffmpeg(args, what) {
    let result;

    try {
        result = await internals.runFfmpeg(args);
    } catch (error) {
        throw new ApiError(503, ERROR_CODES.UPSTREAM_ERROR,
            `ffmpeg could not be run (${error.code || error.message}). It is needed to cut highlights: install it, or set FFMPEG_PATH.`);
    }

    if (result.code !== 0) {
        const tail = elideToken(result.stderr).split('\n').slice(-6).join('\n').trim();

        throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR, result.timedOut
            ? `Timed out ${what} after ${CLIP_TIMEOUT_MS / 60000} minutes.`
            : `ffmpeg failed ${what}: ${tail}`);
    }
}

/**
 * The media server's stream for a clip's video: its recorded item, else its file name.
 *
 * @async
 * @param {Object} clip - From {@link planClips}.
 * @returns {Promise<string>} The stream URL. Never logged.
 * @throws {ApiError} 502 when the media server cannot be asked, 404 when no video matches.
 */
async function streamFor(clip) {
    if (clip.jellyfinItemId) {
        let item = null;

        try {
            item = await jellyfinRepository.getItem(clip.jellyfinItemId, CLIENT_IDENTITY);
        } catch (error) {
            // Not asked is not "gone": say so rather than guess by name.
            if (!(error && error.status === 404)) {
                throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR,
                    `Could not ask the media server about item ${clip.jellyfinItemId}: ${elideToken(error.message)}`);
            }
        }

        if (item && item.id) {
            return jellyfinRepository.buildDirectStreamUrl(item.id, CLIENT_IDENTITY);
        }
    }

    const videoSource = clip.videoSource;

    if (!videoSource) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND,
            `The media server no longer has item ${clip.jellyfinItemId}, and the highlight names no file to look for instead.`);
    }

    let resolved;

    try {
        resolved = await jellyfinRepository.resolveVideoSource(videoSource, 1, CLIENT_IDENTITY);
    } catch (error) {
        throw new ApiError(502, ERROR_CODES.UPSTREAM_ERROR,
            `Could not ask the media server about ${videoSource}: ${elideToken(error.message)}`);
    }

    // Below the exact-match band is refused, not tried: a clip of the wrong dive.
    if (!resolved || !resolved.item || resolved.score < MIN_MATCH_SCORE) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND,
            `No video on the media server matches ${videoSource} exactly, so its highlights cannot be cut.`);
    }

    return jellyfinRepository.buildDirectStreamUrl(resolved.item.id, CLIENT_IDENTITY);
}

/**
 * Seconds as ffmpeg reads them.
 *
 * @param {number} ms - Milliseconds.
 * @returns {string} Seconds to the millisecond.
 */
const seconds = (ms) => (ms / 1000).toFixed(3);

/**
 * Cuts one clip by stream copy into `destination`.
 *
 * `-ss` before `-i` seeks the input, which a copy can only do to a keyframe -- the
 * fast cut. Video and any audio are kept; a camera's data tracks are not, since
 * MP4 refuses some of them.
 *
 * @async
 * @param {string} streamUrl - Where to read the video. Never logged.
 * @param {Object} clip - From {@link planClips}.
 * @param {string} destination - The MP4 to write.
 * @returns {Promise<void>} Resolves once written.
 */
async function cutClip(streamUrl, clip, destination) {
    await ffmpeg([
        '-hide_banner', '-nostdin', '-y',
        '-ss', seconds(clip.startMs),
        '-i', streamUrl,
        '-t', seconds(clip.durationMs),
        '-map', '0:v:0', '-map', '0:a?',
        '-c', 'copy',
        '-avoid_negative_ts', 'make_zero',
        '-f', 'mp4',
        destination,
    ], `cutting highlight ${clip.obsID != null ? clip.obsID : clip.observationId} from ${clip.videoSource || clip.jellyfinItemId}`);
}

/**
 * Joins clips, in order, by stream copy.
 *
 * @async
 * @param {Array<string>} parts - The clips, in order.
 * @param {string} directory - Where to write the list ffmpeg reads.
 * @param {string} destination - The MP4 to write.
 * @returns {Promise<void>} Resolves once written.
 */
async function joinClips(parts, directory, destination) {
    const list = path.join(directory, 'clips.txt');

    // The concat list quotes each path; a quote inside one is escaped its way.
    fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');

    await ffmpeg([
        '-hide_banner', '-nostdin', '-y',
        '-f', 'concat', '-safe', '0',
        '-i', list,
        '-c', 'copy',
        '-movflags', '+faststart',
        destination,
    ], 'joining the highlights');
}

/**
 * Exports every highlight in a session as one MP4.
 *
 * The caller sends the file and then calls `cleanup`, which removes it and the
 * clips it was made from.
 *
 * @async
 * @param {number|string} sessionId - The session.
 * @returns {Promise<{file: string, filename: string, clips: number, cleanup: Function}>} The video.
 * @throws {ApiError} 400 for a bad id or a highlight that cannot be cut, 404 for no
 *   session, no highlights or no matching video, 502/503 for the media server or ffmpeg.
 */
async function exportSessionHighlights(sessionId) {
    const id = Number(sessionId);

    if (!Number.isInteger(id) || id <= 0) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, `${sessionId} is not a session id.`);
    }

    const session = await db.sessions.findByPk(id, { raw: true });

    if (!session) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `Session ${id} was not found.`);
    }

    const { Op, fn, col, where } = db.Sequelize;

    // By name, whatever the case it was typed in, so a highlight entered through
    // the species chooser rather than Start HL is still one.
    const rows = await db.observations.findAll({
        where: {
            session_id: id,
            [Op.and]: [where(fn('lower', col('comname')), HIGHLIGHT_NAME.toLowerCase())],
        },
        raw: true,
    });

    if (rows.length === 0) {
        throw new ApiError(404, ERROR_CODES.RESOURCE_NOT_FOUND, `Session ${id} has no highlights.`);
    }

    const { clips, problems } = planClips(rows);

    // Refused whole rather than exported without them: a missing clip would go
    // unnoticed in a file that otherwise looks complete.
    if (problems.length > 0) {
        throw new ApiError(400, ERROR_CODES.VALIDATION_ERROR, problems.join(' '),
            problems.map((message) => ({ message })));
    }

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-highlights-'));
    const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });

    try {
        const streams = new Map();
        const parts = [];

        // One at a time: each holds one of the media server's streams.
        for (const [index, clip] of clips.entries()) {
            const key = clip.jellyfinItemId || clip.videoSource;

            if (!streams.has(key)) {
                streams.set(key, await streamFor(clip));
            }

            const part = path.join(directory, `clip-${String(index + 1).padStart(3, '0')}.mp4`);
            await cutClip(streams.get(key), clip, part);
            parts.push(part);
        }

        let file = parts[0];

        if (parts.length > 1) {
            file = path.join(directory, 'highlights.mp4');
            await joinClips(parts, directory, file);
        }

        const project = session.project_id ? await db.projects.findByPk(session.project_id, { raw: true }) : null;

        return {
            file,
            filename: exportName(project && project.name, session, clips[0]),
            clips: clips.length,
            cleanup,
        };
    } catch (error) {
        cleanup();
        throw error;
    }
}

module.exports = {
    HIGHLIGHT_NAME,
    planClips,
    exportName,
    exportSessionHighlights,
    internals,
};
