/**
 * Thumbnail extraction: resolve, decode, crop, store, record.
 *
 * **Extraction runs in the API** (A1, answered by the human: *"for now, let's
 * skip the idea of having the GPU do it. We might do that later."*). The rate
 * limit is Jellyfin's and moving the work does not move it -- what moving it
 * would change is *who queues behind it*, and it would remove the one place that
 * can count. Here the limiter is a semaphore in one process.
 *
 * **The ceiling is shared with people.** The video player and the annotation GUI
 * stream from the same Jellyfin, and a reviewer watching a clip is one of its
 * five or six streams, so extraction takes strictly less than the ceiling --
 * {@link MAX_CONCURRENT_STREAMS}, which is one constant in one file for exactly
 * this reason.
 *
 * The pipeline per batch, and every step is a requirement:
 *
 * 1. **Resolve from `video_source`** -- never from `jellyfin_item_id`, which is
 *    opaque provenance the worker contract says is *"never resolved, parsed or
 *    acted on"*. A match below {@link MIN_MATCH_SCORE} is a **permanent** failure
 *    carrying the score, because a match at 60 can produce a confident, plausible
 *    picture of the wrong dive and the reviewer would read that as a bad
 *    detection rather than as a bug (A8).
 * 2. **Probe** the stream for its real pixel dimensions and its real frame rate.
 *    Frame numbers are playback time times the nominal rate, so that is the rate
 *    a frame is cut at (#231), for every row and every video: 25 is never assumed.
 *    Only a rate that cannot be read is a failure.
 * 3. **Cut every wanted frame of one video from one ffmpeg pass** (R17). The
 *    first real run's six observations were six frames inside eleven seconds of
 *    one video; six connections would be a fifth of Jellyfin's whole ceiling.
 * 4. **Crop** through `service/thumbnail-geometry.js`, against the decoded
 *    frame's own dimensions and never a stored or assumed size (R6).
 * 5. **Record**, so the picture can be traced back to the frame it came from and
 *    remade from the database alone (R8, R10).
 *
 * **Nothing here starts on `require`.** `app.js` is imported directly by every
 * test suite, and a module that began opening Jellyfin streams on import would
 * have the whole suite decoding video. {@link start} is called by `server.js`,
 * the HTTP entry point, which is the same split that keeps `app.listen` out of
 * `app.js`.
 *
 * **No stream URL may ever reach a log, an error message or a stored row.**
 * `buildDirectStreamUrl` embeds the Jellyfin access token as `api_key`, and
 * `last_error` is read by operators and surfaced to reviewers.
 *
 * Refs #118.
 *
 * @fileoverview The bounded in-process thumbnail extractor.
 * @author Isaac Travers
 * @module service/thumbnail-extraction
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const sharp = require('sharp');

const logger = require('../logger/api.logger');
const jellyfinRepository = require('../repository/jellyfin.repository');
const thumbnailRepository = require('../repository/observation-thumbnail.repository');
const reviewImageryStorage = require('./review-imagery-storage.service');
const { FileServerError } = require('./file-server.service');
const { ERROR_CODES } = require('../middleware/error-contract.middleware');
const { parseTimeSpan, absoluteFrame, ASSUMED_FPS } = require('../db/timecode');
const { NO_VIDEO_ERRORS } = require('../repository/observation-thumbnail.repository');
const { thumbnailFilename } = require('../db/thumbnail-filename');
const { HABITAT_SESSION_TYPE } = require('../db/habitat-keyframes');
const { cropRectangle, interpolateBox, thumbnailCandidates } = require('./thumbnail-geometry');

const {
    CLAIM_BATCH_SIZE,
    FFMPEG_PATH,
    FFMPEG_TIMEOUT_MS,
    FFPROBE_PATH,
    IDLE_POLL_INTERVAL_MS,
    SWEEP_INTERVAL_MS,
    SWEEP_BATCH_SIZE,
    SWEEP_ONLY_WHEN_IDLE,
    MAX_CONCURRENT_STREAMS,
    MEDIA_CLIENT_IDENTITY,
    MIN_MATCH_SCORE,
    SEEK_LEAD_SECONDS,
    THUMBNAIL_CONTENT_TYPE,
    THUMBNAIL_QUALITY,
    THUMBNAIL_SIZE,
} = require('../config/thumbnails');

/**
 * What the extractor is doing right now, in this process.
 *
 * Deliberately **not** the run state, which is persisted (R25). This is the live
 * half -- whether the loop is turning and how many streams are open -- and the
 * status endpoint reports both because they answer different questions: "has
 * somebody paused it" and "is it actually working".
 *
 * @type {Object}
 */
const live = {
    started: false,
    draining: false,
    inFlight: 0,
    binariesChecked: false,
    binariesAvailable: false,
    binaryError: null,
    lastRunError: null,
    timer: null,
    // The sweeper's own state, kept beside the drain's rather than inside it:
    // the status endpoint has to be able to say "it is turning and finding
    // nothing", which is a different answer from "it has never run" (#121 R9).
    sweepTimer: null,
    sweep: null,
    sweeps: 0,
    sweptTotal: 0,
    lastSweepError: null,
};

/**
 * Removes the Jellyfin access token from anything before it is logged or stored.
 *
 * The token is embedded as `api_key` by `buildDirectStreamUrl`, and ffmpeg echoes
 * the URL it was given into its own stderr -- so the last few lines of a failed
 * decode carry a live credential unless this runs over them first.
 *
 * @param {*} text - Anything that might contain a stream URL.
 * @returns {string} The same text with the token replaced.
 */
function elideToken(text) {
    return String(text == null ? '' : text).replace(/api_key=[^&\s"']*/g, 'api_key=<elided>');
}

/**
 * Runs a native command to completion, capturing both streams.
 *
 * Killed after {@link FFMPEG_TIMEOUT_MS}: a hung decode against a struggling
 * media server must not hold one of the three streams for ever.
 *
 * @async
 * @param {string} bin - Executable.
 * @param {Array<string>} args - Arguments.
 * @returns {Promise<{code: number, stdout: string, stderr: string, timedOut: boolean}>} Exit code and output.
 */
function run(bin, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { windowsHide: true });

        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, FFMPEG_TIMEOUT_MS);

        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });

        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut });
        });
    });
}

/**
 * Checks that ffmpeg and ffprobe are actually there (A9).
 *
 * Answered by the human: a system binary located through configuration, with the
 * API **refusing to start the extractor, and reporting so, when it is absent**.
 * A loud condition the status endpoint reports rather than a run-time surprise on
 * the first thumbnail -- and deliberately not a reason for the API to refuse to
 * start at all, because serving observations does not depend on it.
 *
 * The result is cached: the answer cannot change without a restart, and probing
 * on every drain would spawn two processes a second.
 *
 * @async
 * @returns {Promise<boolean>} Whether both binaries answered.
 */
async function checkBinaries() {
    if (live.binariesChecked) {
        return live.binariesAvailable;
    }

    live.binariesChecked = true;

    for (const bin of [FFMPEG_PATH, FFPROBE_PATH]) {
        try {
            const result = await run(bin, ['-version']);

            if (result.code !== 0) {
                live.binariesAvailable = false;
                live.binaryError = `${bin} exited ${result.code}. Set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg.`;

                return false;
            }
        } catch (error) {
            live.binariesAvailable = false;
            live.binaryError = `${bin} could not be run (${error.code || error.message}). `
                + 'ffmpeg is a deployment prerequisite for thumbnail extraction (A9): install it, or set FFMPEG_PATH and FFPROBE_PATH.';

            return false;
        }
    }

    live.binariesAvailable = true;
    live.binaryError = null;

    return true;
}

/**
 * Reads a stream's real pixel dimensions and real frame rate.
 *
 * Both are requirements rather than diagnostics. R6: a normalised box multiplied
 * by the wrong dimensions is a silent crop of the wrong part of the seabed. R21:
 * `framenum` becomes a seek time through a frame rate, and the wrong rate seeks
 * to the wrong moment.
 *
 * **The nominal rate, `r_frame_rate`, not the average (#231).** A frame number is
 * playback time times the nominal rate, for the annotation GUI and the GPU worker
 * alike. The average is what a gap in the timestamps drags below it: 24.946 on a
 * 25 fps video whose clock jumps 2.4 s, where seeking at the average landed 59
 * frames early.
 *
 * @async
 * @param {string} streamUrl - Resolved Jellyfin stream URL. Never logged.
 * @returns {Promise<Object>} `{ width, height, fps, duration, codec }`.
 * @throws {Error} If ffprobe fails or reports no video stream.
 */
async function probeStream(streamUrl) {
    const result = await run(FFPROBE_PATH, [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,codec_name',
        '-show_entries', 'format=duration',
        '-of', 'json',
        streamUrl,
    ]);

    if (result.code !== 0) {
        throw new Error(`ffprobe exited ${result.code}: ${elideToken(result.stderr).trim()}`);
    }

    const parsed = JSON.parse(result.stdout);
    const stream = parsed.streams && parsed.streams[0];

    if (!stream) {
        throw new Error('ffprobe returned no video stream for this source.');
    }

    const [num, den] = String(stream.r_frame_rate || stream.avg_frame_rate || '0/1').split('/').map(Number);

    return {
        width: stream.width,
        height: stream.height,
        codec: stream.codec_name,
        fps: den ? num / den : null,
        duration: parsed.format ? Number(parsed.format.duration) : null,
    };
}

/**
 * Cuts a set of frames from one video in a single ffmpeg pass (R17).
 *
 * The pass seeks to just before the earliest wanted frame and selects the wanted
 * ones by timestamp with `-copyts`, so `t` inside the filter stays absolute
 * source time. `showinfo` prints what actually came out, which is the only way to
 * check the frame that landed is the frame that was asked for -- the spike read
 * back a pts delta of 0 for all six.
 *
 * @async
 * @param {string} streamUrl - Resolved stream URL. Never logged.
 * @param {Array<number>} frames - Absolute frame numbers wanted, ascending.
 * @param {number} fps - The source's real frame rate.
 * @param {string} destination - Directory to write the PNGs into.
 * @returns {Promise<Object>} `{ files, ptsTimes, seconds }`.
 * @throws {Error} If ffmpeg fails.
 */
/**
 * The caller's 1-100 quality as ffmpeg's mjpeg `-q:v`.
 *
 * **Two scales that run opposite ways, so this cannot be passed through.** The build
 * speaks sharp's 1-100 where higher is better, because that is what `imageSettings`
 * validates and what is recorded in `gpu_jobs.spec` at queue time. ffmpeg's mjpeg encoder
 * takes 2-31 where *lower* is better. Handing 95 to ffmpeg unmapped would ask for nearly
 * the worst quality it can produce, and the frames would still look like frames.
 *
 * **Mapped linearly across both ranges, and written down because the number is stored.**
 * A build queued before this change and run after it carries a `quality` recorded against
 * the old encoder; a value that quietly meant one thing and now means another is the
 * ambiguity `AGENTS.md` counts as loss. So the mapping is one reversible line rather than
 * a table of special cases:
 *
 * - `100` -> `2`, the best mjpeg offers.
 * - `95` -> `3`, which is what {@link DEFAULT_IMAGE} asks for.
 * - `50` -> `17`.
 * - `1`  -> `31`.
 *
 * It is not claimed to be perceptually equivalent to mozjpeg at the same number -- the two
 * encoders are different and nothing here measured that. It is claimed to put the same
 * request at the same place in each encoder's range, and to be undone by reading this.
 *
 * @param {?number} quality - 1-100, higher better. Defaults to 95 when absent.
 * @returns {number} 2-31, lower better.
 */
function jpegQuality(quality) {
    const asked = Number.isFinite(Number(quality)) ? Number(quality) : 95;
    const clamped = Math.max(1, Math.min(100, asked));

    return Math.max(2, Math.min(31, Math.round(2 + ((100 - clamped) * 29) / 99)));
}

async function extractFrames(streamUrl, frames, fps, destination, output = null) {
    /* **PNG unless the caller says otherwise, and that default is load-bearing.** The
       thumbnail path crops and re-processes what this produces, so a JPEG here would be a
       lossy step before another lossy step on every mosaic tile. A dataset build does
       neither -- it writes the frame straight into the archive -- so it asks for JPEG and
       saves the whole re-encode. Measured against the real media server per hundred
       frames: 693 ms to PNG, then 18,701 ms to re-encode with sharp; 416 ms writing JPEG
       here instead. */
    const format = output && output.format === 'jpeg' ? 'jpeg' : 'png';
    const extension = format === 'jpeg' ? 'jpg' : 'png';
    const targets = frames.map((frame) => frame / fps);
    const halfFrame = 1 / (2 * fps);

    const start = Math.max(0, targets[0] - SEEK_LEAD_SECONDS);
    const duration = (targets[targets.length - 1] - start) + 1;

    const selectExpr = targets
        .map((t) => `lt(abs(t-${t.toFixed(6)})\\,${halfFrame.toFixed(6)})`)
        .join('+');

    const args = [
        '-hide_banner',
        '-nostdin',
        '-copyts',
        '-ss', start.toFixed(3),
        '-t', duration.toFixed(3),
        '-i', streamUrl,
        '-vf', `select='${selectExpr}',showinfo`,
        '-fps_mode', 'passthrough',
        '-frames:v', String(frames.length),
        '-f', 'image2',
    ];

    /* mjpeg's scale runs 2 (best) to 31 (worst), the opposite direction to the 1-100 the
       caller speaks. `jpegQuality` maps it and says why. PNG takes none: it is lossless,
       and `imageSettings` refuses a quality asked for alongside it. */
    if (format === 'jpeg') args.push('-q:v', String(jpegQuality(output && output.quality)));

    args.push(path.join(destination, `frame-%04d.${extension}`));

    const started = Date.now();
    const result = await run(FFMPEG_PATH, args);
    const seconds = (Date.now() - started) / 1000;

    if (result.code !== 0) {
        const tail = elideToken(result.stderr).split('\n').slice(-8).join('\n').trim();

        throw new Error(
            result.timedOut
                ? `ffmpeg timed out after ${FFMPEG_TIMEOUT_MS / 1000}s: ${tail}`
                : `ffmpeg exited ${result.code}: ${tail}`
        );
    }

    const ptsTimes = [];

    for (const line of result.stderr.split('\n')) {
        const match = /pts_time:([0-9.]+)/.exec(line);

        if (match) {
            ptsTimes.push(Number(match[1]));
        }
    }

    const files = fs.readdirSync(destination)
        /* **No regex, because the escaping is a trap this already fell into.** Written as
           a pattern with `\d` inside a quoted string, the backslash is a *string* escape
           that resolves to a bare "d" before RegExp sees it: the pattern became
           `^frame-d+.png$` and matched nothing, so this returned an empty file list while
           the files sat on disk. Neither suite could see it -- the dataset build names
           its own files by position and never reads this list, and the stubbed runner
           replaces this function wholesale -- but the thumbnail sweep reads it and would
           have extracted nothing at all. Two string tests cannot go wrong that way, and
           the only writer of these names is the output pattern twenty lines above. */
        .filter((name) => name.startsWith('frame-') && name.endsWith(`.${extension}`))
        .sort()
        .map((name) => path.join(destination, name));

    return { files, ptsTimes, seconds };
}

/**
 * Why the source's frame rate makes it unsafe to seek, or null.
 *
 * Only a rate ffprobe could not read: a frame is playback time times the rate, so
 * without one there is no frame to cut. Any readable rate is used as it is --
 * Isaac, 2026-12-31: "we are always supposed to use the video's own frame rate";
 * the 2014 CIAP footage is 29.97 and was refused here while it was 25 or nothing.
 *
 * @param {number|null} fps - What ffprobe reported.
 * @returns {string|null} The refusal, in words, or null when the rate is usable.
 */
function frameRateRefusal(fps) {
    if (Number.isFinite(fps) && fps > 0) {
        return null;
    }

    return `Source frame rate is unreadable (${fps}), so there is no frame to cut: a frame is playback time times the rate.`;
}

/**
 * The frame rate to cut one observation's picture at: its video's own, or a refusal.
 *
 * @param {Object} claim - A row from `claimBatch`. Who wrote it no longer matters.
 * @param {number|null} fps - The nominal rate ffprobe reported.
 * @returns {Object} `{ fps }` to plan at, or `{ refusal }`.
 */
function frameRateFor(claim, fps) {
    const refusal = frameRateRefusal(fps);

    return refusal ? { refusal } : { fps };
}

/**
 * The frame a habitat stretch is pictured at: midway between its first and last keyframe.
 *
 * Isaac, 2026-11-12: a stretch's tile is how a reviewer tells whether its substrate is right.
 * Its start is the worst moment to show -- it is where the substrate changes, so the picture
 * is half the one before -- and a stretch can run for minutes. The middle is the moment most
 * like the rest of it.
 *
 * @param {Array<Object>} keyframes - The stretch's keyframes, stored or worked out.
 * @param {number} positionFrame - Its start, used when it has one keyframe.
 * @returns {number} The frame to cut.
 */
function habitatMiddle(keyframes, positionFrame) {
    const frames = keyframes.map((k) => Number(k.framenum)).filter(Number.isFinite);
    if (frames.length < 2) return positionFrame;
    return Math.round((Math.min(...frames) + Math.max(...frames)) / 2);
}

/**
 * Works out which frame and which box one claimed observation wants.
 *
 * Everything that can be decided without touching Jellyfin is decided here, so an
 * observation that can never have a picture -- no keyframes at all, an
 * unparseable `mediaPosition` -- is failed **permanently** before a stream is
 * opened rather than after.
 *
 * @param {Object} claim - A row from `claimBatch`.
 * @param {Array<Object>} keyframes - That observation's keyframes.
 * @param {number} [fps] - The rate its position was derived at; see {@link frameRateFor}.
 * @returns {Object} `{ ok: true, frame, box, subset, source }` or `{ ok: false, error, permanent }`.
 */
function planObservation(claim, keyframes, fps = ASSUMED_FPS) {
    const mediaMs = parseTimeSpan(claim.mediaPosition);

    if (mediaMs === null) {
        return {
            ok: false,
            permanent: true,
            error: `mediaPosition ${JSON.stringify(claim.mediaPosition)} does not parse as a TimeSpan, so the observation has no moment to cut a picture from.`,
        };
    }

    // A GPU row's position is its frame's start, truncated to the millisecond by the
    // ingest, so the frame is the one that position rounds up to. Flooring it lands
    // one frame early at a rate where frames do not start on a whole millisecond.
    const positionFrame = claim.gpu_job_id != null
        ? Math.ceil((mediaMs * fps) / 1000 - 1e-6)
        : absoluteFrame(mediaMs, fps);

    if (!keyframes || keyframes.length === 0) {
        /* No keyframes, so no box -- most often an observation a person recorded without
           drawing one. It still has a moment in its video, and the whole frame at that moment
           is its picture (#393): no subset, which is how a whole-frame tile is told from a
           cropped one. A keyframe written later queues it again, to be cropped. */
        return { ok: true, frame: positionFrame, box: null, subset: null, source: 'whole frame', hasNext: false };
    }
    const observationFrame = claim.session_type === HABITAT_SESSION_TYPE
        ? habitatMiddle(keyframes, positionFrame)
        : positionFrame;
    const candidates = thumbnailCandidates(keyframes, observationFrame);
    const candidateIndex = Number.isInteger(Number(claim.candidate_index))
        ? Number(claim.candidate_index) : 0;
    const choice = candidates[candidateIndex];

    if (!choice) {
        return {
            ok: false,
            permanent: true,
            error: candidates.length
                ? `Every usable thumbnail frame has been tried (${candidates.length} candidates).`
                : `No usable keyframe box for frame ${observationFrame}.`,
        };
    }

    return {
        ok: true,
        frame: choice.framenum,
        box: choice.box,
        subset: choice.subset,
        source: choice.source,
        hasNext: candidateIndex + 1 < candidates.length,
    };
}

/**
 * Crops one decoded frame and writes the tile.
 *
 * **The crop is computed from the decoded frame's own pixel dimensions**, read
 * from the decode itself (R6). `sharp` reporting no dimensions is a failure, not
 * a reason to fall back on the probe's numbers: the probe describes the stream
 * and this describes the picture that actually came out of it.
 *
 * **It is not told whose thumbnail it is**, and that is deliberate: the tile is
 * named by its own bytes now, so the observation is no longer an input to
 * anything this does.
 *
 * @async
 * @param {string} framePath - PNG of the decoded frame.
 * @param {Object} box - The normalised centre-origin box.
 * @returns {Promise<Object>} What {@link thumbnailRepository.recordReady} wants.
 * @throws {Error} If the frame has no readable dimensions.
 */
async function cropToTile(framePath, box) {
    const metadata = await sharp(framePath).metadata();

    if (!metadata.width || !metadata.height) {
        throw new Error(
            'The decoded frame reported no pixel dimensions, so the normalised box cannot be turned into a crop. '
            + 'Refusing rather than assuming a size.'
        );
    }

    if (!box) return wholeFrameTile(framePath, metadata);

    const rectangle = cropRectangle(box, metadata.width, metadata.height);


    const buffer = await sharp(framePath)
        .extract({
            left: rectangle.clamped.left,
            top: rectangle.clamped.top,
            width: rectangle.clamped.width,
            height: rectangle.clamped.height,
        })
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'cover' })
        .jpeg({ quality: THUMBNAIL_QUALITY })
        .toBuffer();

    // Named by its own bytes, which **gives up derivability on purpose**. The
    // name used to be `${observationId}.jpg`, so a row found its file and a file
    // found its row -- and that is exactly what made two databases unable to
    // share a directory: `observation_id` is `max(observation_id) + 1` per
    // database (#62), so independent databases own the same `582.jpg`, and
    // `routes/thumbnail.routes.js` serves whatever the row names after checking
    // only that it exists. Not a broken tile: a 200 and a picture of the wrong
    // animal. Derivability was worth less than that costs.
    //
    // Nothing was reading the name, so nothing is lost -- the row carries the
    // filename and serving reads it off the row rather than deriving it.
    // `generation` is still not in the name, for the reason it never was: the URL
    // is stable per observation and the ETag is what makes a replacement visible.
    const filename = thumbnailFilename(buffer);

    await reviewImageryStorage.store('thumbnail', filename, buffer);

    return {
        filename,
        contentType: THUMBNAIL_CONTENT_TYPE,
        byteSize: buffer.length,
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
        sourceWidth: metadata.width,
        sourceHeight: metadata.height,
        wasClamped: rectangle.wasClamped,
    };
}

/**
 * The tile for an observation with no box (#393): the whole frame, fitted into the square
 * with black above and below, so nothing in it is cut away.
 */
async function wholeFrameTile(framePath, metadata) {
    const buffer = await sharp(framePath)
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0 } })
        .jpeg({ quality: THUMBNAIL_QUALITY })
        .toBuffer();
    const filename = thumbnailFilename(buffer);
    await reviewImageryStorage.store('thumbnail', filename, buffer);
    return {
        filename,
        contentType: THUMBNAIL_CONTENT_TYPE,
        byteSize: buffer.length,
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
        sourceWidth: metadata.width,
        sourceHeight: metadata.height,
        wasClamped: false,
    };
}

/** Keep the complete decoded frame at native dimensions for close inspection. */
async function storeFullFrame(framePath, box) {
    const image = sharp(framePath);
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height) {
        throw new Error('The decoded full frame reported no pixel dimensions.');
    }
    const buffer = await image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
    const filename = thumbnailFilename(buffer);
    await reviewImageryStorage.store('full_frame', filename, buffer);
    return {
        filename,
        contentType: 'image/jpeg',
        byteSize: buffer.length,
        width: metadata.width,
        height: metadata.height,
        box,
    };
}

function fullFramePlan(claim, keyframes) {
    const frame = Number(claim.full_frame_framenum);
    if (!Number.isInteger(frame)) {
        return { ok: false, permanent: true, error: 'The square thumbnail records no source frame.' };
    }
    const subset = String(claim.full_frame_subset == null ? '' : claim.full_frame_subset);
    const track = (keyframes || []).filter((keyframe) => String(keyframe.subset) === subset);
    const exact = track.find((keyframe) => Number(keyframe.framenum) === frame);
    const interpolated = exact ? { box: exact } : interpolateBox(track, frame);
    /* The box is useful context, not a prerequisite for seeing the whole frame. */
    const source = interpolated && interpolated.box;
    return {
        ok: true,
        frame,
        subset,
        box: source ? { x: Number(source.x), y: Number(source.y),
            width: Number(source.width), height: Number(source.height) } : null,
        hasNext: false,
    };
}

/** Keeps pictures within their limit. A file server that is away is told at the next pass. */
async function keepToLimit() {
    try {
        return await reviewImageryStorage.enforceLimit();
    } catch (error) {
        if (!(error instanceof FileServerError)) throw error;
        logger.error(`thumbnails: the picture limit was not checked: ${error.message}`);
        return { evicted: 0, bytesFreed: 0 };
    }
}

async function recordClaimFailure(claim, message, permanent, plan = null) {
    if (claim.artifact_kind === 'full_frame') {
        return thumbnailRepository.recordFullFrameFailure(claim.observation_id, message, permanent);
    }
    return thumbnailRepository.recordFailure(claim.observation_id, message, permanent, plan);
}

/**
 * Extracts every wanted frame of one video, from one stream.
 *
 * One unit of concurrency: this is what the semaphore counts, because it is what
 * holds a Jellyfin stream open.
 *
 * @async
 * @param {string} videoSource - The `observations.video_source` these share.
 * @param {Array<Object>} claims - Claimed rows for that video.
 * @returns {Promise<Object>} `{ ready, failed, seconds }` counts.
 */
async function extractVideoGroup(videoSource, claims) {
    const ids = claims.map((claim) => claim.observation_id);
    const outcome = { ready: 0, failed: 0, seconds: 0 };

    let resolved;

    try {
        // Resolution goes through `video_source`, which is populated on every row
        // ever recorded. `jellyfin_item_id` is provenance and is deliberately not
        // consulted: the worker contract calls it opaque and never resolved.
        resolved = await jellyfinRepository.resolveVideoSource(videoSource, 1, MEDIA_CLIENT_IDENTITY);
    } catch (error) {
        // **Why this asks rather than assumes.** This used to record every
        // resolution failure as permanent, on the reasoning that retrying asks the
        // same question of the same library and gets the same answer. That holds
        // for a library that answered and had no match. It does not hold for a
        // library that did not answer -- and #121's first real sweep hit exactly
        // that, retiring 28 observations on a Jellyfin 401 that lasted minutes.
        const permanent = resolutionIsPermanent(error);

        // The message follows the classification instead of contradicting it. A
        // row that failed because the media server was unreachable did not fail
        // because no video matched, and saying so sent the next reader looking for
        // a missing file that was there all along.
        const reason = permanent
            ? `${NO_VIDEO_ERRORS.noMatch} ${JSON.stringify(videoSource)}: ${elideToken(error.message)}`
            : `Could not ask Jellyfin about video_source ${JSON.stringify(videoSource)}: ${elideToken(error.message)}`;

        for (const id of ids) {
            const claim = claims.find((item) => item.observation_id === id);
            await recordClaimFailure(claim, reason, permanent);
        }

        outcome.failed = ids.length;

        return outcome;
    }

    if (resolved.score < MIN_MATCH_SCORE) {
        // A8: below the exact-match band is a permanent failure carrying the
        // score, not a lower bar. A picture of the wrong dive is worse than no
        // picture, and recording the score is what lets the bar be lowered later
        // against evidence instead of guessed at again.
        for (const id of ids) {
            const claim = claims.find((item) => item.observation_id === id);
            await recordClaimFailure(
                claim,
                `${NO_VIDEO_ERRORS.weakMatch} ${JSON.stringify(videoSource)} scored ${resolved.score}, `
                + `below the ${MIN_MATCH_SCORE} exact-match threshold. A weaker match can attach a picture of the wrong dive.`,
                true
            );
        }

        outcome.failed = ids.length;

        return outcome;
    }

    const streamUrl = await jellyfinRepository.buildDirectStreamUrl(resolved.item.id, MEDIA_CLIENT_IDENTITY);
    const probe = await probeStream(streamUrl);

    if (!probe.width || !probe.height) {
        for (const id of ids) {
            const claim = claims.find((item) => item.observation_id === id);
            await recordClaimFailure(
                claim,
                'The video stream reported no pixel dimensions, so a normalised box cannot be turned into a crop.',
                false
            );
        }

        outcome.failed = ids.length;

        return outcome;
    }

    const keyframes = await thumbnailRepository.keyframesFor(ids);
    const wanted = [];

    for (const claim of claims) {
        // Every row is cut at the video's own rate; only an unreadable one is
        // refused. Permanent, because the same video reports the same on a retry.
        const rate = frameRateFor(claim, probe.fps);

        if (rate.refusal) {
            await recordClaimFailure(claim, rate.refusal, true);
            outcome.failed += 1;

            continue;
        }

        const observationKeyframes = keyframes.get(claim.observation_id);
        const plan = claim.artifact_kind === 'full_frame'
            ? fullFramePlan(claim, observationKeyframes)
            : planObservation(claim, observationKeyframes, rate.fps);

        if (!plan.ok) {
            await recordClaimFailure(claim, plan.error, plan.permanent, plan);
            outcome.failed += 1;

            continue;
        }

        // A frame past the end of the video can never be decoded from it (R9).
        if (probe.duration && (plan.frame / probe.fps) > probe.duration) {
            await recordClaimFailure(
                claim,
                `Frame ${plan.frame} is ${(plan.frame / probe.fps).toFixed(1)}s into a video that is `
                + `${probe.duration.toFixed(1)}s long, so the moment this observation records is not in this video.`,
                true,
                plan
            );

            outcome.failed += 1;

            continue;
        }

        wanted.push({ claim, plan });
    }

    if (wanted.length === 0) {
        return outcome;
    }

    wanted.sort((a, b) => a.plan.frame - b.plan.frame);

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-thumbnail-'));
    outcome.seconds = 0;

    try {
        /* **One pass per run of nearby frames, not one per video** (#287). A pass decodes
           everything from its first frame to its last, which is nothing for a video's species,
           clustered where the animals were -- and twenty minutes of streamed video for its
           habitat stretches, which cover the whole of it. Those passes ran past the 120 s
           limit and failed every picture in them. Frames far apart now get passes of their
           own, each seeking to its start. */
        for (const [pass, run] of passesOf(wanted).entries()) {
            await extractRun(run, path.join(workDir, String(pass)));
        }
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }

    await keepToLimit();
    return outcome;

    /** Cut one run of frames in one ffmpeg pass, and record what each became. */
    async function extractRun(run, runDir) {
      fs.mkdirSync(runDir, { recursive: true });
      try {
        // Each frame asked for once: ffmpeg returns a frame once however often it is named, so
        // two observations on one frame (records timed to the second) shifted every picture
        // after them onto the next frame, and failed the last. They share the one file now.
        const frames = [...new Set(run.map((entry) => entry.plan.frame))];
        const extraction = await extractFrames(streamUrl, frames, probe.fps, runDir);

        outcome.seconds += extraction.seconds;

        for (let index = 0; index < run.length; index += 1) {
            const { claim, plan } = run[index];
            const framePath = extraction.files[frames.indexOf(plan.frame)];

            if (!framePath) {
                // Asked for more frames than came back. Another candidate keeps
                // this retryable; the final candidate makes exhaustion explicit.
                await recordClaimFailure(
                    claim,
                    `ffmpeg returned ${extraction.files.length} frames for ${frames.length} asked for, `
                    + `so frame ${plan.frame} did not arrive.`,
                    !plan.hasNext,
                    plan
                );

                outcome.failed += 1;

                continue;
            }

            try {
                if (claim.artifact_kind === 'full_frame') {
                    const frame = await storeFullFrame(framePath, plan.box);
                    await thumbnailRepository.recordFullFrameReady(claim.observation_id, frame);
                    if (claim.full_frame_filename !== frame.filename) {
                        await reviewImageryStorage.removeIfUnreferenced(
                            'full_frame', claim.full_frame_filename
                        );
                    }
                } else {
                    const tile = await cropToTile(framePath, plan.box);
                    await thumbnailRepository.recordReady(claim.observation_id, {
                        ...tile,
                        framenum: plan.frame,
                        subset: plan.subset,
                    });
                    if (claim.thumbnail_filename !== tile.filename) {
                        await reviewImageryStorage.removeIfUnreferenced(
                            'thumbnail', claim.thumbnail_filename
                        );
                    }
                    if (claim.full_frame_filename
                        && Number(claim.full_frame_framenum) !== Number(plan.frame)) {
                        await reviewImageryStorage.removeIfUnreferenced(
                            'full_frame', claim.full_frame_filename
                        );
                    }
                }

                outcome.ready += 1;
            } catch (error) {
                // Nothing is wrong with the frame when it is the file server that is away.
                const away = error instanceof FileServerError;
                await recordClaimFailure(
                    claim,
                    elideToken(error.message),
                    !away && !plan.hasNext,
                    away ? null : plan
                );

                outcome.failed += 1;
            }
        }
      } catch (error) {
        // The whole pass failed, so nothing in this run got a picture.
        for (const entry of run) {
            await recordClaimFailure(
                entry.claim,
                elideToken(error.message),
                !entry.plan.hasNext,
                entry.plan
            );
        }

        outcome.failed += run.length;
      }
    }
}

/**
 * Frames more than this far from the last one in a pass start a pass of their own.
 *
 * Ten seconds at 25 frames a second: decoding that is about what seeking afresh costs over
 * the media server, so closer frames are cheaper decoded and further ones cheaper sought.
 * The dataset builder draws the same line for the same reason (`SEEK_RATHER_THAN_DECODE`).
 */
const PASS_GAP_FRAMES = 250;

/**
 * Split a video's wanted frames, in frame order, into runs cut one ffmpeg pass each.
 *
 * @param {Array<{plan: {frame: number}}>} wanted - Sorted by frame.
 * @param {number} [gap] - See {@link PASS_GAP_FRAMES}.
 * @returns {Array<Array<Object>>} The runs, in order.
 */
function passesOf(wanted, gap = PASS_GAP_FRAMES) {
    const runs = [];
    for (const entry of wanted) {
        const run = runs[runs.length - 1];
        if (run && entry.plan.frame - run[run.length - 1].plan.frame <= gap) run.push(entry);
        else runs.push([entry]);
    }
    return runs;
}

/**
 * Whether a failure to resolve a video means the picture can **never** be made
 * (#121 R12).
 *
 * `permanent` is the strongest thing this service can say about a row: the retry
 * route refuses it and the sweeper skips it, so a row marked permanently failed is
 * unreachable by every recovery path and comes back only by hand. It has to be
 * earned.
 *
 * It was not being earned. Every resolution failure was recorded as permanent, on
 * the reasoning that *"retrying asks the same question of the same library and gets
 * the same answer"* -- which is true of a library that answered and had no match,
 * and false of a library that did not answer at all. The first real sweep found the
 * difference the expensive way: Jellyfin returned **401** for a few minutes, twenty
 * eight observations were permanently retired, and two of the videos involved have
 * thousands of working thumbnails between them. Unattended, one pass can retire two
 * hundred that way, and the flag is what stops anybody noticing.
 *
 * **The distinction was already on the error and was being thrown away.**
 * `jellyfin.repository.js` states its error contract at the top of the file and
 * keeps to it: 404/`RESOURCE_NOT_FOUND` for an item the library does not have,
 * 502/`UPSTREAM_ERROR` for the server being unreachable or unhappy -- including the
 * 401 case, which it already retries once after re-authenticating before giving up.
 * So this reads the code rather than the message text, and the message text is now
 * derived from it rather than the other way round.
 *
 * - **`VALIDATION_ERROR`** -- an empty `video_source`. No amount of asking fixes a
 *   row that names no video. Permanent, and it is what the oldest permanent rows in
 *   the corpus carry.
 * - **`RESOURCE_NOT_FOUND`** -- the library was asked and has nothing that matches.
 *   Permanent, which is #118's own A8 decision and is deliberately unchanged here.
 * - **anything else** -- the media server did not answer the question. Transient.
 *
 * The default is the inversion, and it is the fix: **unrecognised means transient**,
 * because the cost of being wrong in that direction is a bounded number of retries
 * against a cap, and the cost of being wrong the other way is silent, permanent loss
 * of a scientific observation's picture.
 *
 * @param {Error} error - Whatever `resolveVideoSource` threw.
 * @returns {boolean} True only when retrying genuinely cannot help.
 */
function resolutionIsPermanent(error) {
    return error
        && (error.code === ERROR_CODES.RESOURCE_NOT_FOUND
            || error.code === ERROR_CODES.VALIDATION_ERROR);
}

/** The most a worker's tile may weigh: a 320 x 320 JPEG at quality 88 is about 15 KB. */
const WORKER_TILE_MAX_BYTES = 256 * 1024;

/**
 * Stores a tile a GPU worker cut itself, as the observation's picture (#443).
 *
 * The worker had the video decoded when it found the animal, so it cuts the tile there
 * and MARP does not open the video again. Checked before it is kept: a JPEG, the size
 * MARP's own tiles are, and not oversized. Named and stored the way MARP's own are, so
 * serving, eviction and the file server treat it no differently.
 *
 * @async
 * @param {number} observationId - The observation the live row became.
 * @param {Object} tile - `{ jpeg_base64, framenum, source_width, source_height }` from the row.
 * @param {?string} subset - Its keyframes' subset, which marks the tile as a crop.
 * @returns {Promise<Object|null>} The picture row, or null when the observation has none to fill.
 * @throws {Error} When the tile is not one MARP would have made.
 */
async function recordWorkerTile(observationId, tile, subset) {
    const framenum = Number(tile && tile.framenum);
    const sourceWidth = Number(tile && tile.source_width);
    const sourceHeight = Number(tile && tile.source_height);
    if (!Number.isInteger(framenum) || framenum < 0) throw new Error('The tile names no frame.');
    if (!(sourceWidth > 0 && sourceHeight > 0)) throw new Error('The tile gives no source frame size.');
    if (typeof tile.jpeg_base64 !== 'string' || tile.jpeg_base64.length > WORKER_TILE_MAX_BYTES * 1.4) {
        throw new Error('The tile is missing or too large.');
    }

    const buffer = Buffer.from(tile.jpeg_base64, 'base64');
    const metadata = await sharp(buffer).metadata();
    if (metadata.format !== 'jpeg' || metadata.width !== THUMBNAIL_SIZE || metadata.height !== THUMBNAIL_SIZE) {
        throw new Error(`The tile is not a ${THUMBNAIL_SIZE} x ${THUMBNAIL_SIZE} JPEG.`);
    }

    const filename = thumbnailFilename(buffer);
    await reviewImageryStorage.store('thumbnail', filename, buffer);
    return thumbnailRepository.recordReady(observationId, {
        filename,
        contentType: THUMBNAIL_CONTENT_TYPE,
        byteSize: buffer.length,
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
        sourceWidth,
        sourceHeight,
        framenum,
        subset: subset == null ? null : String(subset),
    });
}

/**
 * Cuts one observation's Mosaic picture from a frame and box a reviewer chose (#181 R6).
 *
 * The same steps the queue takes for a claim -- resolve the video, probe it, check its rate,
 * decode the frame, crop the tile, record it ready -- for one observation, now, with the
 * frame and box given rather than planned. Nothing records the choice (A9): the next
 * automatic cut, which a later box edit asks for, replaces it.
 *
 * @async
 * @param {Object} observation - `{ observation_id, video_source, gpu_job_id }`, and the
 *   current thumbnail's `thumbnail_filename`, `full_frame_filename`, `full_frame_framenum`.
 * @param {{framenum: number, subset: string, box: Object}} choice - In the row's own frame count.
 * @returns {Promise<Object>} What was recorded: `{ framenum, subset, filename }`.
 * @throws {Error} When the video cannot be found, its rate refuses, or the frame does not decode.
 */
async function cutChosenPicture(observation, { framenum, subset, box }) {
    const resolved = await jellyfinRepository.resolveVideoSource(observation.video_source, 1, MEDIA_CLIENT_IDENTITY);
    if (resolved.score < MIN_MATCH_SCORE) {
        throw new Error(`No exact Jellyfin match for video_source ${JSON.stringify(observation.video_source)}.`);
    }
    const streamUrl = await jellyfinRepository.buildDirectStreamUrl(resolved.item.id, MEDIA_CLIENT_IDENTITY);
    const probe = await probeStream(streamUrl);
    const rate = frameRateFor(observation, probe.fps);
    if (rate.refusal) {
        throw new Error(rate.refusal);
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-thumbnail-'));
    try {
        const extraction = await extractFrames(streamUrl, [framenum], rate.fps, workDir);
        const framePath = extraction.files[0];
        if (!framePath) {
            throw new Error(`Frame ${framenum} did not decode from the video.`);
        }
        const tile = await cropToTile(framePath, box);
        await thumbnailRepository.recordReady(observation.observation_id, { ...tile, framenum, subset });
        if (observation.thumbnail_filename && observation.thumbnail_filename !== tile.filename) {
            await reviewImageryStorage.removeIfUnreferenced('thumbnail', observation.thumbnail_filename);
        }
        if (observation.full_frame_filename && Number(observation.full_frame_framenum) !== Number(framenum)) {
            await reviewImageryStorage.removeIfUnreferenced('full_frame', observation.full_frame_filename);
        }
        return { framenum, subset, filename: tile.filename };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

/**
 * Groups a claimed batch by the video it needs (R17).
 *
 * The key is `video_source`, not the resolved item, because grouping has to
 * happen *before* anything is resolved -- resolving per observation would be one
 * Jellyfin search per tile.
 *
 * @param {Array<Object>} claims - Claimed rows.
 * @returns {Map<string, Array<Object>>} video_source to its claims.
 */
function groupByVideo(claims) {
    const groups = new Map();

    for (const claim of claims) {
        const key = claim.video_source == null ? '' : String(claim.video_source);

        if (!groups.has(key)) {
            groups.set(key, []);
        }

        groups.get(key).push(claim);
    }

    return groups;
}

/**
 * Runs one drain pass: claim what is queued, extract it, record the outcomes.
 *
 * Exported so a test and the measurement in R20 can drive extraction directly
 * rather than waiting on the loop. **It respects the persisted pause**, so a
 * caller cannot accidentally work around the control surface.
 *
 * @async
 * @param {number} [limit] - How many rows to claim.
 * @returns {Promise<Object>} `{ claimed, ready, failed, groups, skipped }`.
 */
async function drainOnce(limit = CLAIM_BATCH_SIZE) {
    const summary = { claimed: 0, ready: 0, failed: 0, groups: 0, skipped: null };

    const runState = await thumbnailRepository.readRunState();

    if (runState && runState.run_state === 'paused') {
        summary.skipped = 'paused';

        return summary;
    }

    if (!await checkBinaries()) {
        summary.skipped = 'no-ffmpeg';

        return summary;
    }

    const batch = await thumbnailRepository.claimBatch(limit);
    // And the rest of what waits in the same videos, cut while each video is open (#287).
    const claims = batch.concat(await thumbnailRepository.claimCompanions(batch));

    summary.claimed = claims.length;

    if (claims.length === 0) {
        return summary;
    }

    const groups = [...groupByVideo(claims).entries()];

    summary.groups = groups.length;

    // The semaphore. A worker takes the next group, holds one Jellyfin stream
    // while it runs, and takes another when it is done -- so at most
    // MAX_CONCURRENT_STREAMS streams are ever open, whatever the batch size.
    let next = 0;

    const worker = async () => {
        for (;;) {
            const index = next;

            next += 1;

            if (index >= groups.length) {
                return;
            }

            const [videoSource, groupClaims] = groups[index];

            live.inFlight += 1;

            try {
                const outcome = await extractVideoGroup(videoSource, groupClaims);

                summary.ready += outcome.ready;
                summary.failed += outcome.failed;
            } catch (error) {
                // An unexpected throw must not lose the claim: leave the rows
                // failed with the reason rather than claimed for ever.
                for (const claim of groupClaims) {
                    await thumbnailRepository.recordFailure(
                        claim.observation_id, elideToken(error.message), false
                    );
                }

                summary.failed += groupClaims.length;
                live.lastRunError = elideToken(error.message);
            } finally {
                live.inFlight -= 1;
            }
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENT_STREAMS, groups.length) }, () => worker())
    );

    return summary;
}

/**
 * The drain loop. One pass, then a wait, then another, until stopped.
 *
 * Repeated looking rather than `LISTEN`/`NOTIFY`, for the reason
 * `config/gpu-orchestration.js` gives about its own poll: work appears when
 * somebody opens a page, and a second of latency is invisible next to the decode.
 *
 * @async
 * @returns {Promise<void>}
 */
async function loop() {
    if (!live.started) {
        return;
    }

    live.draining = true;

    try {
        const summary = await drainOnce();

        live.lastRunError = summary.skipped === 'no-ffmpeg' ? live.binaryError : live.lastRunError;
    } catch (error) {
        live.lastRunError = elideToken(error.message);
        logger.error(`Thumbnail extraction pass failed: ${elideToken(error.message)}`);
    } finally {
        live.draining = false;
    }

    if (live.started) {
        live.timer = setTimeout(loop, IDLE_POLL_INTERVAL_MS);

        // Nothing else in the process should be held open by this.
        if (live.timer.unref) {
            live.timer.unref();
        }
    }
}

/**
 * One sweep pass: offer retryable failures, backfill what has no record, and
 * enforce the storage budget (#121 R2, R5, R7, R8).
 *
 * **It produces work; it never extracts.** Everything here writes rows into the
 * queue `drainOnce` already consumes, which is why a sweeper did not need a second
 * extractor, a second concurrency bound, or a second set of leases. The one thing
 * it does that is not an enqueue is `enforceLimit()`, and that is here because the
 * evictor otherwise only runs *after an extraction* -- so an administrator who
 * lowers the budget on a quiet system waits for the next thumbnail before anything
 * happens (R8).
 *
 * Two refusals, in order, and each is a way of staying out of a reviewer's way:
 *
 * - **Paused means paused.** The run state stops the sweeper producing exactly as
 *   it stops the drain consuming (R7). Enqueuing into a queue nobody is draining
 *   would turn a pause into a backlog that lands all at once on resume.
 * - **Busy means later.** With `SWEEP_ONLY_WHEN_IDLE` the pass does nothing while
 *   anything is queued. `request_priority` already puts a reviewer's *Ask again*
 *   ahead of background work inside the queue, but it cannot put an *ordinary*
 *   page enqueue ahead of 200 swept rows that arrived first -- so the sweeper only
 *   ever tops up a queue that has already drained.
 *
 * The eviction step runs whether or not the two enqueues were skipped: a budget is
 * about disk, not about whether anybody is looking.
 *
 * @async
 * @param {number} [limit] - How many rows each half may enqueue.
 * @returns {Promise<Object>} `{ retried, backfilled, skipped, evicted, bytesFreed }`.
 */
async function sweepOnce(limit = SWEEP_BATCH_SIZE) {
    const summary = { retried: 0, backfilled: 0, skipped: null, evicted: 0, bytesFreed: 0 };

    const runState = await thumbnailRepository.readRunState();

    if (runState && runState.run_state === 'paused') {
        summary.skipped = 'paused';
    } else if (SWEEP_ONLY_WHEN_IDLE && await thumbnailRepository.hasQueuedWork()) {
        summary.skipped = 'busy';
    } else {
        // One transaction for both halves, so a pass is all or nothing.
        const enqueued = await thumbnailRepository.sweep(limit);

        summary.retried = enqueued.retried;
        summary.backfilled = enqueued.backfilled;
    }

    const eviction = await keepToLimit();

    summary.evicted = eviction.evicted;
    summary.bytesFreed = eviction.bytesFreed;

    // Recorded by the pass rather than by the loop around it, so what the status
    // endpoint reports is what actually happened rather than what was scheduled
    // (R9). `live.sweep` staying null while `enabled` is true is "it has not run
    // yet", which is a different answer from "it ran and found nothing".
    live.sweep = { at: new Date().toISOString(), ...summary };
    live.sweptTotal += summary.retried + summary.backfilled;
    live.sweeps += 1;

    return summary;
}

/**
 * The sweep loop. One pass, then a wait, then another, until stopped.
 *
 * Separate from {@link loop} rather than a counter inside it, and the two
 * intervals are why: the drain polls every second because work appears the moment
 * somebody opens a page, and the sweep runs every five minutes because it is
 * looking for a media server that has come back. Folding them together would mean
 * one of those numbers was a lie.
 *
 * A pass that throws is logged and the loop continues. The sweeper finding the
 * database unreachable is not a reason for the API to stop sweeping for ever.
 *
 * @async
 * @returns {Promise<void>}
 */
async function sweepLoop() {
    if (!live.started) {
        return;
    }

    try {
        await sweepOnce();
    } catch (error) {
        live.lastSweepError = elideToken(error.message);
        logger.error(`Thumbnail sweep failed: ${elideToken(error.message)}`);
    }

    if (live.started && SWEEP_INTERVAL_MS > 0) {
        live.sweepTimer = setTimeout(sweepLoop, SWEEP_INTERVAL_MS);

        if (live.sweepTimer.unref) {
            live.sweepTimer.unref();
        }
    }
}

/**
 * Starts the extractor.
 *
 * **Called by `server.js`, never by `app.js`.** Every test suite imports the app
 * directly, and a loop that started on import would have the whole suite opening
 * Jellyfin streams -- so the split that keeps `app.listen` out of `app.js` keeps
 * this out too.
 *
 * When ffmpeg is absent the extractor **does not start and says why** (A9). The
 * API still serves: extraction is the only thing that needs a decoder.
 *
 * @async
 * @returns {Promise<Object>} `{ started, reason }`.
 */
async function start() {
    if (live.started) {
        return { started: true, reason: null };
    }

    if (!await checkBinaries()) {
        logger.error(`Thumbnail extraction is not running: ${live.binaryError}`);

        return { started: false, reason: live.binaryError };
    }

    live.started = true;
    live.timer = setTimeout(loop, 0);

    if (live.timer.unref) {
        live.timer.unref();
    }

    // The first sweep runs at once rather than after an interval, so a restart
    // starts repairing immediately instead of five minutes later. Safe to repeat
    // because the backoff is on the row: a failure offered now is not offered
    // again for an hour, however many times the API is restarted meanwhile.
    //
    // Zero turns the sweeper off entirely (#121 R10), and the drain is untouched
    // by that -- a reviewer's own retries still run.
    if (SWEEP_INTERVAL_MS > 0) {
        live.sweepTimer = setTimeout(sweepLoop, 0);

        if (live.sweepTimer.unref) {
            live.sweepTimer.unref();
        }
    }

    return { started: true, reason: null };
}

/**
 * Stops the loop in this process.
 *
 * Not the same thing as the persisted `stop` action, which discards the queue.
 * This is the process shutting down, and a claimed row is simply reclaimed after
 * its lease expires (R18).
 *
 * @returns {void}
 */
function stop() {
    live.started = false;

    if (live.timer) {
        clearTimeout(live.timer);
        live.timer = null;
    }

    if (live.sweepTimer) {
        clearTimeout(live.sweepTimer);
        live.sweepTimer = null;
    }
}

/**
 * What the extractor is doing, for the status endpoint (R23).
 *
 * Reports the persisted run state and the live state together, because they
 * answer different questions: whether somebody paused it, and whether it is
 * actually turning. A service that is `running` but has no ffmpeg is the case
 * this exists to make visible.
 *
 * @async
 * @returns {Promise<Object>} The status body.
 */
async function status() {
    const [runState, counts, failure] = await Promise.all([
        thumbnailRepository.readRunState(),
        thumbnailRepository.statusCounts(),
        thumbnailRepository.lastFailure(),
    ]);

    // Checked lazily rather than at import: the status endpoint may well be the
    // first thing anybody calls, and "is ffmpeg here" is exactly what they are
    // asking.
    await checkBinaries();

    return {
        runState: runState ? runState.run_state : 'running',
        runStateChangedAt: runState ? runState.changed_at : null,
        runStateChangedBy: runState ? runState.changed_by_user_id : null,
        runStateNote: runState ? runState.note : null,
        loopStarted: live.started,
        draining: live.draining,
        inFlight: live.inFlight,
        concurrencyLimit: MAX_CONCURRENT_STREAMS,
        extractorAvailable: live.binariesAvailable,
        extractorUnavailableReason: live.binaryError,
        counts: {
            queued: counts.queued,
            ready: counts.ready,
            failed: counts.failed,
            permanent: counts.permanent,
            claimed: counts.claimed,
        },
        lastError: live.lastRunError,
        // R9. `lastSweep: null` with `enabled: true` is a sweeper that has not run
        // yet; `lastSweep.retried === 0` is one that ran and found nothing. Those
        // are different diagnoses and a single counter cannot tell them apart.
        sweep: {
            enabled: SWEEP_INTERVAL_MS > 0,
            intervalMs: SWEEP_INTERVAL_MS,
            batchSize: SWEEP_BATCH_SIZE,
            passes: live.sweeps,
            enqueuedTotal: live.sweptTotal,
            lastSweep: live.sweep,
            lastError: live.lastSweepError,
        },
        lastFailure: failure
            ? {
                observation_id: failure.observation_id,
                last_error: failure.last_error,
                at: failure.completed_at,
            }
            : null,
    };
}

/**
 * Applies a control action (R24).
 *
 * `pause` stops *starting* new extractions and lets in-flight ones finish,
 * because killing an ffmpeg mid-decode wastes the Jellyfin stream it already paid
 * for. `resume` starts taking work again. `stop` is pause plus discarding the
 * queue -- the rows return to being simply absent, which the next page view
 * re-enqueues (R28), so nothing is lost and no fourth state is needed.
 *
 * @async
 * @param {string} action - `pause`, `resume` or `stop`.
 * @param {number|null} userId - Who asked.
 * @param {string|null} [note] - Why.
 * @returns {Promise<Object>} The new status, plus what the action did.
 */
async function control(action, userId, note = null) {
    let discarded = 0;

    if (action === 'resume') {
        await thumbnailRepository.writeRunState('running', userId, note);
    } else {
        await thumbnailRepository.writeRunState('paused', userId, note);

        if (action === 'stop') {
            discarded = await thumbnailRepository.discardQueue();
        }
    }

    return { action, discarded, ...(await status()) };
}

module.exports = {
    control,
    resolutionIsPermanent,
    sweepOnce,
    cropToTile,
    /* Exported for the dataset builder (#268), which cuts the same frames from the same
       videos through the same ffmpeg pass. A second implementation of "get these frames
       out of this video" is the thing most likely to drift from this one. */
    extractFrames,
    jpegQuality,
    cutChosenPicture,
    recordWorkerTile,
    drainOnce,
    elideToken,
    extractVideoGroup,
    frameRateRefusal,
    frameRateFor,
    fullFramePlan,
    groupByVideo,
    passesOf,
    planObservation,
    probeStream,
    start,
    status,
    stop,
};
