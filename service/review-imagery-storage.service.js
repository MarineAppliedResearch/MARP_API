/**
 * Shared accounting and eviction for Mosaic thumbnails and full frames.
 *
 * With a file server (MARP#40) it does the evicting: MARP tells it the limit, and asks which
 * pictures went, so the rows say so and the pictures are made again when somebody looks.
 */

'use strict';

const fs = require('fs');

const fileServer = require('./file-server.service');
const repository = require('../repository/review-imagery.repository');
const storedFiles = require('./stored-files');
const {
    lowWatermarkBytes,
    orderEvictionCandidates,
    validateSettings,
} = require('./review-imagery-policy');

function numberSettings(row) {
    return {
        maxBytes: Number(row.max_bytes),
        lowWatermarkPercent: Number(row.low_watermark_percent),
        evictionOrder: row.eviction_order,
        changedByUserId: row.changed_by_user_id,
        changedAt: row.changed_at,
    };
}

async function status() {
    await fileServer.ready();
    const [rawSettings, rawUsage] = await Promise.all([
        repository.readSettings(), repository.usage()
    ]);
    const settings = numberSettings(rawSettings);
    const thumbnailBytes = Number(rawUsage.thumbnail_bytes);
    const fullFrameBytes = Number(rawUsage.full_frame_bytes);

    return {
        ...settings,
        thumbnailBytes,
        fullFrameBytes,
        totalBytes: thumbnailBytes + fullFrameBytes,
        storageLocations: {
            thumbnails: storedFiles.location('thumbnails'),
            fullFrames: storedFiles.location('full-frames'),
        },
        onFileServer: storedFiles.onFileServer(),
    };
}

async function updateSettings(input, userId) {
    const settings = validateSettings(input);
    const previousRow = await repository.readSettings();
    const previous = numberSettings(previousRow);
    await repository.writeSettings(settings, userId);
    try {
        const eviction = await enforceLimit();
        return { ...(await status()), eviction };
    } catch (error) {
        // Told when it answers again: enforceLimit runs with every sweep.
        if (error instanceof fileServer.FileServerError) return { ...(await status()), eviction: null };
        /* A filesystem failure must not leave a newly lowered limit active while
           the cache still exceeds it. Preserve the policy that was active before. */
        await repository.writeSettings({
            maxBytes: previous.maxBytes,
            lowWatermarkPercent: previous.lowWatermarkPercent,
            evictionOrder: previous.evictionOrder,
        }, previous.changedByUserId);
        throw error;
    }
}

const storedKind = (kind) => (kind === 'full_frame' ? 'full-frames' : 'thumbnails');
const rowKind = (kind) => (kind === 'full-frames' ? 'full_frame' : 'thumbnail');

/** Keep a picture that was just cut. */
const store = (kind, filename, buffer) => storedFiles.put(storedKind(kind), filename, buffer, 'image/jpeg');

/**
 * Answer a request with an observation's picture, or with "not modified".
 *
 * @returns {Promise<boolean>} False when its file is gone, which its row now says.
 */
async function sendPicture(kind, row, req, res) {
    const fullFrame = kind === 'full_frame';
    const filename = fullFrame ? row.full_frame_filename : row.filename;
    const etag = fullFrame
        ? `"observation-full-frame-${row.observation_id}-${row.full_frame_generation}"`
        : `"observation-thumbnail-${row.observation_id}-${row.generation}"`;
    const headers = () => {
        res.type((fullFrame ? row.full_frame_content_type : row.content_type) || 'image/jpeg');
        res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
        res.setHeader('ETag', etag);
    };

    const unchanged = req.headers['if-none-match'] === etag;
    headers();
    const found = unchanged ? await storedFiles.has(storedKind(kind), filename) : await storedFiles.send(req, res, storedKind(kind), filename);
    if (!found) {
        for (const header of ['Content-Type', 'Cache-Control', 'ETag']) res.removeHeader(header);
        await repository.markFileEvicted(kind, filename);
        return false;
    }
    if (unchanged) res.status(304).end();
    await repository.touch(kind, Number(row.observation_id));
    return true;
}

async function evict(candidate) {
    if (storedFiles.onFileServer()) {
        // Its row first: a row naming a file that went is a broken tile, and the other way is only waste.
        if (!await repository.markFileEvicted(candidate.kind, candidate.filename)) return false;
        return removeIfUnreferenced(candidate.kind, candidate.filename);
    }

    const original = storedFiles.localPath(storedKind(candidate.kind), candidate.filename);
    const parked = `${original}.evicting`;
    let parkedFile = false;

    if (fs.existsSync(original)) {
        fs.renameSync(original, parked);
        parkedFile = true;
    }

    try {
        const changed = await repository.markFileEvicted(candidate.kind, candidate.filename);
        if (!changed) {
            if (parkedFile) fs.renameSync(parked, original);
            return false;
        }
        if (parkedFile) {
            if (await repository.referenceCount(candidate.kind, candidate.filename) > 0) {
                fs.renameSync(parked, original);
            } else {
                fs.rmSync(parked, { force: true });
            }
        }
        return true;
    } catch (error) {
        if (parkedFile && fs.existsSync(parked)) fs.renameSync(parked, original);
        throw error;
    }
}

/** Deletes replaced content-addressed bytes only after their last row stops using them. */
async function removeIfUnreferenced(kind, filename) {
    if (!filename || await repository.referenceCount(kind, filename) > 0) return false;
    await storedFiles.remove(storedKind(kind), filename);
    return true;
}

/* ------------------------------------------------------------- with a file server */

const LIMIT = 'review-pictures';
let toldLimit = null;                 // what the file servers were last told, by this MARP

/** The admin page's settings, as the file server puts them. */
function limitOf({ maxBytes, lowWatermarkPercent, evictionOrder }) {
    return {
        kinds: evictionOrder === 'thumbnails_first' ? ['thumbnails', 'full-frames'] : ['full-frames', 'thumbnails'],
        maxBytes,
        reduceToPercent: lowWatermarkPercent,
        takeFrom: evictionOrder === 'oldest_first' ? 'oldest-of-all' : 'listed-order',
    };
}

/** Tell the file servers the limit when it or they have changed, or when one has never heard it. */
async function tellLimit() {
    const limit = limitOf(numberSettings(await repository.readSettings()));
    await fileServer.ready();
    const wanted = `${JSON.stringify(limit)} ${fileServer.arrangement('thumbnails')}`;
    if (toldLimit === wanted && (await fileServer.limitUse(LIMIT, 'thumbnails')).told) return;
    const { all } = await storedFiles.withKind('thumbnails', () => storedFiles.withKind('full-frames', () => fileServer.setLimit(LIMIT, limit)));
    toldLimit = all ? wanted : null;
}

/** Say in their rows that pictures are gone, unless one has been made again since. */
async function recordGone(names) {
    let gone = 0;
    for (const [kind, filenames] of names) {
        // What is left of them in the old folder goes too, or the limit would not be one.
        for (const name of filenames) await storedFiles.removeLocal(kind, name);
        gone += await repository.markFilesEvicted(rowKind(kind), await storedFiles.missing(kind, [...filenames]));
    }
    return gone;
}

let reading = null;
/** Ask each file server what it removed since last time. One at a time. */
function takeRemovals() {
    reading ??= (async () => {
        let gone = 0;
        let away = null;
        for (const one of await fileServer.removalsOf('thumbnails')) {
            // One that is away is asked next time, and the others are not held up by it.
            try { gone += await removalsFrom(one); } catch (error) { if (!(error instanceof fileServer.FileServerError)) throw error; away = error; }
        }
        if (away) throw away;
        return gone;
    })().finally(() => { reading = null; });
    return reading;
}

async function removalsFrom(at) {
    let after = at.server ? at.after : 0;
    let gone = 0;
    for (;;) {
        const page = await at.read(after);
        const known = page.server === at.server;
        // Another file server, or one that has forgotten some: every picture is looked for.
        if (at.server && (!known || !page.complete)) gone += await lookForEvery();
        else {
            const names = new Map();
            for (const { kind, path } of page.removed) {
                if (kind !== 'thumbnails' && kind !== 'full-frames') continue;
                if (!names.has(kind)) names.set(kind, new Set());
                names.get(kind).add(path);
            }
            gone += await recordGone(names);
        }
        after = page.last;
        at.server = page.server;
        await fileServer.writeRemovals(at.id, page.server, after);
        if (!page.more) return gone;
    }
}

/** Look for every picture a row names, and say which are gone. */
async function lookForEvery() {
    let gone = 0;
    for (const kind of ['thumbnails', 'full-frames']) {
        gone += await repository.markFilesEvicted(rowKind(kind), await storedFiles.missing(kind, await repository.readyFilenames(rowKind(kind))));
    }
    return gone;
}

async function enforceLimit() {
    await fileServer.ready();
    if (storedFiles.onFileServer()) {
        await tellLimit();
        const evicted = await takeRemovals();
        const used = await fileServer.limitUse(LIMIT, 'thumbnails');
        return { evicted, bytesFreed: used.lastRotation?.bytes ?? 0, totalBytes: used.bytes };
    }
    const current = await status();
    if (current.totalBytes <= current.maxBytes) {
        return { evicted: 0, bytesFreed: 0, totalBytes: current.totalBytes };
    }

    const target = lowWatermarkBytes(current.maxBytes, current.lowWatermarkPercent);
    const candidates = orderEvictionCandidates(
        await repository.evictionCandidates(), current.evictionOrder
    );
    let totalBytes = current.totalBytes;
    let evicted = 0;
    let bytesFreed = 0;

    for (const candidate of candidates) {
        if (totalBytes <= target) break;
        if (await evict(candidate)) {
            const bytes = Number(candidate.byte_size);
            totalBytes -= bytes;
            bytesFreed += bytes;
            evicted += 1;
        }
    }

    return { evicted, bytesFreed, totalBytes };
}

module.exports = {
    tellLimit,
    evictArtifact: evict,
    enforceLimit,
    removeIfUnreferenced,
    sendPicture,
    store,
    status,
    updateSettings,
};
