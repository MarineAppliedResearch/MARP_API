/**
 * Building a training dataset out of MARP's own observations.
 *
 * The slow, side-effecting half of #268: cut the frames, write the labels, package the
 * archive, record what went in. The decisions live next door in
 * `service/dataset-build-plan.js`, which is pure and tested in milliseconds; this file is
 * the part that talks to ffmpeg, Jellyfin and the disk.
 *
 * **A second consumer of the thumbnail extractor, not a second extractor.** It already
 * cuts a set of frames from one video in a single ffmpeg pass and already resolves a
 * video through Jellyfin. #268 predicted a dataset build would want the same capability;
 * it does, and the way to not drift from it is to call it.
 *
 * **What it does not inherit is a concurrency ceiling**, and this said it did until
 * 2026-10-22. `MAX_CONCURRENT_STREAMS` is applied by the thumbnail *sweep*, which fans
 * out that many workers of its own; `extractFrames` and `probeStream` are plain functions
 * with no limiter in them. So builds and thumbnail extraction are not dividing a budget,
 * they are two independent loads on one media server, and the streams add. Worth knowing
 * before turning {@link concurrency} up: two builds beside a running sweep is five
 * streams, not three.
 *
 * **The archive is the shape `scripts/package-dataset.js` produces**, because that is
 * what the worker already fetches, verifies and trains on
 * (`MarineAppliedResearch/marp-inference-worker#67`): `train/images`, `train/labels`,
 * `eval/images`, `eval/labels` and a `data.yaml`, in one tar named for its own SHA-256.
 *
 * @fileoverview Runs a queued dataset build.
 * @author Isaac Travers
 * @module service/dataset-build
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');


const logger = require('../logger/api.logger');
const jellyfinRepository = require('../repository/jellyfin.repository');
const mosaicRepository = require('../repository/mosaic.repository');
const buildRepository = require('../repository/dataset-build.repository');
const pictureRepository = require('../repository/dataset-picture.repository');
const extraction = require('./thumbnail-extraction.service');
/* **Tiles come from where the extractor put them**, on this disk or the file server, never
   from a path computed here. */
const storedFiles = require('./stored-files');
const plan = require('./dataset-build-plan');
const geometry = require('./thumbnail-geometry');
const { HABITAT_BOX } = require('../db/habitat-keyframes');
const habitatSelect = require('./habitat-dataset-select');
const { SUBSTRATES } = require('./habitat-dataset-plan');

/*
 * Where packaged archives live, and what the row says about them.
 *
 * Taken from the orchestration config rather than computed here, because #269 made the
 * root configurable with `DATASET_STORAGE_DIR` -- a database and the archives it names
 * are one unit, and an API serving that database from a second checkout resolved its own
 * tree, found nothing and answered 404. Two definitions of this path would put a build's
 * output somewhere the route serving it does not look.
 */
const { DATASET_DIRECTORY: ARCHIVE_DIRECTORY, DATASET_PATH_PREFIX: ARCHIVE_PATH_PREFIX } =
    require('../config/gpu-orchestration');

/**
 * What the builder's splits are called inside the archive.
 *
 * **The screen says Train, Validation and Test; the archive has always said `train` and
 * `eval`.** Validation *is* what `val:` means, so it maps onto the directory the worker
 * already reads rather than inventing a third. Test is genuinely a third split and gets
 * its own, named in `data.yaml` where Ultralytics looks for it.
 *
 * Until this existed, `cutVideo` wrote `validation/` and `test/` directories that
 * `packageArchive` then did not include, so those frames were cut, recorded as members
 * and silently dropped.
 */
const SPLIT_DIRECTORIES = {
    train: 'train',
    eval: 'eval',
    validation: 'eval',
    test: 'test',
};

/**
 * The archive directory one split writes into.
 *
 * Refuses an unknown name rather than inventing a directory for it: an unrecognised
 * split is a request that cannot be honoured, and the failure anybody wants is the build
 * saying so, not an archive quietly missing a third of itself.
 *
 * @param {string} split - The split's name, as the builder sent it.
 * @returns {string} The directory inside the archive.
 * @throws {Error} When the name is not one the archive has a place for.
 */
function directoryFor(split) {
    const directory = SPLIT_DIRECTORIES[split];

    if (!directory) {
        throw new Error(
            `"${split}" is not a split this archive has a place for; `
            + `it holds ${Object.keys(SPLIT_DIRECTORIES).join(', ')}`
        );
    }

    return directory;
}

/**
 * How a training frame is written, and the one place that decides it.
 *
 * **JPEG, because every dataset MARP has ever trained on is JPEG.**
 * `MARE_Video_Annotations/datasets/rockfish5/train` is JPEG at about 364 KB a frame, the
 * pretrained weights everyone fine-tunes from learned on JPEG (COCO, VOC, Open Images),
 * and the source here is H.264 video that has already discarded far more detail than
 * JPEG does -- writing PNG preserves the video's own compression artifacts exactly, at
 * nearly seven times the size. Measured on the same 219 frames: 1,690 KB each as PNG
 * against 246 KB at quality 90.
 *
 * At the 50,000-frame datasets this is for, that is the difference between about 20 GB
 * and about 85 GB.
 *
 * **Quality 95 rather than 90**, so a dataset built now is not *more* compressed than the
 * ones the existing models learned on: 90 came out at 246 KB against the legacy's 364.
 *
 * **Switchable per build**, because this is a judgement about today's evidence rather
 * than a law. If somebody later finds small distant animals need lossless frames, a
 * build asks for `{format: 'png'}` and nothing else has to change.
 */
const DEFAULT_IMAGE = { format: 'jpeg', quality: 95 };

/**
 * How a classification build cuts one annotated box into one picture.
 *
 * **The mosaic tile, which is the picture a reviewer actually saw.** Isaac:
 * *"whatever the ideal is for training? i was thinking the mosaic tiles."* So the
 * classifier learns from exactly what a person judged, and MARP does not acquire a
 * second definition of what a crop of an observation is -- the geometry in
 * `service/thumbnail-geometry.js` stays the only one, and these builds are a second
 * consumer of its output rather than a second implementation of it.
 *
 * **Recorded on the dataset rather than assumed**, which was the worker's objection
 * and is the reason `datasets.crop_source` exists. Two classification datasets made
 * from different crop rules look identical in every other column; a model trained on
 * one can be traced to the pixels it learned from only if the row says which rule
 * made them.
 *
 * **Padding and squareness come with it, and are worth knowing.** The tile is the
 * box plus 10% on each side, expanded to a square, and stored at 320x320 -- so a
 * classification dataset built this way carries a little context around each animal
 * rather than a tight crop, and no aspect distortion. Ultralytics classify trains at
 * 224 by default, so 320 is above what it will ask for.
 *
 * @constant
 * @type {string}
 */
/**
 * The kinds of dataset a build can produce.
 *
 * **One list, because three places have to agree about it**: the route that refuses an
 * unknown task, the runner that branches on it, and the check constraint on
 * `datasets.task`. A fourth copy in the dashboard would be a fourth thing to keep in
 * step, which is why the route imports this rather than restating it.
 *
 * @constant
 * @type {Array<string>}
 */
const BUILD_TASKS = ['detection', 'classification', 'habitat'];

const CROP_SOURCE = 'mosaic_thumbnail';

/** The formats a build may ask for. */
const IMAGE_FORMATS = ['jpeg', 'png'];

/**
 * Settle how this build writes its frames.
 *
 * Refuses an unknown format rather than quietly falling back, because a dataset built in
 * a format nobody asked for is one somebody has to rebuild to find out.
 *
 * @param {Object} [asked] - `{format, quality}` from the job spec.
 * @returns {{format: string, quality: number, extension: string}} What to write.
 * @throws {Error} When the format is not one of {@link IMAGE_FORMATS}.
 */
function imageSettings(asked) {
    const format = String((asked && asked.format) || DEFAULT_IMAGE.format).toLowerCase();

    if (!IMAGE_FORMATS.includes(format)) {
        throw new Error(`"${format}" is not an image format this builds in; it writes ${IMAGE_FORMATS.join(' or ')}`);
    }

    const asksQuality = asked && asked.quality !== undefined && asked.quality !== null;
    const quality = asksQuality ? Number(asked.quality) : DEFAULT_IMAGE.quality;

    if (!Number.isFinite(quality) || quality < 1 || quality > 100) {
        throw new Error(`image quality must be between 1 and 100, not ${asked.quality}`);
    }

    // PNG is lossless, so a quality asked for alongside it would be ignored and the
    // asker would never know. Say so instead.
    if (format === 'png' && asksQuality) {
        throw new Error('png is lossless, so it takes no quality; drop it or ask for jpeg');
    }

    return { format, quality, extension: format === 'jpeg' ? 'jpg' : 'png' };
}

/**
 * How many frames one ffmpeg pass asks for.
 *
 * `extractFrames` builds a `select` expression with a term per frame, so the command line
 * grows with the batch: about forty characters each, against an operating-system limit
 * near 32 KB on Windows.
 *
 * **100 rather than 400, chosen for the person watching rather than for ffmpeg.** 400
 * took about ninety seconds a pass, so a four-hour build showed a number that sat still
 * for a minute and a half at a time and gave no way to tell working from wedged. A
 * hundred reports roughly every twenty seconds. The cost is one more seek into a video
 * already open on disk, which is cheap next to decoding; the command line stays near
 * 4 KB, far inside the limit.
 *
 * Found at 8,408 frames, where a build died with `spawn ENAMETOOLONG` after minutes of
 * extraction. Every build run by hand until then had been a few hundred frames, which is
 * why it had never shown.
 */
const FRAMES_PER_PASS = 400;

/**
 * The most a pass may be set to, and the reason is the command line rather than taste.
 *
 * `extractFrames` builds a `select` expression with a term per frame, measured at **33
 * characters** each for a high frame number: 400 frames is 13 KB, 600 is 19 KB, and 940
 * is 30 KB against an operating-system limit near 32 KB on Windows. 600 keeps a third of
 * the budget spare. Well below the extractor's other ceiling too -- it names its output
 * `frame-%04d`, so a pass over 9,999 frames would begin overwriting its own.
 */
const MAX_FRAMES_PER_PASS = 600;

/**
 * How far through the video one pass may reach, in frames.
 *
 * **A pass costs what it decodes, not what it keeps**, and the gap rule alone does not
 * bound that -- it caps each individual gap at {@link SEEK_RATHER_THAN_DECODE}, so the
 * span of a pass is up to `(frames - 1) x 250` and grows with the count. At 100 that is
 * already 24,750 frames of video, and a pass covering four and a half minutes is what
 * the extractor's 120-second timeout killed once before. Raising the count to 400 would
 * have taken the worst case to 66 minutes of video in one pass.
 *
 * So a pass breaks on how far it reaches as well as on how many it takes and how wide a
 * gap it crosses. 3,000 frames is two minutes at the 25 fps this footage runs at, which
 * is less than half what has been seen to time out. A dense pass never reaches it -- 400
 * contiguous frames span 400 -- so this only ever splits the sparse ones, which are
 * exactly the passes that were at risk.
 */
const MAX_PASS_SPAN = 3000;

/**
 * How many frames one ffmpeg pass asks for, which can be changed without a deploy.
 *
 * **400 because a pass got ten times shorter, not because bigger is better.** The 100
 * this replaced was chosen deliberately for the person watching rather than for ffmpeg:
 * at the speeds before `0adff93e` a hundred frames took about twenty seconds, and 400
 * took ninety, so a four-hour build showed a number that sat still for a minute and a
 * half at a time. Writing the frames directly made extraction six to nine times faster,
 * so a hundred now takes about two seconds and four hundred about eight -- a better
 * cadence than the original, from a larger number.
 *
 * **And the reason it matters is connections rather than comfort.** Every pass spawns a
 * fresh ffmpeg against a media server across the public internet. At two seconds a pass
 * the build was opening roughly ten times as many connections per minute as the design
 * assumed, and two builds died on transient connection failures the same day the speed
 * changed -- one in `ffmpeg`, one in `ffprobe`, neither reproducible, neither with any
 * other consumer of that server running. Four hundred frames a pass is four times fewer
 * rolls of that dice.
 *
 * @returns {number} Frames per pass, at least one and at most {@link MAX_FRAMES_PER_PASS}.
 */
function framesPerPass() {
    const asked = Number(process.env.DATASET_FRAMES_PER_PASS);

    if (!Number.isFinite(asked) || asked < 1) return FRAMES_PER_PASS;

    return Math.min(MAX_FRAMES_PER_PASS, Math.floor(asked));
}

/**
 * The gap past which a pass ends and the next one seeks instead.
 *
 * Decoding through a gap costs the whole gap; seeking past it costs one seek. 250 frames
 * is ten seconds at 25fps -- long enough that the seek is worth it, short enough that
 * frames of one animal stay in one pass.
 *
 * Without this a pass could span minutes of video for a hundred frames and be killed by
 * the extractor's 120-second timeout, which is exactly what happened.
 *
 * @constant
 * @type {number}
 */
const SEEK_RATHER_THAN_DECODE = 250;

/** Identifies this API to Jellyfin, the way the thumbnail path does. */
const MEDIA_CLIENT_IDENTITY = { client: 'MARP API', device: 'dataset-build' };

/**
 * The archive's `data.yaml`.
 *
 * Relative paths, pointing at where this writes the splits inside the archive. The worker
 * makes them absolute against wherever it unpacked, which is the one thing it cannot know
 * in advance (#67 R12).
 *
 * @param {Array<Object>} classes - From `vocabulary`, index order.
 * @returns {string} The file's text.
 */
function dataYaml(classes, directories = ['train', 'eval']) {
    const lines = [
        'names:',
        ...classes.map((entry) => `- ${entry.comname}`),
        `nc: ${classes.length}`,
        'train: train/images',
        'val: eval/images',
    ];

    /* Ultralytics reads `test:` and leaves it alone unless asked to evaluate against it,
       which is what a held-out split is for. Written only when there is one, so a
       two-split dataset's yaml is byte-identical to what it was before. */
    if (directories.includes('test')) lines.push('test: test/images');

    return [...lines, ''].join('\n');
}

/**
 * Split the wanted frames into passes ffmpeg can serve without timing out.
 *
 * **A pass costs what it decodes, not what it keeps.** `extractFrames` seeks to the
 * first frame and decodes forward to the last, so a hundred frames spread across a video
 * makes ffmpeg read the whole span between them. Taking a hundred *by count* produced a
 * pass covering four and a half minutes of video, which the extractor's 120-second
 * timeout killed -- after it had already produced all hundred frames.
 *
 * So a pass breaks on a gap as well as on a count. Frames within one observation are
 * contiguous; the gaps are between observations, and skipping one with a fresh seek is
 * far cheaper than decoding through it.
 *
 * Found by the real-video suite on the second thing it caught, both times in work of
 * mine that every synthetic fixture had passed.
 *
 * @param {Array<number>} wanted - Frame numbers, ascending.
 * @returns {Array<Array<number>>} The passes, in order.
 */
function passes(wanted) {
    const out = [];
    const limit = framesPerPass();
    let current = [];

    for (const frame of wanted) {
        const gap = current.length ? frame - current[current.length - 1] : 0;
        /* How far this pass would reach if it took this frame. The gap rule caps each
           step; this caps the total, which the gap rule does not -- see MAX_PASS_SPAN. */
        const span = current.length ? frame - current[0] : 0;

        if (current.length
            && (current.length >= limit || gap > SEEK_RATHER_THAN_DECODE || span > MAX_PASS_SPAN)) {
            out.push(current);
            current = [];
        }

        current.push(frame);
    }

    if (current.length) out.push(current);

    return out;
}

/**
 * Cut one video's frames and write them with their labels.
 *
 * **One ffmpeg pass for the whole video**, however many observations are in it. Opening
 * the video is the expensive part and the frames taken from it are nearly free, so a pass
 * per observation would take hours where this takes minutes.
 *
 * Frames the extractor could not produce are skipped rather than failing the build: a
 * video whose last second is truncated should cost the frames at the end, not the dataset.
 * How many were lost comes back so the caller can report it.
 *
 * @async
 * @param {Object} entry - One `extractionPlan` entry: `{split, video, frames}`.
 * @param {string} staging - The build's staging directory.
 * @param {Object} [image] - From {@link imageSettings}; how to write each frame.
 * @param {Function} [onBatch] - Called with the running count after each pass, so a
 * long video reports progress while it is still being cut rather than only when it
 * is finished. Returning exactly `false` stops the cut after that pass.
 * @returns {Promise<{written: number, missing: number}>} What it managed.
 */
/**
 * How many times a video's setup is attempted.
 *
 * More than a pass gets, because these are three small requests rather than a minute of
 * decoding -- five tries with the backoff below is about fifteen seconds in the worst
 * case, against losing an eight-minute build.
 */
const SETUP_ATTEMPTS = 5;

/**
 * Resolve a video, authenticate, and read its frame rate, retrying the network parts.
 *
 * **Three network calls that were outside the retry.** `CookieStarTest2` failed a second
 * time at `ffprobe exited 1: Connection to tcp://... failed: Error number -138` -- a
 * connection timeout, from `probeStream`, which runs before the extraction loop the pass
 * retry protects. `resolveVideoSource` and `buildDirectStreamUrl` are the same shape:
 * both reach the media server, and `buildDirectStreamUrl` authenticates on the way.
 * Protecting only the one that failed today is how the third variant is met tomorrow.
 *
 * **The media server is across the internet, not on this machine**, so a timeout is a
 * routine event rather than an exotic one -- and the build now pulls six to nine times
 * harder than it did, so it meets them far more often.
 *
 * **A missing frame rate is not retried.** It is a permanent property of the video, and
 * trying five times would spend fifteen seconds to produce a confusing message about
 * attempts when the answer would have been the same the first time.
 *
 * @async
 * @param {string} video - The video's source name.
 * @returns {Promise<{streamUrl: string, probe: Object}>}
 * @throws {Error} When the frame rate is unreadable, or every attempt failed.
 */
async function openVideo(video) {
    let last;

    for (let attempt = 1; attempt <= SETUP_ATTEMPTS; attempt++) {
        try {
            const resolved = await jellyfinRepository.resolveVideoSource(video, 1, MEDIA_CLIENT_IDENTITY);
            const streamUrl = await jellyfinRepository.buildDirectStreamUrl(resolved.item.id, MEDIA_CLIENT_IDENTITY);
            const probe = await extraction.probeStream(streamUrl);

            if (attempt > 1) logger.info(`Dataset build: ${video} opened on attempt ${attempt}.`);

            /* Outside the retry: a video that reports no frame rate will report none on
               the fifth attempt too, and its frames cannot be addressed at any speed. */
            if (!probe.fps) {
                throw Object.assign(
                    new Error(`${video} reported no frame rate, so its frames cannot be addressed.`),
                    { permanent: true }
                );
            }

            return { streamUrl, probe };
        } catch (error) {
            if (error && error.permanent) throw error;

            last = error;

            if (attempt < SETUP_ATTEMPTS) {
                logger.info(`Dataset build: ${video} could not be opened on attempt ${attempt}, `
                    + `retrying. ${error && error.message}`);

                await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
            }
        }
    }

    throw new Error(
        `${video}: could not be opened after ${SETUP_ATTEMPTS} attempts. ${last && last.message}`
    );
}

/** How many times one pass is attempted before the build gives up on it. */
const PASS_ATTEMPTS = 3;

/**
 * One ffmpeg pass, retried when the read falters, and naming the video when it does not.
 *
 * **A build at 85% should not die because one read faltered.** `CookieStarTest2` failed on
 * 2026-10-22 at 26,853 of 31,529 frames, on video 91 of 131, with the filter thread
 * returning -22 and then `Could not open encoder before EOF` -- which says no frame ever
 * reached the encoder, not that the encoder could not handle the input. The video was not
 * the problem: its pixel format is identical to the ones that worked (`yuv420p`, h264
 * Main, 1920x1080), its frames are inside its duration, and replaying its entire plan
 * through the same path afterwards produced every frame. It did not reproduce.
 *
 * **It is most likely a consequence of the speed rather than of JPEG.** Writing the frames
 * directly made extraction six to nine times faster, so a build pulls from the media
 * server that much harder and reaches the same number of passes in a fraction of the time
 * -- a transient read failure that was always possible is simply met far more often. That
 * is a guess about the cause; what is measured is that it happened once and would not
 * happen again on the same input.
 *
 * **So the pass is retried rather than the format changed.** Not a fallback to PNG: a
 * build that quietly takes the slow road for some videos and tells nobody is how the real
 * throughput stops being knowable, and PNG was not the difference anyway.
 *
 * @async
 * @param {string} streamUrl - The playable URL.
 * @param {number[]} batch - Absolute frame numbers.
 * @param {number} fps - The source's frame rate.
 * @param {string} batchDir - Where this pass writes.
 * @param {Object} image - From {@link imageSettings}.
 * @param {string} video - The video being cut, for the message if it finally fails.
 * @returns {Promise<void>}
 * @throws {Error} When every attempt failed, saying which video and which frames.
 */
async function cutPass(streamUrl, batch, fps, batchDir, image, video) {
    let last;

    for (let attempt = 1; attempt <= PASS_ATTEMPTS; attempt++) {
        try {
            await extraction.extractFrames(streamUrl, batch, fps, batchDir, image);

            if (attempt > 1) {
                logger.info(`Dataset build: ${video} frames ${batch[0]}-${batch[batch.length - 1]} `
                    + `succeeded on attempt ${attempt}.`);
            }

            return;
        } catch (error) {
            last = error;

            /* Anything already written by the attempt that failed, so a retry is not
               counted against files from the one before it -- the builder addresses
               frames by position in the directory. */
            fs.rmSync(batchDir, { recursive: true, force: true });
            fs.mkdirSync(batchDir, { recursive: true });

            if (attempt < PASS_ATTEMPTS) {
                logger.info(`Dataset build: ${video} frames ${batch[0]}-${batch[batch.length - 1]} `
                    + `failed on attempt ${attempt}, retrying. ${error && error.message}`);

                // A moment, in case whatever faltered is still faltering.
                await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
            }
        }
    }

    /* **Named.** `ffmpeg exited 4294967274` and a wall of encoder noise said nothing about
       where, and working out that it was video 91 of 131 took a query against the
       attempt's last reported phase. */
    throw new Error(
        `${video}: frames ${batch[0]}-${batch[batch.length - 1]} could not be cut after `
        + `${PASS_ATTEMPTS} attempts. ${last && last.message}`
    );
}

/**
 * A detection picture's name in the archive, without its extension.
 *
 * @param {string} video - The video it was cut from.
 * @param {number} frame - The frame.
 * @returns {string}
 */
function stemFor(video, frame) {
    return `${path.parse(video).name}_${String(frame).padStart(8, '0')}`;
}

/**
 * Every picture of a detection build that is in staging, with whom it is of (#271).
 *
 * @param {Map<string, Object>} videos - From `plan.extractionPlan`.
 * @param {string} staging - The build's staging directory.
 * @param {Object} image - From {@link imageSettings}.
 * @returns {Array<Object>} For {@link savePictures}.
 */
function detectionPictures(videos, staging, image) {
    const out = [];

    for (const entry of videos.values()) {
        const images = path.join(staging, directoryFor(entry.split), 'images');

        for (const [frame, owners] of entry.drawn || []) {
            const source = path.join(images, `${stemFor(entry.video, frame)}.${image.extension}`);

            if (fs.existsSync(source)) {
                out.push({
                    source, member: path.posix.join(directoryFor(entry.split), 'images', path.basename(source)),
                    split: entry.split, video: entry.video, framenum: frame, owners,
                });
            }
        }
    }

    return out;
}

async function cutVideo(entry, staging, image = imageSettings(), onBatch = null) {
    const directory = directoryFor(entry.split);
    const images = path.join(staging, directory, 'images');
    const labels = path.join(staging, directory, 'labels');
    const stemOf = (frame) => stemFor(entry.video, frame);

    fs.mkdirSync(images, { recursive: true });
    fs.mkdirSync(labels, { recursive: true });

    let written = 0;
    let missing = 0;

    /** Images holding each class, for this video's split. Keyed by class index. */
    const perClass = new Map();
    const tally = (lines) => {
        for (const klass of new Set(lines.map((line) => Number(line.split(' ')[0])))) {
            if (Number.isInteger(klass)) perClass.set(klass, (perClass.get(klass) || 0) + 1);
        }
    };

    /* **What a resumed build already has is not cut again** (#292). A frame is done when
       both its picture and its label are in staging -- the label is written after the
       picture lands, so the pair is the record. It is counted as written, so the totals
       come out exactly as an uninterrupted build's. A video with nothing left is not even
       opened. */
    const wanted = [];

    for (const frame of [...entry.frames.keys()].sort((a, b) => a - b)) {
        const stem = stemOf(frame);

        if (fs.existsSync(path.join(labels, `${stem}.txt`)) && fs.existsSync(path.join(images, `${stem}.${image.extension}`))) {
            written += 1;
            tally(entry.frames.get(frame));
        } else {
            wanted.push(frame);
        }
    }

    if (!wanted.length) return { written, missing, perClass };

    const { streamUrl, probe } = await openVideo(entry.video);

    const cut = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-build-'));

    try {

        /* **One pass per batch, not one pass per video.** `extractFrames` builds a
           `select` expression with a term per frame, so a video wanting 8,408 frames
           produced a command line of roughly 340 KB against a limit near 32 KB, and the
           build died with `spawn ENAMETOOLONG` after minutes of work. Every build run by
           hand before that had been a few hundred frames.

           It also keeps a second limit out of reach: the extractor names its output
           `frame-%04d.png`, so one pass over more than 9,999 frames would have begun
           overwriting its own output. A batch never comes close.

           And it makes progress move *within* a video rather than only between videos,
           which over a four-hour build is the difference between a number that climbs
           and one that sits still. */
        for (const batch of passes(wanted)) {

            // Its own directory, so position-within-batch stays the addressing.
            const batchDir = path.join(cut, String(batch[0]));

            fs.mkdirSync(batchDir, { recursive: true });

            /* **ffmpeg writes the final format, rather than PNG for sharp to re-encode.**
               That re-encode was 96% of a build: 18.7 s per hundred frames against 0.7 s
               to cut them, so a 50,000-frame build spent about two and a half hours
               converting pictures it had already decoded. Asking ffmpeg for JPEG costs
               416 ms per hundred and produces *smaller* files -- 349 KB a frame against
               430 KB, and the legacy datasets are 364 KB, so the old path was the outlier
               rather than the new one. `png` still produces PNGs and always skipped the
               re-encode anyway. */
            await cutPass(streamUrl, batch, probe.fps, batchDir, image, entry.video);

            for (let i = 0; i < batch.length; i++) {
                const frame = batch[i];
                const produced = path.join(batchDir, `frame-${String(i + 1).padStart(4, '0')}.${image.extension}`);

                if (!fs.existsSync(produced)) {
                    missing += 1;

                    continue;
                }

                /* The video's name is in the filename, not just the frame number: two
                   videos in one split both have a frame 1200, and one would overwrite
                   the other. */
                const stem = stemOf(frame);

                /* **Moved, never re-encoded.** The extractor has already written the
                   format this build asked for, so both paths are a rename now -- which is
                   also why there is no `sharp` in this file any more. */
                const destination = path.join(images, `${stem}.${image.extension}`);

                fs.renameSync(produced, destination);

                const lines = entry.frames.get(frame);

                fs.writeFileSync(path.join(labels, `${stem}.txt`), `${lines.join('\n')}\n`, 'utf8');
                written += 1;

                /* **Which species this picture holds, counted as it is written.** The
                   label lines already carry the class index as their first token, so this
                   is a counter rather than a second pass over anything.

                   **Distinct classes, not boxes.** Three urchins in one frame are three
                   lines and one picture of an urchin; counting lines would make a bar
                   longer than the number of images it claims to measure. */
                for (const klass of new Set(lines.map((line) => Number(line.split(' ')[0])))) {
                    if (!Number.isInteger(klass)) continue;

                    perClass.set(klass, (perClass.get(klass) || 0) + 1);
                }
            }

            // Converted or moved; nothing in here is wanted again, and a long video's
            // staging would otherwise hold every PNG it ever cut.
            fs.rmSync(batchDir, { recursive: true, force: true });

            /* The hook may stop the cut, not merely watch it. Cancellation used to be
               checked only between videos, so on an 8,000-frame video somebody pressing
               cancel waited minutes for a build they had already abandoned -- and the
               frames kept being written in the meantime. A pass is the natural place:
               it is seconds, and the staging directory is in a consistent state. */
            /* **Exactly `false`, not merely falsy, and that is deliberate.** A watcher
               that forgets to return anything gives `undefined`, which does not stop the
               cut -- so adding a second `onBatch` for logging cannot silently cancel
               somebody's four-hour build. Stopping is a thing a caller has to say. */
            if (onBatch && await onBatch(written) === false) {
                return { written, missing, perClass, stopped: true };
            }
        }

        return { written, missing, perClass };
    } finally {
        fs.rmSync(cut, { recursive: true, force: true });
    }
}

/**
 * How wide a track's crop is: a Mosaic tile, zoomed in on that track's box (#271). The crop
 * is the one copy a build keeps; the whole picture is read out of the archive when it is
 * opened, so nothing full-size is stored twice (Isaac, 2026-11-24).
 */
const CROP_WIDTH = 256;

/** Pictures cropped at once, so a big build is neither one at a time nor all at once. */
const PICTURE_CONCURRENCY = 8;

/**
 * The box a track's crop is cut around: its own box, or for a habitat picture the habitat
 * crop the model is trained on. Centre-origin and normalised, as `cropRectangle` takes.
 *
 * @param {Object} drawn - What the build drew for this observation on the picture.
 * @returns {{x: number, y: number, width: number, height: number}}
 */
function cropBoxOf(drawn) {
    const box = drawn && drawn.box;

    return box ? { x: box.cx, y: box.cy, width: box.w, height: box.h } : { ...HABITAT_BOX };
}

/**
 * Record every picture a build cut -- where it is in the archive, which observation each is
 * of, and what was drawn on it -- and save for each track a small crop zoomed in on its box
 * (#271), so the dataset can be reviewed in the Mosaic.
 *
 * **Never fails the build.** A crop that cannot be made is recorded without one, and
 * anything else that goes wrong is logged and the build carries on: the dataset is what was
 * asked for, and these are for looking at it. That is why the caller wraps this as well.
 *
 * @async
 * @param {Object} options - What to save.
 * @param {number} options.datasetId - The dataset being built.
 * @param {Array<Object>} options.pictures - `{source, member, split, video, framenum, owners}`:
 *   `source` is the picture in staging, `member` its name in the archive, and `owners`
 *   `[{observation_id, drawn}]`.
 * @param {Function} [options.onProgress] - Called with the count done so far.
 * @returns {Promise<{saved: number, failed: number}>} Crops made, and not made.
 */
async function savePictures({ datasetId, pictures, onProgress = null }) {
    const sharp = require('sharp');
    let saved = 0;
    let failed = 0;
    let done = 0;

    // One picture's crops. Each is its own try, so one bad box costs that tile its zoom only.
    const one = async (picture) => {
        const crops = new Map();
        let size;

        try {
            size = await sharp(picture.source).metadata();
        } catch (error) {
            failed += picture.owners.length;
            logger.warn(`Dataset ${datasetId}: ${picture.source} could not be read. ${error && error.message}`);

            return crops;
        }

        const folder = path.posix.join('pictures', String(datasetId), picture.split);

        for (const owner of picture.owners) {
            try {
                const { clamped } = geometry.cropRectangle(cropBoxOf(owner.drawn), size.width, size.height);
                const relative = path.posix.join(folder, `${path.parse(picture.source).name}_${owner.observation_id}.jpg`);

                const jpeg = await sharp(picture.source).extract(clamped)
                    .resize({ width: CROP_WIDTH, height: CROP_WIDTH, fit: 'fill' })
                    .jpeg({ quality: 80 }).toBuffer();
                await storedFiles.put('dataset-crops', path.posix.relative('pictures', relative), jpeg, 'image/jpeg');
                crops.set(owner.observation_id, {
                    crop: relative,
                    crop_rect: {
                        left: clamped.left / size.width, top: clamped.top / size.height,
                        width: clamped.width / size.width, height: clamped.height / size.height,
                    },
                });
                saved += 1;
            } catch (error) {
                failed += 1;
                logger.warn(`Dataset ${datasetId}: no crop of ${picture.source} for ${owner.observation_id}. ${error && error.message}`);
            }
        }

        return crops;
    };

    for (let at = 0; at < pictures.length; at += PICTURE_CONCURRENCY) {
        const batch = pictures.slice(at, at + PICTURE_CONCURRENCY);
        const results = await Promise.all(batch.map(one));

        await pictureRepository.recordPictures(batch.flatMap((picture, i) => picture.owners.map((owner) => {
            const crop = results[i].get(owner.observation_id) || { crop: null, crop_rect: null };

            return {
                dataset_id: datasetId,
                observation_id: owner.observation_id,
                video_source: picture.video,
                framenum: picture.framenum,
                split: picture.split,
                drawn: owner.drawn,
                archive_member: picture.member,
                crop: crop.crop,
                crop_rect: crop.crop_rect,
            };
        })));

        done += batch.length;
        if (onProgress) await onProgress(done);
    }

    return { saved, failed };
}

/**
 * Save a build's pictures without ever letting that fail the build (#271).
 *
 * @async
 * @param {Object} options - As {@link savePictures}, plus `attemptId` for progress.
 * @returns {Promise<void>}
 */
async function savePicturesQuietly({ datasetId, attemptId, pictures }) {
    try {
        const total = pictures.length;
        const result = await savePictures({
            datasetId,
            pictures,
            onProgress: (done) => buildRepository.reportProgress(attemptId, {
                phase: 'saving pictures', done, total, unit: 'frames',
            }),
        });

        logger.info(`Dataset ${datasetId}: ${result.saved} pictures saved for review, ${result.failed} not.`);
    } catch (error) {
        logger.warn(`Dataset ${datasetId}: pictures for review not saved. ${error && error.message}`);
    }
}

/**
 * Write one picture per selected observation into its split and class folder.
 *
 * **Copied, not cut.** The tile already exists: the thumbnail extractor made it when
 * a reviewer first needed to look at that observation, through the geometry in
 * `service/thumbnail-geometry.js`. So a classification build opens no video, holds no
 * Jellyfin stream and is bounded by disk rather than by anybody else's streaming
 * ceiling -- which is why it is minutes where a detection build of the same selection
 * is hours.
 *
 * **An observation with no tile is counted, never skipped quietly.** About 3% of the
 * corpus has a `failed` thumbnail -- a video that would not resolve, a frame rate that
 * disagreed -- and a build that silently wrote fewer pictures than it recorded members
 * would produce a dataset whose own row overstates it. The count comes back and the
 * caller records it.
 *
 * **The file is named for its observation.** A picture in the archive traces back to
 * the row that produced it, which is the same property the thumbnail record was built
 * for; the tile's own filename is its content hash and says nothing about where it
 * came from.
 *
 * @async
 * @param {Object} options - What to write and where.
 * @param {Array<Object>} options.wanted - From `plan.classificationPlan`.
 * @param {Map<number, Object>} options.tiles - From `buildRepository.thumbnailsFor`.
 * @param {string} options.staging - The directory the archive is built in.
 * @param {Function} [options.onProgress] - Called with the running count; returning
 * false stops the build, the way the extraction callback does.
 * @returns {Promise<{written: number, missing: number, stopped: boolean,
 * perSplit: Map<string, number>, perSplitClass: Map<string, Map<number, number>>}>}
 * What was written, counted the way the detection path counts it.
 */
async function writeCrops({ wanted, tiles, staging, onProgress = null }) {
    const perSplit = new Map();
    const perSplitClass = new Map();

    let written = 0;
    let missing = 0;
    let stopped = false;

    /* Reported every so often rather than per picture: copying a 320x320 JPEG is
       sub-millisecond, and a progress write per file would be the slow part. */
    const REPORT_EVERY = 200;

    /* Read a few ahead: with a file server each one is a request, and one at a time would be
       the slow part of the build. */
    const READ_AHEAD = 24;
    const ahead = new Map();
    const readFrom = (index) => {
        for (const { observation_id: id } of wanted.slice(index, index + READ_AHEAD)) {
            const name = tiles.get(id)?.filename;
            if (!name || ahead.has(name)) continue;
            const bytes = storedFiles.read('thumbnails', name);
            bytes.catch(() => { /* thrown where it is waited for */ });
            ahead.set(name, bytes);
        }
    };

    for (const [index, item] of wanted.entries()) {
        if (index % (READ_AHEAD / 2) === 0) readFrom(index);
        const tile = tiles.get(item.observation_id);

        /* Absent from the map means no usable tile -- failed, evicted, or never
           requested. One count for all three: what the dataset needs to say is how
           many of its observations have no picture. */
        if (!tile) {
            missing += 1;
            continue;
        }

        const bytes = await (ahead.get(tile.filename) ?? storedFiles.read('thumbnails', tile.filename));
        ahead.delete(tile.filename);

        /* **The row said ready and the file decides.** A tile can be evicted between
           the query and the copy, and a build that trusted the row would fail here
           halfway through instead of counting it. */
        if (!bytes) {
            missing += 1;
            continue;
        }

        /* **The encoded folder, never the species name.** 37 names in the catalogue
           hold a path separator, so joining the raw name here is how a class becomes
           a nested directory and trains as the wrong thing. classes.json carries the
           real name. */
        const folder = path.join(staging, item.directory, item.folder);

        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, `obs-${item.observation_id}.jpg`), bytes);

        written += 1;

        /* Counted by the split the builder named, not by the directory: `eval` and
           `validation` share a directory and are different splits, which is the same
           distinction the extraction path keeps. */
        perSplit.set(item.split, (perSplit.get(item.split) || 0) + 1);

        if (!perSplitClass.has(item.split)) perSplitClass.set(item.split, new Map());

        const into = perSplitClass.get(item.split);

        into.set(item.class_index, (into.get(item.class_index) || 0) + 1);

        if (onProgress && written % REPORT_EVERY === 0) {
            if (!await onProgress(written)) {
                stopped = true;
                break;
            }
        }
    }

    return { written, missing, stopped, perSplit, perSplitClass };
}
/**
 * Package a staging directory into one content-addressed tar.
 *
 * **Named for its own SHA-256**, so building the same dataset twice is the same file and
 * a rebuild is not a way to accumulate copies. Hashed by streaming, because the archive
 * is gigabytes and must never be held in memory.
 *
 * @param {string} staging - The directory holding the splits and `data.yaml`.
 * @returns {Promise<{path: string, sha256: string, bytes: number}>} Where it went and what it is.
 */
async function packageArchive(staging) {
    fs.mkdirSync(ARCHIVE_DIRECTORY, { recursive: true });

    const partialName = `building-${process.pid}-${Date.now()}.tar`;
    const partial = path.join(ARCHIVE_DIRECTORY, partialName);

    /* Every split directory that was actually written, not a fixed pair. The fixed pair
       is how a subset sent to Test was cut, recorded as a member and then left out of
       the tar -- the dataset claiming observations its own archive did not hold. */
    /* **Both mappings, because there are two archive shapes.** A detection archive
       holds `train`/`eval`/`test` and a `data.yaml`; a classification archive holds
       `train`/`val`/`test` and no yaml at all. Listing the union and filtering by
       what exists keeps one packaging function: a detection build has no `val`
       directory to include, and a classification build has no `data.yaml`. */
    const candidates = [...new Set([
        ...Object.values(SPLIT_DIRECTORIES),
        ...Object.values(plan.CLASSIFICATION_DIRECTORIES),
        'data.yaml',
        'classes.json',
        // A habitat build's list of what it left out and why (#287).
        'habitat-report.json',
    ])];

    const present = candidates.filter((name) => fs.existsSync(path.join(staging, name)));

    /* **A bare filename, with `cwd` set.** `tar -cf C:\\...` is read as a remote host
       called `C`, because a colon in an archive path means `host:path` to GNU tar. The
       first real build failed exactly there. `-C` takes a full path safely: it is a
       directory to change to, never parsed for a host. `package-dataset.js` writes it
       the same way for the same reason. */
    execFileSync('tar', ['-cf', partialName, '-C', staging, ...present], {
        cwd: ARCHIVE_DIRECTORY,
        stdio: 'pipe',
    });

    /* Streamed, not read. `readFileSync` on a 5 GB archive is 5 GB of heap and the
       process dies before it hashes anything -- which is the whole reason
       `package-dataset.js` streams it too. */
    const digest = crypto.createHash('sha256');
    const reader = fs.openSync(partial, 'r');
    const chunk = Buffer.alloc(1024 * 1024);

    try {
        let read = fs.readSync(reader, chunk, 0, chunk.length, null);

        while (read > 0) {
            digest.update(chunk.subarray(0, read));
            read = fs.readSync(reader, chunk, 0, chunk.length, null);
        }
    } finally {
        fs.closeSync(reader);
    }

    const sha256 = digest.digest('hex');
    const bytes = fs.statSync(partial).size;

    try {
        if (!await storedFiles.has('datasets', `${sha256}.tar`)) await storedFiles.take('datasets', `${sha256}.tar`, partial, { type: 'application/x-tar', sha256 });
    } finally {
        fs.rmSync(partial, { force: true });
    }

    return { path: `${ARCHIVE_PATH_PREFIX}/${sha256}.tar`, sha256, bytes };
}

/**
 * Build a classification dataset: one picture per annotated box, in a class folder.
 *
 * **A different archive shape, from the same selection and the same splits.**
 * Ultralytics classify takes a directory tree -- `<root>/train/<class>/*.jpg` with
 * `val/` beside it -- and has no `data.yaml`, so the folder names *are* the class
 * vocabulary. Everything before this point is shared with a detection build on
 * purpose: the same query, the same connected groups, the same frame-based
 * stratification. A crop therefore lands in the split its frame landed in, and two
 * models built from one selection are evaluated on the same held-out video. Splitting
 * the crops independently would leak two crops of one frame across both sides and
 * would also make the pair incomparable, which is the thing the dataset is for.
 *
 * **Two refusals, both before anything is written**, because each produces an archive
 * that trains and is worthless rather than one that fails:
 *
 * 1. No `train` split. **Ultralytics splits 80/20 at random when `train/` is absent**,
 *    which puts crops seconds apart on both sides and reports an accuracy that looks
 *    excellent and means nothing. The worker refuses this too; a builder that can
 *    produce it at all is the wrong place to leave the only guard.
 * 2. Nothing written at all, which is a selection whose observations have no tiles.
 *
 * @async
 * @param {Object} options - The claimed job and its settled selection.
 * @returns {Promise<Object>} What `runOne` returns for a finished or cancelled build.
 */
async function runClassificationBuild({ job, attempt, datasetId, staging, splits, classes, notes = null }) {
    const wanted = plan.classificationPlan(splits, classes);

    /* **The vocabulary with the handle each class was written as.** A classify model
       reports folder names and keeps no other list, so this is the string that will come
       back on its confusion matrix -- recorded on `dataset_classes` beside the species it
       means, so reading it back is a join rather than parsing a string MARP generated.
       `classFolderName` is pure, so the name here, the directory on disk and the entry in
       classes.json are three calls to one function rather than three conventions. */
    const labelled = classes.map((entry) => ({ ...entry, folder: plan.classFolderName(entry) }));

    if (!wanted.some((item) => item.directory === 'train')) {
        throw new Error(
            'A classification dataset must have a train split. Ultralytics splits what it '
            + 'finds 80/20 at random when train/ is missing, which puts crops of the same '
            + 'scene on both sides and reports an accuracy that means nothing.'
        );
    }

    const included = [...splits.values()].reduce((sum, rows) => sum + rows.length, 0);

    await buildRepository.recordSelection({
        datasetId,
        observations: included,
        classes: classes.length,
        notes,
    });

    await buildRepository.reportProgress(attempt.id, { phase: 'reading tiles', unit: 'crops' });

    const tiles = await buildRepository.thumbnailsFor(wanted.map((item) => item.observation_id));

    await buildRepository.reportProgress(attempt.id, {
        phase: 'cutting', done: 0, total: wanted.length, unit: 'crops',
    });

    const cut = await writeCrops({
        wanted,
        tiles,
        staging,
        onProgress: async (soFar) => {
            await buildRepository.reportProgress(attempt.id, {
                phase: 'cutting', done: soFar, total: wanted.length, unit: 'crops',
            });

            return !await buildRepository.isCancelled(job.id);
        },
    });

    if (cut.stopped) {
        await buildRepository.failBuild({
            jobId: job.id,
            attemptId: attempt.id,
            datasetId,
            reason: 'Cancelled while cutting.',
            cancelled: true,
        });

        return { cancelled: true, jobId: job.id };
    }

    if (!cut.written) {
        throw new Error(
            'None of these observations has a mosaic tile, so there is nothing to train on. '
            + 'Thumbnails are extracted when an observation is first reviewed; a selection of '
            + 'observations nobody has looked at yet has no pictures.'
        );
    }

    await buildRepository.reportProgress(attempt.id, {
        phase: 'packaging', done: cut.written, total: wanted.length, unit: 'crops',
    });

    /* **The vocabulary, in MARP's own words, as data.** The folder names are encoded
       handles -- a species name is not a filesystem-safe string -- so without this the
       archive states its classes only in a form nothing can read back. Written from the
       same `classes` array that `recordBuild` writes to `dataset_classes` a moment later,
       so the file and the rows cannot disagree about what class 2 is. */
    fs.writeFileSync(path.join(staging, 'classes.json'), plan.classesJson(classes, CROP_SOURCE), 'utf8');

    const archive = await packageArchive(staging);

    /* **Members are what was selected, not what was written**, exactly as the detection
       path records them: an observation whose tile is missing was still chosen by the
       query, and `num_samples` beside it is the picture count. The two numbers
       disagreeing is the fact worth keeping -- it is how a reader sees that 3% of a
       selection had no thumbnail. */
    const members = [];

    for (const [split, rows] of splits) {
        for (const row of rows) members.push({ observation_id: row.observation_id, split });
    }

    await buildRepository.recordBuild({
        jobId: job.id,
        attemptId: attempt.id,
        datasetId,
        members,
        classes: labelled,
        archive,
        frames: cut.written,
        observations: members.length,
        splitImages: cut.perSplit,
        splitClassImages: cut.perSplitClass,
        task: 'classification',
        cropSource: CROP_SOURCE,
    });

    if (cut.missing) {
        logger.info(
            `dataset ${datasetId}: ${cut.missing} of ${wanted.length} selected observations `
            + 'had no usable mosaic tile and are not in the archive'
        );
    }

    return { jobId: job.id, datasetId, written: cut.written, missing: cut.missing };
}

/**
 * Build a habitat dataset: frames every 10 s inside promoted habitat stretches (#287).
 *
 * The frames, labels and dive splits are `habitat-dataset-select.js`'s; this cuts them.
 * The archive is what the habitat trainer reads: `classes.json`, a list of substrate names,
 * and per split `images/` beside a `labels.csv` of image then a 0/1 column per substrate.
 *
 * **Non-seabed frames are cut, looked at and thrown out**, and listed in
 * `habitat-report.json` with their reason, beside the sessions left out because their
 * times drift within a file. The list travels in the archive so whoever trains on it can
 * see what is not there.
 *
 * **Each frame is named for its session as well as its video**: two sessions of one dive
 * can name the same moment, each with its own labels.
 *
 * @async
 * @param {Object} options - The claimed job: `{job, attempt, datasetId, staging, image, spec}`.
 * @param {Function} release - Hands the build back for a shutdown.
 * @returns {Promise<Object>} What `runOne` returns for a finished or cancelled build.
 */
async function runHabitatBuild({ job, attempt, datasetId, staging, image, spec }, release) {
    const rows = await habitatSelect.stretchesForBuild(spec);
    const { frames, members, drifting } = habitatSelect.selectFrames(rows);

    if (!frames.length) {
        throw new Error('Those filters match no promoted habitat stretch long enough to take a frame from.');
    }

    // Only the substrates some frame holds: a class with no examples cannot be learned.
    const used = SUBSTRATES.filter((name, i) => frames.some((f) => f.labels[i]));
    const columns = used.map((name) => SUBSTRATES.indexOf(name));
    const classes = await habitatSelect.habitatClassesFor(used);

    await buildRepository.recordSelection({ datasetId, observations: members.size, classes: classes.length });

    const byVideo = new Map();
    for (const frame of frames) {
        if (!byVideo.has(frame.video)) byVideo.set(frame.video, []);
        byVideo.get(frame.video).push(frame);
    }

    const total = frames.length;
    const stemOf = (frame, number) => `${frame.session_id}_${path.parse(frame.video).name}_${String(number).padStart(8, '0')}`;
    const kept = [];
    const rejected = [];
    let missing = 0;
    let flaggedOut = 0;
    let at = 0;

    const stop = async (where) => {
        if (live.stopping && !await buildRepository.isCancelled(job.id)) return release();
        await buildRepository.failBuild({
            jobId: job.id, attemptId: attempt.id, datasetId, reason: `Cancelled while ${where}.`, cancelled: true,
        });
        return { cancelled: true, jobId: job.id };
    };
    const stopping = async () => live.stopping || buildRepository.isCancelled(job.id);

    for (const [video, wanted] of byVideo) {
        at += 1;
        const phase = `extracting ${at}/${byVideo.size}`;
        await buildRepository.reportProgress(attempt.id, { phase, done: kept.length + rejected.length, total, unit: 'frames' });
        if (await stopping()) return stop('extracting');

        // Opened first: a frame's number needs the video's frame rate.
        const opened = await openVideo(video);

        /* A frame already in staging from a run handed back for a shutdown is kept (#292);
           one thrown out last time is cut and thrown out again. */
        const pending = [];
        for (const frame of wanted) {
            const split = path.join(staging, frame.split, 'images');
            fs.mkdirSync(split, { recursive: true });
            const number = Math.round((frame.positionMs * opened.probe.fps) / 1000);
            // A picture a reviewer flagged is never cut (#271).
            if (frame.flagged && frame.flagged.has(number)) {
                flaggedOut += 1;
                continue;
            }
            const item ={ frame, number, file: path.join(split, `${stemOf(frame, number)}.${image.extension}`) };
            if (fs.existsSync(item.file)) kept.push(item);
            else pending.push(item);
        }
        if (!pending.length) continue;

        const byNumber = new Map();
        for (const item of pending) {
            if (!byNumber.has(item.number)) byNumber.set(item.number, []);
            byNumber.get(item.number).push(item);
        }

        const cut = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-habitat-'));
        try {
            for (const batch of passes([...byNumber.keys()].sort((a, b) => a - b))) {
                const batchDir = path.join(cut, String(batch[0]));
                fs.mkdirSync(batchDir, { recursive: true });
                await cutPass(opened.streamUrl, batch, opened.probe.fps, batchDir, image, video);

                for (let i = 0; i < batch.length; i += 1) {
                    const produced = path.join(batchDir, `frame-${String(i + 1).padStart(4, '0')}.${image.extension}`);
                    const items = byNumber.get(batch[i]);
                    if (!fs.existsSync(produced)) {
                        missing += items.length;
                        continue;
                    }

                    const reason = await habitatSelect.rejectionFor(produced);
                    for (const item of items) {
                        if (reason) {
                            rejected.push({ session_id: item.frame.session_id, video, position_ms: item.frame.positionMs, reason });
                        } else {
                            fs.copyFileSync(produced, item.file);
                            kept.push(item);
                        }
                    }
                }
                fs.rmSync(batchDir, { recursive: true, force: true });

                await buildRepository.reportProgress(attempt.id, { phase, done: kept.length + rejected.length, total, unit: 'frames' });
                if (await stopping()) return stop('extracting');
            }
        } finally {
            fs.rmSync(cut, { recursive: true, force: true });
        }
    }

    if (!kept.length) {
        throw new Error('No seabed frame could be cut from any of the videos these stretches name.');
    }

    await buildRepository.reportProgress(attempt.id, { phase: 'packaging', done: kept.length, total, unit: 'frames' });

    const splitImages = new Map();
    const splitClassImages = new Map();
    const csv = new Map();
    for (const { frame, file } of kept) {
        const labels = columns.map((c) => frame.labels[c]);
        if (!csv.has(frame.split)) csv.set(frame.split, [['image', ...used].join(',')]);
        csv.get(frame.split).push([`images/${path.basename(file)}`, ...labels].join(','));

        splitImages.set(frame.split, (splitImages.get(frame.split) || 0) + 1);
        if (!splitClassImages.has(frame.split)) splitClassImages.set(frame.split, new Map());
        const into = splitClassImages.get(frame.split);
        labels.forEach((on, k) => { if (on) into.set(k, (into.get(k) || 0) + 1); });
    }
    for (const [split, lines] of csv) {
        fs.writeFileSync(path.join(staging, split, 'labels.csv'), `${lines.join('\n')}\n`, 'utf8');
    }
    fs.writeFileSync(path.join(staging, 'classes.json'), `${JSON.stringify(used)}\n`, 'utf8');
    fs.writeFileSync(path.join(staging, 'habitat-report.json'), `${JSON.stringify({
        frames: kept.length, rejected, drifting_sessions: drifting, not_cut: missing, flagged_out: flaggedOut,
    }, null, 2)}\n`, 'utf8');

    const archive = await packageArchive(staging);

    // Each picture is every covering stretch's, labelled as the archive labels it (#271).
    await savePicturesQuietly({
        datasetId,
        attemptId: attempt.id,
        pictures: kept.map(({ frame, number, file }) => ({
            source: file,
            member: path.posix.join(frame.split, 'images', path.basename(file)),
            split: frame.split,
            video: frame.video,
            framenum: number,
            owners: (frame.covering || []).map((id) => ({
                observation_id: id,
                drawn: { labels: used.filter((name, k) => frame.labels[columns[k]]) },
            })),
        })),
    });

    await buildRepository.recordBuild({
        jobId: job.id,
        attemptId: attempt.id,
        datasetId,
        members: [...members].map(([observation_id, split]) => ({ observation_id, split })),
        classes,
        archive,
        frames: kept.length,
        observations: members.size,
        splitImages,
        splitClassImages,
        task: 'habitat',
    });

    logger.info(`Habitat dataset ${datasetId} built: ${kept.length} frames, ${rejected.length} thrown out, `
        + `${drifting.length} sessions left out for drifting times, ${archive.sha256.slice(0, 12)}`);

    return { jobId: job.id, datasetId, images: kept.length, rejected: rejected.length, drifting: drifting.length, missing, archive };
}

/**
 * The observations a build selects, placed in their splits.
 *
 * Pulled out of {@link runOne} so the estimate on the build flow runs the same selection
 * the build will (#296): an estimate made any other way is a second answer that can
 * disagree with the first.
 *
 * **Whole dive-lines, and the held-out ones go to `test`** (#268 R1, R2). A subset still
 * names its split or its shares; what moves is the unit -- a dive-line rather than a
 * stretch of frames -- and a held-out line goes to `test` whatever was asked. `test`
 * holds nothing else: other lines asked for it go to validation (A8).
 *
 * @async
 * @param {Object} spec - The build's spec: `subsets`, or `filters` and `splits`.
 * @returns {Promise<{rows: Array<Object>, splits: Map<string, Array<Object>>,
 *   heldOut: Object, validation: Object, notes: ?string}>} `heldOut` from
 *   `plan.heldOutSummary`; `validation.missing` from `plan.validationGaps`; `notes` is
 *   what the dataset should say about both, or null when there is nothing to say.
 */
async function selectSplits(spec) {
    /* Two shapes, because the builder has two. A dashboard build is a union of
       queries each sent to a split by the person assembling it, and the splits it
       declared are honoured. A build that only named filters gets the ratios. */
    let rows;
    let splits;

    // Read once per build, so every subset is split against the same list.
    const heldOut = plan.heldOutKeys(await buildRepository.heldOutDiveLines());

    /* Whether anybody asked for `test`, so the notes can say where those went, and for
       validation at all, so a species left without it is named rather than noticed. A
       test share folds into validation, so asking for test asks for validation too. */
    let askedForTest = false;
    let askedForEval = false;
    const evalAsked = (shares) => ['eval', 'validation', 'test'].some((name) => Number((shares || {})[name]) > 0);

    if (Array.isArray(spec.subsets) && spec.subsets.length) {
        const selected = [];

        for (const subset of spec.subsets) {
            const matched = await mosaicRepository.selectForBuild({ filters: subset.filters || {} });

            /* **A subset either names a split or names shares.** "These dives into
               train" and "divide this query 70/20/10" are both things somebody says,
               and a builder that only understood the first made them run the same
               query three times to say the second. Shares are divided here, before
               the subsets are reconciled, so the first-assignment rule still settles
               an observation two subsets both matched. */
            if (subset.shares && Object.keys(subset.shares).length) {
                if (Number(subset.shares.test) > 0) askedForTest = true;
                if (evalAsked(subset.shares)) askedForEval = true;

                const divided = plan.splitByDiveLine(matched, subset.shares, heldOut);

                for (const [split, rowsIn] of divided) selected.push({ split, rows: rowsIn });
            } else {
                if (subset.split === 'test') askedForTest = true;
                if (['eval', 'validation', 'test'].includes(subset.split)) askedForEval = true;

                selected.push({ split: subset.split || 'train', rows: matched });
            }
        }

        splits = plan.assignFromSubsets(selected, heldOut);
        rows = [...splits.values()].flat();
    } else {
        const ratios = spec.splits || { train: 0.8, eval: 0.2 };

        if (Number(ratios.test) > 0) askedForTest = true;
        if (evalAsked(ratios)) askedForEval = true;

        rows = await mosaicRepository.selectForBuild({ filters: spec.filters || {} });
        splits = plan.splitByDiveLine(rows, ratios, heldOut);
    }

    await markUnboxed(rows);

    const summary = plan.heldOutSummary(splits, heldOut);

    // Each species with no validation tracks, by name and why (A10).
    const missing = askedForEval ? plan.validationGaps(splits) : [];
    const notes = [
        summary.message,
        askedForTest
            ? 'Test holds only the held-out dive-lines; observations asked for test from other lines went to validation.'
            : null,
        plan.validationGapNote(missing),
    ].filter(Boolean);

    return {
        rows,
        splits,
        heldOut: summary,
        validation: { missing },
        notes: notes.length ? notes.join(' ') : null,
    };
}

/**
 * Mark the pictures no build may take because an animal of the dataset's species is in them
 * without a box (#271).
 *
 * Isaac, 2026-11-24: "if something is not reviewed, it shouldn't end up in the data set at
 * all." A build takes only the tracks it selected -- promoted ones -- but a picture can also
 * show a track it did not: one nobody has reviewed yet, or one left out for another reason.
 * That animal would be in the picture with no box, and YOLO learns it as background. So any
 * frame another annotation of the dataset's species covers is left out, for every animal in
 * it. **Whatever the other annotation's own state**: an animal excluded for a loose box is
 * still an animal on the picture with no box.
 *
 * @async
 * @param {Array<Object>} rows - The selected rows; each in a video with such frames gets
 *   `unboxed_frames`, which `plan.blockedFrames` reads.
 * @returns {Promise<void>}
 */
async function markUnboxed(rows) {
    if (!rows.length) return;

    const videos = [...new Set(rows.map((row) => row.video_source))];
    const species = [...new Set(rows.map((row) => Number(row.species_id)))];
    const others = await mosaicRepository.unselectedForBuild(
        videos, species, rows.map((row) => Number(row.observation_id))
    );
    const byVideo = new Map();

    for (const other of others) {
        if (!byVideo.has(other.video_source)) byVideo.set(other.video_source, new Set());
        for (const frame of plan.framesWithBox(other)) byVideo.get(other.video_source).add(frame);
    }

    // One array per video, shared by its rows: the blocking is per video anyway.
    const frames = new Map([...byVideo].map(([video, set]) => [video, [...set]]));

    for (const row of rows) {
        if (frames.has(row.video_source)) row.unboxed_frames = frames.get(row.video_source);
    }
}

/**
 * What a build would cut, worked out without cutting it.
 *
 * `POST /dataset/build/estimate`. The same selection and the same plan as the build, so
 * the number on the build flow is what the build plans to cut (#296).
 *
 * @async
 * @param {Object} spec - The build's body: `subsets` or `filters`, `splits`, `sampling`.
 * @param {?Object} sampling - Already checked by `samplingSettings`; null for every frame.
 * @returns {Promise<Object>} From `estimateBuild`.
 */
async function estimate(spec, sampling) {
    const { rows, splits, heldOut, validation, notes } = await selectSplits(spec);

    /* `held_out` and `notes` ride beside the counts so the build flow can say, before
       anything is queued, that a selection has no held-out line to score on (R6). */
    if (!rows.length) {
        return {
            observations: 0, images: 0, every_frame: 0, per_split: {}, per_class: [], held_out: heldOut, validation, notes,
        };
    }

    return { ...plan.estimateBuild(splits, plan.vocabulary(rows), sampling), held_out: heldOut, validation, notes };
}

/**
 * Run one queued build, if there is one.
 *
 * Returns what happened rather than throwing, because the caller is a loop and a build
 * that failed is not a reason to stop taking the next one.
 *
 * **Cancellation is checked between videos.** The thing being interrupted is an ffmpeg
 * pass, and the useful place to stop is between two of them: stopping mid-pass leaves a
 * half-written frame to clean up and saves seconds.
 *
 * @async
 * @returns {Promise<?Object>} What it did, or null when nothing was queued.
 */
async function runOne() {
    const claimed = await buildRepository.claimBuild();

    if (!claimed) return null;

    const { job, attempt } = claimed;
    const spec = job.spec || {};
    const datasetId = spec.dataset_id;

    /* **Staged where a restart can find it** (#292): keyed by the job, under the API's own
       storage, rather than a fresh temp directory each time. A build resumed after a
       restart picks up the frames the last run cut. */
    const staging = stagingFor(job.id);

    fs.mkdirSync(staging, { recursive: true });

    /* Renewed on a timer, not only on progress: packaging an archive reports nothing for
       minutes, and a two-minute lease must not lapse under a build that is working. */
    const keepAlive = setInterval(() => {
        buildRepository.extendBuildLease(attempt.id).catch(() => { /* the next report renews it */ });
    }, BUILD_KEEP_ALIVE_MS);

    if (keepAlive.unref) keepAlive.unref();

    /** Set when the build was handed back for a shutdown, so its staging is kept. */
    let released = false;

    /** Hand the build back at a safe boundary because the API is shutting down. */
    const release = async () => {
        released = true;
        await buildRepository.releaseBuild({ jobId: job.id, attemptId: attempt.id });
        logger.info(`Dataset build ${job.id} handed back for the shutdown; it resumes from its staging.`);

        return { released: true, jobId: job.id, datasetId };
    };

    try {
        /* Settled before anything is cut, so a bad format fails in a second rather than
           after an hour of extraction. */
        const image = imageSettings(spec.image);

        await buildRepository.reportProgress(attempt.id, { phase: 'selecting', unit: 'frames' });

        // A habitat build chooses its own frames and splits from habitat stretches (#287).
        if (spec.task === 'habitat') {
            return await runHabitatBuild({ job, attempt, datasetId, staging, image, spec }, release);
        }

        const { rows, splits, notes } = await selectSplits(spec);

        if (!rows.length) {
            throw new Error('Those filters match no promoted observation with keyframes and a species.');
        }

        const classes = plan.vocabulary(rows);

        /* **The task decides the archive shape, and it is asked for rather than
           inferred.** A build that guessed from the selection would be guessing: the
           same observations make a perfectly good detection dataset and a perfectly
           good classification one, and which is wanted is a thing somebody chose.
           Anything that is not classification is detection, which is what every
           build before this one was. */
        if (spec.task === 'classification') {
            return await runClassificationBuild({
                job, attempt, datasetId, staging, splits, classes, notes,
            });
        }

        /* Sampled when the spec says so (#296); a spec from before it has no `sampling`
           and cuts every frame, as it did when it was queued. */
        const videos = plan.extractionPlan(splits, classes, spec.sampling || null);
        const total = [...videos.values()].reduce((sum, entry) => sum + entry.frames.size, 0);

        /* **Counted off `splits`, the same way the membership rows are built at the end.**
           Not `rows.length`: in the subsets branch those are the same number, but taking
           it from the thing `recordBuild` also walks means the figure written here and
           the one written when the build finishes cannot drift apart -- they are one
           count made twice rather than two counts that ought to agree. */
        const included = [...splits.values()].reduce((sum, rowsIn) => sum + rowsIn.length, 0);

        /* Selection is done, so these two are final. They used to be written only by
           `recordBuild`, which meant Observations and Classes stayed blank for the hours a
           build spends cutting frames -- beside a frame count that was visibly climbing. */
        await buildRepository.recordSelection({
            datasetId,
            observations: included,
            classes: classes.length,
            notes,
        });

        await buildRepository.reportProgress(attempt.id, {
            phase: 'extracting', done: 0, total, unit: 'frames',
        });

        let done = 0;
        let missing = 0;
        let at = 0;

        /** Images written, per split, so the Composition panel need not count them later. */
        const perSplit = new Map();

        /** And per class within each split, which is what the per-species bars measure. */
        const perSplitClass = new Map();

        const total_videos = videos.size;

        for (const entry of videos.values()) {
            at += 1;

            /* **Which video, and how far through the list.** A build sits on one video
               for minutes and reports only when a pass finishes, so without this the
               screen is a number that does not move and no way to tell working from
               wedged. Isaac, watching one: "i can't really tell if it's still running
               or not... maybe seeing what video it is currently looking at".

               `progress_phase` is varchar(64) and a Jellyfin filename is long, so the
               name is trimmed from the left -- the end of these names is the timestamp
               that distinguishes them, and the start is the survey prefix every one of
               them shares. */
            const name = path.parse(entry.video).name;
            const room = 64 - `extracting  ${at}/${total_videos}  `.length;
            const shown = name.length > room ? `…${name.slice(-(room - 1))}` : name;
            const phase = `extracting ${at}/${total_videos} ${shown}`;

            await buildRepository.reportProgress(attempt.id, {
                phase, done, total, unit: 'frames',
            });
            if (live.stopping) return await release();
            if (await buildRepository.isCancelled(job.id)) {
                await buildRepository.failBuild({
                    jobId: job.id,
                    attemptId: attempt.id,
                    datasetId,
                    reason: 'Cancelled while extracting.',
                    cancelled: true,
                });

                return { cancelled: true, jobId: job.id };
            }

            /* Reported per batch rather than per video: one video can hold thousands of
               frames, and a reader watching a four-hour build needs the number to move
               before the video it is on is finished. `done` is the count before this
               video; the batch reports its own running total on top. */
            const before = done;
            const cut = await cutVideo(entry, staging, image, async (soFar) => {
                await buildRepository.reportProgress(
                    attempt.id, { phase, done: before + soFar, total, unit: 'frames' }
                );

                // Checked per pass rather than per video: a long video is minutes, and
                // somebody who pressed cancel should not wait out the rest of it. A
                // shutdown stops at the same boundary.
                if (live.stopping) return false;

                return !await buildRepository.isCancelled(job.id);
            });

            done += cut.written;
            missing += cut.missing;

            /* **Per split, from what was actually written.** `cut.written` counts files
               the extractor produced and this pass then wrote, so frames lost to a
               truncated video are already excluded -- which is the number the panel
               should show, not what the plan intended. Attributed by the entry's own
               split rather than by the archive directory, because `validation` and `eval`
               share a directory and the two are different splits. */
            perSplit.set(entry.split, (perSplit.get(entry.split) || 0) + cut.written);

            /* Per split and per class, so a species that appears in three videos of the
               same split adds up rather than overwriting. */
            if (!perSplitClass.has(entry.split)) perSplitClass.set(entry.split, new Map());

            const into = perSplitClass.get(entry.split);

            for (const [klass, count] of cut.perClass || []) {
                into.set(klass, (into.get(klass) || 0) + count);
            }

            if (cut.stopped && live.stopping && !await buildRepository.isCancelled(job.id)) {
                return await release();
            }

            if (cut.stopped) {
                await buildRepository.failBuild({
                    jobId: job.id,
                    attemptId: attempt.id,
                    datasetId,
                    reason: 'Cancelled while extracting.',
                    cancelled: true,
                });

                return { cancelled: true, jobId: job.id };
            }

            await buildRepository.reportProgress(attempt.id, {
                phase, done, total, unit: 'frames',
            });
        }

        if (!done) {
            throw new Error('No frame could be cut from any of the videos these observations name.');
        }

        const written = [...new Set([...splits.keys()].map(directoryFor))];

        fs.writeFileSync(path.join(staging, 'data.yaml'), dataYaml(classes, written), 'utf8');

        await buildRepository.reportProgress(attempt.id, { phase: 'packaging', done, total, unit: 'frames' });

        const archive = await packageArchive(staging);

        // Before the dataset is ready, so a ready dataset can be reviewed straight away.
        await savePicturesQuietly({ datasetId, attemptId: attempt.id, pictures: detectionPictures(videos, staging, image) });

        const members = [];

        for (const [split, included] of splits) {
            for (const row of included) members.push({ observation_id: row.observation_id, split });
        }

        await buildRepository.recordBuild({
            jobId: job.id,
            attemptId: attempt.id,
            datasetId,
            members,
            classes,
            archive,
            /* Two different numbers, recorded as two. `num_samples` has meant *images*
               since before MARP built datasets -- `scripts/package-dataset.js` writes
               it, which is why rockfish5 is known as 11,845 images -- so redefining it
               would leave one column meaning images on every legacy row and something
               else on every new one, with nothing to tell them apart. The observation
               count is the genuinely new fact and gets the new column. */
            frames: done,
            observations: members.length,
            splitImages: perSplit,
            /* Class indices here; `recordBuild` turns them into species using the same
               vocabulary it is writing, so the two cannot disagree about what class 2 is. */
            splitClassImages: perSplitClass,
        });

        logger.info(`Dataset ${datasetId} built: ${done} images, ${classes.length} classes, `
            + `${archive.sha256.slice(0, 12)}`);

        return { jobId: job.id, datasetId, images: done, missing, classes: classes.length, archive };
    } catch (error) {
        await buildRepository.failBuild({
            jobId: job.id,
            attemptId: attempt.id,
            datasetId,
            reason: String(error && error.message ? error.message : error).slice(0, 2000),
        });

        logger.error(`Dataset build ${job.id} failed: ${error && error.message}`);

        return { jobId: job.id, datasetId, failed: true, reason: error && error.message };
    } finally {
        clearInterval(keepAlive);

        /* Gigabytes of frames, removed once the build has an outcome -- built, failed or
           cancelled. Kept when it was handed back for a shutdown: that is what it resumes
           from. A process that is killed outright never gets here, and its staging is
           kept by the same token. */
        if (!released) fs.rmSync(staging, { recursive: true, force: true });
    }
}

/** Where builds stage, one directory per job, beside the archives (#292). */
const STAGING_DIRECTORY = process.env.DATASET_STAGING_DIR
    || path.join(path.dirname(ARCHIVE_DIRECTORY), 'dataset-staging');

/** How often a running build renews its lease, in milliseconds. */
const BUILD_KEEP_ALIVE_MS = 30000;

/**
 * A job's staging directory.
 *
 * @param {number} jobId - The build job.
 * @returns {string}
 */
function stagingFor(jobId) {
    return path.join(STAGING_DIRECTORY, `job-${jobId}`);
}

/**
 * Remove staging nothing will resume (#292).
 *
 * A job's directory stays while the job is queued or running, which is when a resume can
 * use it; anything else -- built, failed, cancelled, deleted -- goes. So do the temp
 * directories builds staged into before staging was durable (`marp-dataset-*`), which no
 * build can ever find again: one held 9.8 GB after a restart.
 *
 * @async
 * @returns {Promise<number>} How many directories were removed.
 */
async function sweepStaging() {
    let removed = 0;
    const keep = await buildRepository.liveBuildJobIds();

    if (fs.existsSync(STAGING_DIRECTORY)) {
        for (const name of fs.readdirSync(STAGING_DIRECTORY)) {
            const id = Number((name.match(/^job-(\d+)$/) || [])[1]);

            if (!id || keep.has(id)) continue;

            fs.rmSync(path.join(STAGING_DIRECTORY, name), { recursive: true, force: true });
            removed += 1;
        }
    }

    for (const name of fs.readdirSync(os.tmpdir())) {
        if (!name.startsWith('marp-dataset-')) continue;

        fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
        removed += 1;
    }

    if (removed) logger.info(`Removed ${removed} dataset staging director${removed === 1 ? 'y' : 'ies'} nothing will resume.`);

    return removed;
}

/** The poller's own state. `inFlight` is how many builds are running right now. */
const live = { started: false, timer: null, inFlight: 0, stopping: false };

/** How long to wait before looking for another build when there was none. */
const IDLE_MS = 15000;

/** How many builds run at once when nothing says otherwise. */
const DEFAULT_CONCURRENCY = 2;

/**
 * How many builds may run at once.
 *
 * **Read per tick rather than captured at startup**, which is the point of it being an
 * environment variable at all: Isaac asked for two or three *"and see how Jellyfin
 * copes"*, and a judgement formed by watching is worth nothing if changing it means
 * editing code. Restarting the API picks up a new value; nothing here caches it.
 *
 * **Two by default, and the reason is a media server rather than this process.** A build
 * holds one Jellyfin stream at a time -- `cutVideo` walks its videos in order and each
 * pass awaits the one before it -- so the ceiling here is very nearly a count of streams
 * MARP adds to whatever the thumbnail extractor is already pulling. That extractor runs
 * its own fan-out up to `MAX_CONCURRENT_STREAMS`, and the two numbers are not connected:
 * there is no shared limiter, so they add rather than divide a budget.
 *
 * A value below one would stop builds silently, which `DATASET_BUILDS=off` already says
 * out loud and means on purpose, so anything unparseable or less than one falls back to
 * the default instead.
 *
 * @returns {number} The ceiling, at least one.
 */
function concurrency() {
    const asked = Number(process.env.DATASET_BUILD_CONCURRENCY);

    return Number.isFinite(asked) && asked >= 1 ? Math.floor(asked) : DEFAULT_CONCURRENCY;
}

/**
 * Put the next tick on the clock, replacing whatever was pending.
 *
 * One timer, so a build finishing can bring the next tick forward without leaving the
 * idle one behind to fire as well.
 *
 * @param {number} delay - Milliseconds.
 * @returns {void}
 */
function schedule(delay) {
    if (!live.started) return;

    if (live.timer) clearTimeout(live.timer);

    live.timer = setTimeout(loop, delay);

    /* Does not hold the process open. A fifteen-second timer that did would make every
       `node` script that loaded this module hang on exit. */
    if (live.timer.unref) live.timer.unref();
}

/**
 * Take builds as they are queued, up to {@link concurrency} at once.
 *
 * **It used to be one at a time, and that was a decision rather than a limitation**: a
 * build is a second consumer of the media server the thumbnail extractor already loads,
 * and it stages tens of gigabytes. Isaac asked for two or three so he can watch what
 * Jellyfin does with it, which is the only way that number gets settled.
 *
 * **The runs are not awaited here.** A build is hours; a tick that waited for one could
 * not start a second. Each is tracked only by the count it increments, and a run
 * finishing brings the next tick forward so a queue drains without waiting out an idle
 * interval.
 *
 * Never throws out of the loop. `runOne` already turns a failed build into a failed row,
 * so anything reaching here is a bug in the loop itself and stopping the poller over it
 * would silently end dataset building until somebody restarted the API.
 *
 * @async
 * @returns {Promise<void>}
 */
async function loop() {
    if (!live.started) return;

    try {
        /* Before taking new work, return anything a dead process left behind. A build
           abandoned by a restart sits `running` with nobody running it, and the dataset
           sits `building` for ever -- which is what the first fifty-minute build did,
           three times, while `npm run dev` restarted on file changes.

           **Safe with several builds live**, and that was checked rather than assumed:
           it reclaims on `lease_expires_at < NOW()`, and `reportProgress` pushes that an
           hour out on every report. A slow build is still a reporting build. */
        await buildRepository.reclaimAbandonedBuilds();

        /* And settle anything cancelled that no runner is going to notice. A build
           cancelled while still queued has nobody to tell -- `claimBuild` only looks at
           `queued` jobs, so it is never picked up and never reaches `failBuild` -- and
           its dataset would say `building` for ever. Here rather than at the moment of
           cancelling, because this also catches a cancel made from the Jobs screen or a
           script, which know nothing about datasets. */
        await buildRepository.settleCancelledBuilds();
    } catch (error) {
        logger.error(`Dataset build loop: ${error && error.message}`);
    }

    /* Fill the remaining slots. `runOne` claims with `FOR UPDATE SKIP LOCKED`, so two
       starts in the same tick take two different jobs or the second takes none -- they
       cannot both claim the same one. Starting them in one tick rather than one per tick
       is what lets a queue of three reach the ceiling immediately. */
    while (live.started && live.inFlight < concurrency()) {
        live.inFlight += 1;

        runOne()
            .catch((error) => {
                logger.error(`Dataset build: ${error && error.message}`);

                return null;
            })
            .then((result) => {
                live.inFlight -= 1;

                /* **Only when it actually built something.** A run that claimed nothing
                   has just told us the queue is empty, and bringing the next tick
                   forward on that would spin: an empty queue would start runs, find
                   nothing, reschedule at zero and do it again as fast as the database
                   could answer. When one really did finish, a slot is free and the next
                   build should not wait out the idle interval for it. */
                if (result) schedule(0);
            });
    }

    schedule(IDLE_MS);
}

/**
 * Start taking queued builds.
 *
 * @returns {{started: boolean}} Whether the poller is now running.
 */
function start() {
    if (live.started) return { started: true };

    /* **An off switch, because this poller claims work and nothing else here does.**
       Before #268 an API beside a test run only ever read, so a developer's dev server
       and `npm test` against one database did not interfere. Now any suite that inserts
       a queued build is racing a poller that will claim it within fifteen seconds --
       open an attempt, write an event -- and the corpus guard then reports the *test
       file* as having changed the database, which is a long way from the cause. It
       happened, to a suite that had done nothing wrong.

       `DATASET_BUILDS=off` is for an API that should serve but not build: a second dev
       server, or one left running beside a test run. */
    if (String(process.env.DATASET_BUILDS || '').toLowerCase() === 'off') {
        logger.info('Dataset builds are off (DATASET_BUILDS=off); this API serves but does not build.');

        return { started: false, reason: 'DATASET_BUILDS=off' };
    }

    live.started = true;
    live.stopping = false;
    live.timer = setTimeout(loop, 0);

    if (live.timer.unref) live.timer.unref();

    sweepStaging().catch((error) => logger.error(`Dataset staging sweep: ${error && error.message}`));

    /* **A normal shutdown hands builds back rather than killing them mid-frame** (#292).
       Ctrl+C and SIGTERM stop each build at its next safe boundary, queued to resume.
       Registered once; a hard kill never reaches here and is caught by the lease. */
    if (!live.signals) {
        live.signals = true;
        for (const signal of ['SIGINT', 'SIGTERM']) {
            process.once(signal, () => {
                shutDown().finally(() => process.exit(0));
            });
        }
    }

    return { started: true };
}

/**
 * Stop for a shutdown: take nothing new, and hand running builds back at their next safe
 * boundary (#292). Waits for them, up to a limit, because a build part-way through a pass
 * needs a few seconds to reach one.
 *
 * @async
 * @param {number} [waitMs] - The longest to wait.
 * @returns {Promise<{running: number}>} How many were still running when it gave up.
 */
async function shutDown(waitMs = 30000) {
    live.stopping = true;
    stop();

    const until = Date.now() + waitMs;

    while (live.inFlight > 0 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 250));
    }

    return { running: live.inFlight };
}

/**
 * Stop taking new builds.
 *
 * Does not interrupt one in flight: a build part-way through has gigabytes staged and the
 * tidy place to stop is where `runOne` already checks for cancellation.
 *
 * @returns {{stopped: boolean, running: number}} How many are still finishing. A count
 * rather than a flag now that more than one can be.
 */
function stop() {
    live.started = false;

    if (live.timer) clearTimeout(live.timer);

    live.timer = null;

    return { stopped: true, running: live.inFlight };
}

module.exports = {
    ARCHIVE_DIRECTORY,
    BUILD_TASKS,
    CROP_SOURCE,
    DEFAULT_CONCURRENCY,
    DEFAULT_IMAGE,
    FRAMES_PER_PASS,
    MAX_FRAMES_PER_PASS,
    MAX_PASS_SPAN,
    framesPerPass,
    IMAGE_FORMATS,
    SEEK_RATHER_THAN_DECODE,
    SPLIT_DIRECTORIES,
    concurrency,
    cutVideo,
    directoryFor,
    writeCrops,
    imageSettings,
    dataYaml,
    estimate,
    packageArchive,
    passes,
    runOne,
    selectSplits,
    shutDown,
    stagingFor,
    sweepStaging,
    STAGING_DIRECTORY,
    start,
    stop,
    /** For tests: set or clear the shutdown flag a running build checks. */
    setStopping: (value) => { live.stopping = Boolean(value); },
};
