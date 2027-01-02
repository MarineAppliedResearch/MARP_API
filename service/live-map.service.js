/**
 * The Dive map's live view (#393): where each piece a GPU worker is processing has got to,
 * placed where the ROV was at that frame, and every observation as soon as it is written.
 *
 * **Two sources.** A worker that reports live sends, about once a second, the frame it has
 * reached, the animals it is tracking, the habitat stretches still growing and the rows it has
 * finished; {@link LiveMapService#publish} passes each report to the open maps as it arrives,
 * with the ROV's track ahead of it so the map can move it smoothly. Everything else -- an older
 * worker, and observations written any other way -- is read on the timer below.
 *
 * **Read on a timer, not announced by the writers.** The worker's heartbeat already writes
 * its frame every ten seconds, and observations are written by whichever ingest made them.
 * Reading both here means neither writer knows the map exists, and nothing is missed because
 * it was written by a code path, or a process, that does not hold the stream.
 *
 * Nothing runs while nobody is watching: the timer starts with the first map and stops with
 * the last.
 *
 * @fileoverview Server-sent events for the Dive map's live view.
 * @author Isaac Travers
 * @module service/live-map
 */

'use strict';

const positionRepository = require('../repository/position.repository');
const videoClock = require('./video-clock.service');
const { clockAt } = require('./video-clock.service');
const gpuService = require('./gpu.service');
const logger = require('../logger/api.logger');

/** How often the stream is refreshed. The worker's frame moves every ten seconds. */
const TICK_MS = 3000;
/**
 * How far back each look for new observations reaches, in ticks. An ingest that started
 * before another but commits after it holds lower ids than one already seen, so looking only
 * above the last id seen would miss it. Ids already sent are remembered, so none goes twice.
 */
const LOOKBACK_TICKS = 20;
/** Most new observations read in one tick; the rest wait for the next. */
const BATCH = 2000;
/** A video's clock can be set while it is being watched, so it is read again after this. */
const CLOCK_TTL_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ASSUMED_FPS = 25;

/** What a map is told about a piece, whichever source it came from. */
const identity = (row) => ({
    attemptId: row.attemptId, jobId: row.jobId, state: row.state, worker: row.worker, slot: row.slot,
    jobName: row.jobName, modelId: row.modelId, modelName: row.modelName, sessionType: row.sessionType,
    projectId: row.projectId, projectName: row.projectName, diveId: row.diveId, diveNumber: row.diveNumber,
    transectId: row.transectId, transect: row.transect, siteCode: row.siteCode,
    startFrame: row.startFrame, endFrame: row.endFrame, heartbeatAt: row.heartbeatAt,
});

/** Two pieces of a model's work on a line this close in time are drawn as one stretch. */
const JOIN_GAP_MS = 2000;
/** Most readings a where-each-model-ran answer carries before it is thinned further. */
const COVERAGE_POINTS = 100000;
/** Videos whose clocks are looked up at once for a where-each-model-ran answer. */
const CLOCK_LOOKUPS = 8;

/** How long a live report's piece is kept: its transect and clock, looked up once. */
const PIECE_TTL_MS = 60 * 1000;
/** How far ahead of the ROV its track is sent, so the map can keep moving between reports. */
const AHEAD_MS = 40 * 1000;

/** Milliseconds into a moment's UTC day. */
const msOfDay = (date) => ((date.getTime() % DAY_MS) + DAY_MS) % DAY_MS;

/**
 * The moment of `actualMs` (time of day, as an observation's `tc`) on a transect, read the
 * way the map reads `tc`: on the transect's UTC day, a day later when a plain time is earlier
 * than the transect's start because it crossed midnight.
 *
 * @param {number} actualMs - From {@link module:service/video-clock.clockAt}.
 * @param {Date} transectStart
 * @returns {Date}
 */
function onTransect(actualMs, transectStart) {
    const day = transectStart.getTime() - msOfDay(transectStart);
    const late = actualMs < DAY_MS && actualMs < msOfDay(transectStart) ? DAY_MS : 0;
    return new Date(day + actualMs + late);
}

class LiveMapService {
    constructor() {
        this.clients = new Set();
        this.timer = null;
        this.ticking = false;
        this.names = new Map();     // Jellyfin item -> file name; a file's name does not change
        this.rates = new Map();     // Jellyfin item -> frames a second
        this.clocks = new Map();    // file name -> { start, at }
        this.marks = [];            // the highest id seen at each recent tick, newest last
        this.sent = new Map();      // observation id -> the tick it was sent on
        this.tickCount = 0;
        this.pieces = new Map();    // attempt -> { row, clock, at }, for live reports
    }

    /**
     * Pass one live report to the open maps (#393): the ROV at the frame reached, with its
     * track ahead; each animal being tracked, where the ROV was when it was first seen; each
     * habitat stretch still growing, along the track; and the observations just written.
     *
     * @async
     * @param {number} attemptId
     * @param {{frame: number, tracks: Array, growing: Array, observationIds: Array<number>}} report
     */
    async publish(attemptId, report) {
        // Sent here, so the timer does not send them again -- and only those the timer has not
        // sent already. The rows are saved before this runs, and the worker's tiles are stored
        // in between (#443), so the timer often reaches them first; sending them again drew
        // each one twice, and the map listed the same observation twice when it was clicked.
        const observationIds = report.observationIds.filter((id) => !this.sent.has(id));
        for (const id of observationIds) this.sent.set(id, this.tickCount);
        if (!this.clients.size) return;

        const piece = await this.pieceFor(attemptId);
        let message = null;
        if (piece?.clock.start) {
            const { row, clock } = piece;
            const at = this.utcAt(row, clock, report.frame);
            const [here, ahead] = await Promise.all([
                positionRepository.positionAt(row.diveId, at),
                positionRepository.positionsBetween(row.diveId, new Date(at.getTime() - 3000), new Date(at.getTime() + AHEAD_MS)),
            ]);
            const tracks = [];
            for (const t of report.tracks.slice(0, 50)) {
                if (!Number.isInteger(t.first_frame)) continue;
                const p = await positionRepository.positionAt(row.diveId, this.utcAt(row, clock, t.first_frame));
                if (p) tracks.push({ trackId: t.track_id, comname: String(t.comname ?? ''), lat: p.lat, lon: p.lon });
            }
            const growing = [];
            for (const g of report.growing.slice(0, 50)) {
                if (!Number.isInteger(g.start_frame) || !Number.isInteger(g.end_frame)) continue;
                const points = await positionRepository.positionsBetween(row.diveId,
                    this.utcAt(row, clock, g.start_frame), this.utcAt(row, clock, g.end_frame + 1));
                if (points.length) {
                    growing.push({ substrate: String(g.substrate ?? ''), startFrame: g.start_frame, points: points.map((p) => [p.lat, p.lon]) });
                }
            }
            message = {
                at: new Date().toISOString(),
                piece: {
                    ...identity(row), frame: report.frame, fps: clock.fps, atUtc: at.toISOString(),
                    lat: here?.lat ?? null, lon: here?.lon ?? null, depth: here?.depth ?? null,
                    path: ahead.map((p) => [new Date(p.t).getTime(), p.lat, p.lon]),
                },
                tracks,
                growing,
            };
        }
        for (const client of [...this.clients]) {
            if (message && this.shows(client.view, message.piece)) this.send(client, 'live', message);
            if (observationIds.length) {
                const found = await positionRepository.observationsAmong(observationIds, client.view, client.view.filters);
                if (found.length) this.send(client, 'observations', found);
            }
        }
    }

    /** A live report's piece -- its transect and clock -- looked up once a minute. */
    async pieceFor(attemptId) {
        const held = this.pieces.get(attemptId);
        if (held && Date.now() - held.at < PIECE_TTL_MS) return held.value;
        const [row] = await positionRepository.runningPieces(attemptId);
        const value = row ? { row, clock: await this.clockForPiece(row) } : null;
        this.pieces.set(attemptId, { value, at: Date.now() });
        if (this.pieces.size > 64) this.pieces.delete(this.pieces.keys().next().value);
        return value;
    }

    /** A piece's clock: its video's start and frame rate, or why it has none. */
    async clockForPiece(row) {
        const name = row.sourceName || await this.nameOf(row.itemId);
        const start = name ? await this.clockOf(name) : null;
        if (!start) return { start: null, unplaced: 'its video has no clock set' };
        return { start, fps: row.itemId ? await this.rateOf(row.itemId) : ASSUMED_FPS };
    }

    /** The moment of a frame of a piece's video, on its transect. */
    utcAt(row, clock, frame) {
        return onTransect(clockAt(clock.start, (frame / clock.fps) * 1000).actualMs, new Date(row.transectStart));
    }

    /**
     * Start sending a map what is happening. The response stays open until the map goes.
     *
     * @param {Object} req
     * @param {Object} res
     * @param {{projectIds: Array<number>, siteCode: (string|null), filters: Object}} view - What the
     *     map is showing. No projects is every project. The filters choose the observations; of
     *     them, only the models also choose which pieces are shown.
     */
    subscribe(req, res, view) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        // A dropped stream is reopened by the browser after this long.
        res.write('retry: 5000\n\n');
        const client = { res, view };
        this.clients.add(client);
        req.on('close', () => {
            this.clients.delete(client);
            if (!this.clients.size) this.stop();
        });
        this.start();
    }

    /** Send one event, ignoring a map that has already gone. */
    send(client, event, data) {
        try {
            client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch (error) {
            this.clients.delete(client);
        }
    }

    start() {
        if (this.timer) return;
        this.marks = [];
        this.sent.clear();
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.tick();
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
    }

    /** One refresh for every map. A refresh still running when the next is due is not doubled. */
    async tick() {
        if (this.ticking) return;
        this.ticking = true;
        try {
            const pieces = await this.processing();
            const fresh = await this.freshObservationIds();
            for (const client of [...this.clients]) {
                this.send(client, 'processing', { at: new Date().toISOString(), pieces: pieces.filter((p) => this.shows(client.view, p)) });
                if (fresh.length) {
                    const found = await positionRepository.observationsAmong(fresh, client.view, client.view.filters);
                    if (found.length) this.send(client, 'observations', found);
                }
            }
        } catch (error) {
            logger.error(`Error::live map refresh failed: ${error.message}`);
        } finally {
            this.ticking = false;
        }
    }

    /** Whether a map showing `view` shows a piece: its project, its site and its model. */
    shows(view, piece) {
        if (view.projectIds?.length && !view.projectIds.includes(piece.projectId)) return false;
        if (view.siteCode && view.siteCode !== piece.siteCode) return false;
        const models = view.filters?.models;
        return !models?.length || models.includes(piece.modelId);
    }

    /**
     * Observation ids written since the last look and not yet sent. The first look only
     * marks where watching started: a map is sent what is new, not what it already drew.
     *
     * @returns {Promise<Array<number>>}
     */
    async freshObservationIds() {
        this.tickCount += 1;
        if (!this.marks.length) {
            this.marks.push(await positionRepository.newestObservationId());
            return [];
        }
        const ids = (await positionRepository.observationIdsAfter(this.marks[0], BATCH)).filter((id) => !this.sent.has(id));
        for (const id of ids) this.sent.set(id, this.tickCount);
        this.marks.push(Math.max(this.marks[this.marks.length - 1], ...ids));
        if (this.marks.length > LOOKBACK_TICKS) this.marks.shift();
        // An id below every mark kept can never be read again, so it need not be remembered.
        for (const [id] of this.sent) if (id <= this.marks[0]) this.sent.delete(id);
        return ids;
    }

    /**
     * Every piece being processed on a transect, with where the ROV was at its frame.
     * A piece whose video has no clock, or whose moment has no position, is still listed,
     * with no position and a reason.
     *
     * @returns {Promise<Array<Object>>}
     */
    async processing() {
        const rows = await positionRepository.runningPieces();
        const out = [];
        for (const row of rows) {
            const piece = {
                ...identity(row),
                frame: null, fps: null, atUtc: null, lat: null, lon: null, depth: null, unplaced: null,
            };
            out.push(piece);
            if (row.startFrame === null) { piece.unplaced = 'the piece names no frame range'; continue; }
            const done = row.unit === 'frames' && row.done !== null ? Number(row.done) : 0;
            const length = row.endFrame === null ? Infinity : row.endFrame - row.startFrame;
            piece.frame = row.startFrame + Math.min(Math.max(done, 0), length);
            try {
                const clock = await this.clockForPiece(row);
                if (!clock.start) { piece.unplaced = clock.unplaced; continue; }
                piece.fps = clock.fps;
                const at = this.utcAt(row, clock, piece.frame);
                piece.atUtc = at.toISOString();
                const p = await positionRepository.positionAt(row.diveId, at);
                if (!p) { piece.unplaced = 'the ROV has no position at that moment'; continue; }
                Object.assign(piece, { lat: p.lat, lon: p.lon, depth: p.depth });
            } catch (error) {
                piece.unplaced = `it could not be placed: ${error.message}`;
            }
        }
        return out;
    }

    /**
     * Where each model has run: for each model and transect, the stretches of the ROV's track its
     * finished jobs cover, and its running ones up to the frame reached. The Dive map draws them
     * side by side, so what has been processed by what shows at a glance.
     *
     * A job's frames are put on the dive clock as a running piece's are, by its video's clock
     * and frame rate; a job whose video has no clock cannot be placed, and is counted instead.
     *
     * @async
     * @param {{modelIds: Array<number>, diveIds: (Array<number>|null), projectIds: (Array<number>|null)}} where
     * @returns {Promise<{step: number, lines: Array<Object>, unplaced: Array<Object>}>}
     */
    async coverage(where) {
        if (!where.modelIds.length) return { step: 1, lines: [], unplaced: [] };
        const rows = await positionRepository.coveredJobs(where);
        const groups = new Map();     // 'model:transect' -> the line, with its spans in ms
        const unplaced = new Map();   // model -> { modelId, modelName, jobs }
        // Each video's clock once, several at a time: a model over a survey is hundreds of videos,
        // and each is a Jellyfin lookup the first time it is seen.
        const videoOf = (row) => row.sourceName || row.itemId || '';
        const clocks = new Map();
        const videos = [...new Map(rows.map((row) => [videoOf(row), row])).values()];
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(CLOCK_LOOKUPS, videos.length) }, async () => {
            while (next < videos.length) {
                const row = videos[next++];
                let clock = { start: null };
                try { clock = await this.clockForPiece(row); } catch (error) { /* counted as unplaced below */ }
                clocks.set(videoOf(row), clock);
            }
        }));
        for (const row of rows) {
            const end = row.running ? Math.min(Number(row.reached), row.endFrame ?? Infinity) : row.endFrame;
            if (end === null || !(end > row.startFrame)) continue;
            const clock = clocks.get(videoOf(row));
            if (!clock.start) {
                const u = unplaced.get(row.modelId) || { modelId: row.modelId, modelName: row.modelName, jobs: 0 };
                u.jobs += 1;
                unplaced.set(row.modelId, u);
                continue;
            }
            const key = `${row.modelId}:${row.transectId}`;
            if (!groups.has(key)) {
                groups.set(key, { modelId: row.modelId, modelName: row.modelName, transectId: row.transectId,
                    transect: row.transect, diveId: row.diveId, diveNumber: row.diveNumber, projectId: row.projectId,
                    running: false, jobs: 0, spans: [] });
            }
            const g = groups.get(key);
            g.jobs += 1;
            g.running = g.running || row.running;
            g.spans.push([this.utcAt(row, clock, row.startFrame).getTime(), this.utcAt(row, clock, end).getTime()]);
        }
        // Pieces that meet, or nearly, are one stretch: a line done in ten pieces is one band.
        const flat = [];
        for (const g of groups.values()) {
            g.spans.sort((a, b) => a[0] - b[0]);
            const merged = [];
            for (const s of g.spans) {
                const last = merged[merged.length - 1];
                if (last && s[0] - last[1] <= JOIN_GAP_MS) last[1] = Math.max(last[1], s[1]);
                else merged.push([...s]);
            }
            g.stretches = merged.map((s) => { flat.push({ diveId: g.diveId, from: new Date(s[0]), to: new Date(s[1]) }); return []; });
            g.first = flat.length - merged.length;
        }
        // Thinned so a question over a whole survey still draws; a dive's worth keeps a reading a second.
        const seconds = flat.reduce((n, s) => n + (s.to - s.from) / 1000, 0);
        const step = Math.min(60, Math.max(1, Math.ceil(seconds / COVERAGE_POINTS)));
        const byK = new Map();
        for (const p of await positionRepository.positionsInSpans(flat, step)) {
            if (!byK.has(p.k)) byK.set(p.k, []);
            byK.get(p.k).push([p.lat, p.lon]);
        }
        // What each model has found on each line, for the map's key.
        const found = new Map((await positionRepository.observationsByModelLine(where.modelIds,
            [...new Set([...groups.values()].map((g) => g.transectId))])).map((r) => [`${r.modelId}:${r.transectId}`, r.observations]));
        const lines = [];
        for (const [key, g] of groups) {
            const stretches = g.stretches.map((_, i) => byK.get(g.first + i) || []).filter((s) => s.length >= 2);
            if (!stretches.length) continue;
            const { spans, first, ...line } = g;
            lines.push({ ...line, observations: found.get(key) || 0, stretches });
        }
        return { step, lines, unplaced: [...unplaced.values()] };
    }

    /** The file name of a Jellyfin video, as its observations record it. */
    async nameOf(itemId) {
        if (!itemId) return null;
        if (!this.names.has(itemId)) this.names.set(itemId, (await videoClock.resolve({ jellyfinItemId: itemId })).videoSource);
        return this.names.get(itemId);
    }

    async rateOf(itemId) {
        if (!this.rates.has(itemId)) this.rates.set(itemId, await gpuService.frameRateForVideo({ jellyfin_item_id: itemId }));
        return this.rates.get(itemId);
    }

    async clockOf(name) {
        const held = this.clocks.get(name);
        if (held && Date.now() - held.at < CLOCK_TTL_MS) return held.start;
        const start = await videoClock.startOf(name);
        this.clocks.set(name, { start, at: Date.now() });
        return start;
    }
}

module.exports = new LiveMapService();
module.exports.onTransect = onTransect;
