/**
 * The Dive map's live view (#393): where each piece a GPU worker is processing has got to,
 * placed where the ROV was at that frame, and every observation as soon as it is written.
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
                attemptId: row.attemptId, jobId: row.jobId, state: row.state, worker: row.worker, slot: row.slot,
                jobName: row.jobName, modelId: row.modelId, modelName: row.modelName,
                projectId: row.projectId, projectName: row.projectName, diveId: row.diveId, diveNumber: row.diveNumber,
                transectId: row.transectId, transect: row.transect, siteCode: row.siteCode,
                startFrame: row.startFrame, endFrame: row.endFrame, heartbeatAt: row.heartbeatAt,
                frame: null, fps: null, atUtc: null, lat: null, lon: null, depth: null, unplaced: null,
            };
            out.push(piece);
            if (row.startFrame === null) { piece.unplaced = 'the piece names no frame range'; continue; }
            const done = row.unit === 'frames' && row.done !== null ? Number(row.done) : 0;
            const length = row.endFrame === null ? Infinity : row.endFrame - row.startFrame;
            piece.frame = row.startFrame + Math.min(Math.max(done, 0), length);
            try {
                const name = row.sourceName || await this.nameOf(row.itemId);
                const start = name ? await this.clockOf(name) : null;
                if (!start) { piece.unplaced = 'its video has no clock set'; continue; }
                piece.fps = row.itemId ? await this.rateOf(row.itemId) : ASSUMED_FPS;
                const at = onTransect(clockAt(start, (piece.frame / piece.fps) * 1000).actualMs, new Date(row.transectStart));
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
