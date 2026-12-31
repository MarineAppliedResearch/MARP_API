/**
 * Exporting a session's highlights as one video (#396), without ffmpeg.
 *
 * What a highlight row asks to be cut, and every refusal, run here and in CI. The cut
 * itself is stood in for at the one place the service runs ffmpeg, so what is checked is
 * what it was asked to do -- where each clip starts, how long it runs, and that several
 * are joined. `highlight-export-real.test.js` runs real ffmpeg over a real video.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Tests for the highlight export's plan, route and refusals.
 * @module tests/highlight-export
 */

const fs = require('fs');
const request = require('supertest');

const app = require('../app');
const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const highlightExport = require('../service/highlight-export.service');

const { planClips } = highlightExport;
const { QueryTypes } = db.Sequelize;

/** Distinguishes this run's fixtures in the database. */
const runId = Date.now();

/** A highlight row as the GUI writes one: clock times, and the TC's video position. */
const row = (fields) => ({
    observation_id: 1,
    obsID: 1,
    video_source: 'A.mp4',
    mediaPosition: '00:01:00.5000000',
    actualPosition: '10:00:00.5000000',
    etc: '10:00:10',
    observed_at: null,
    ...fields,
});

describe('What a highlight asks to be cut', () => {
    it('runs from the TC\'s video position to its ETC, measured on the clock', () => {
        const { clips, problems } = planClips([row()]);

        expect(problems).toEqual([]);
        expect(clips).toHaveLength(1);
        expect(clips[0].startMs).toBe(60500);
        // 10:00:10 less 10:00:00.5 on the clock.
        expect(clips[0].durationMs).toBe(9500);
    });

    it('adds a day back to an ETC that crossed midnight before the day was kept', () => {
        const { clips } = planClips([row({ actualPosition: '23:59:58', etc: '00:00:03' })]);

        expect(clips[0].durationMs).toBe(5000);
    });

    it('names a highlight with no end, one that ends before it starts, and one with no video', () => {
        const { clips, problems } = planClips([
            row({ obsID: 4, etc: null }),
            row({ obsID: 5, etc: '09:59:00' }),
            row({ obsID: 6, video_source: '' }),
        ]);

        expect(clips).toEqual([]);
        expect(problems).toHaveLength(3);
        expect(problems[0]).toMatch(/Highlight 4 has no end time/);
        expect(problems[1]).toMatch(/Highlight 5 ends .* before it starts/);
        expect(problems[2]).toMatch(/Highlight 6 does not say which video/);
    });

    it('can be cut from the media-server item alone when no file is named', () => {
        const { clips, problems } = planClips([row({ video_source: null, jellyfin_item_id: 'abc' })]);

        expect(problems).toEqual([]);
        expect(clips[0].jellyfinItemId).toBe('abc');
    });

    it('puts clips in time order: by when they were seen, else by video and position', () => {
        const byClock = planClips([
            row({ obsID: 1, observed_at: '2021-06-14T16:50:00Z' }),
            row({ obsID: 2, observed_at: '2021-06-14T16:40:00Z' }),
        ]).clips.map((c) => c.obsID);

        const byVideo = planClips([
            row({ obsID: 1, video_source: 'B.mp4', mediaPosition: '00:00:01' }),
            row({ obsID: 2, video_source: 'A.mp4', mediaPosition: '00:05:00' }),
            row({ obsID: 3, video_source: 'A.mp4', mediaPosition: '00:01:00' }),
        ]).clips.map((c) => c.obsID);

        // One video, one of the two recording the item id where its name belongs.
        const oneItem = planClips([
            row({ obsID: 1, video_source: 'A.mp4', jellyfin_item_id: 'item-a', mediaPosition: '00:00:40' }),
            row({ obsID: 2, video_source: 'item-a', jellyfin_item_id: 'item-a', mediaPosition: '00:00:06' }),
            row({ obsID: 3, video_source: 'Z.mp4', jellyfin_item_id: 'item-a', mediaPosition: '00:00:20' }),
        ]).clips.map((c) => c.obsID);

        expect(byClock).toEqual([2, 1]);
        expect(byVideo).toEqual([3, 2, 1]);
        expect(oneItem).toEqual([2, 3, 1]);
    });
});

describe('GET /api/v2/sessions/:sessionId/highlights/video', () => {
    const sessionIds = {};

    /** Inserts one observation, a highlight unless told otherwise. */
    async function insert(sessionId, fields) {
        const values = {
            comname: 'Highlight',
            taxserial: 999990,
            video_source: `Jest highlight ${runId}.mp4`,
            mediaPosition: '00:00:02.0000000',
            actualPosition: '00:00:02.0000000',
            etc: '00:00:05',
            jellyfin_item_id: null,
            ...fields,
        };

        await db.sequelize.query(
            'INSERT INTO observations (session_id, "obsID", comname, taxserial, video_source, "mediaPosition", '
            + '"actualPosition", tc, etc, jellyfin_item_id, "createdAt", "updatedAt") '
            + 'VALUES (:sessionId, :obsID, :comname, :taxserial, :video_source, :mediaPosition, :actualPosition, '
            + ':actualPosition, :etc, :jellyfin_item_id, now(), now())',
            { type: QueryTypes.INSERT, logging: false, replacements: { sessionId, obsID: 1, ...values } },
        );
    }

    beforeAll(async () => {
        for (const name of ['none', 'unfinished', 'two', 'item']) {
            const session = await db.sessions.create({ dive: `Jest HL ${name}`, line: `L${runId}`, lineId: runId, type: 'Fish' });
            sessionIds[name] = session.session_id;
        }

        // An ordinary observation is not a highlight.
        await insert(sessionIds.none, { comname: 'Rockfish', taxserial: 1 });
        await insert(sessionIds.unfinished, { obsID: 3, etc: null });
        await insert(sessionIds.two, { obsID: 1, mediaPosition: '00:00:08.0000000', actualPosition: '00:00:08.0000000', etc: '00:00:10' });
        await insert(sessionIds.two, { obsID: 2, comname: 'highlight' });
        // Named by its item, and by the item id where a file name belongs, as the GUI
        // writes after reopening a session by its item.
        await insert(sessionIds.item, { obsID: 1, video_source: 'item-7', jellyfin_item_id: 'item-7' });
    }, 30000);

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        const ids = Object.values(sessionIds);
        await db.observations.destroy({ where: { session_id: ids } });
        await db.sessions.destroy({ where: { session_id: ids } });
    });

    const path = (id) => `/api/v2/sessions/${id}/highlights/video`;

    it('needs a sign-in or a token', async () => {
        const res = await request(app).get(path(sessionIds.two));

        expect(res.status).toBe(401);
    });

    it('refuses a session that does not exist', async () => {
        const res = await global.api.get(path(2147483000));

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    });

    it('says when a session has no highlights', async () => {
        const res = await global.api.get(path(sessionIds.none));

        expect(res.status).toBe(404);
        expect(res.body.error.message).toMatch(/has no highlights/);
    });

    it('refuses the whole export while a highlight has no end, and names it', async () => {
        const cut = jest.spyOn(highlightExport.internals, 'runFfmpeg');
        const res = await global.api.get(path(sessionIds.unfinished));

        expect(res.status).toBe(400);
        expect(res.body.error.message).toMatch(/Highlight 3 has no end time/);
        expect(cut).not.toHaveBeenCalled();
    });

    it('refuses a video the media server does not match exactly', async () => {
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ score: 80, item: { id: 'x' } });
        const cut = jest.spyOn(highlightExport.internals, 'runFfmpeg');

        const res = await global.api.get(path(sessionIds.two));

        expect(res.status).toBe(404);
        expect(res.body.error.message).toMatch(/matches .* exactly/);
        expect(cut).not.toHaveBeenCalled();
    });

    it('cuts each highlight in order, joins them, sends one MP4, and leaves nothing behind', async () => {
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ score: 100, item: { id: 'item-1' } });
        jest.spyOn(jellyfinRepository, 'buildDirectStreamUrl').mockResolvedValue('http://media/stream?api_key=secret');

        const calls = [];

        // Stands in for ffmpeg: writes the file it was asked for.
        jest.spyOn(highlightExport.internals, 'runFfmpeg').mockImplementation(async (args) => {
            calls.push(args);
            fs.writeFileSync(args[args.length - 1], `fake ${calls.length}`);
            return { code: 0, stderr: '', timedOut: false };
        });

        const res = await global.api.get(path(sessionIds.two)).buffer(true).parse((r, done) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () => done(null, Buffer.concat(chunks)));
        });

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/video\/mp4/);
        // projectname_dive_line_TC_HIGHLIGHTVID (Isaac, 2026-12-30); this session has no project.
        expect(res.headers['content-disposition']).toMatch(/project_Jest-HL-two_L\d+_00-00-02_HIGHLIGHTVID\.mp4/);
        expect(res.headers['x-highlight-count']).toBe('2');

        // Two cuts, earlier first, then one join -- the join's output is what was sent.
        expect(calls).toHaveLength(3);
        const at = (args, flag) => args[args.indexOf(flag) + 1];
        expect([at(calls[0], '-ss'), at(calls[0], '-t')]).toEqual(['2.000', '3.000']);
        expect([at(calls[1], '-ss'), at(calls[1], '-t')]).toEqual(['8.000', '2.000']);
        expect(calls[0]).toEqual(expect.arrayContaining(['-c', 'copy']));
        expect(calls[2]).toEqual(expect.arrayContaining(['-f', 'concat']));
        expect(res.body.toString()).toBe('fake 3');

        // The clips are removed once sent.
        const tempDir = require('path').dirname(calls[0][calls[0].length - 1]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(fs.existsSync(tempDir)).toBe(false);
    });

    /** Stands in for ffmpeg, writing the file it was asked for. */
    const fakeFfmpeg = () => jest.spyOn(highlightExport.internals, 'runFfmpeg').mockImplementation(async (args) => {
        fs.writeFileSync(args[args.length - 1], 'fake');
        return { code: 0, stderr: '', timedOut: false };
    });

    it('cuts from the item the highlight was recorded in, without matching names', async () => {
        const getItem = jest.spyOn(jellyfinRepository, 'getItem').mockResolvedValue({ id: 'item-7' });
        const byName = jest.spyOn(jellyfinRepository, 'resolveVideoSource');
        const stream = jest.spyOn(jellyfinRepository, 'buildDirectStreamUrl').mockResolvedValue('http://media/item-7');
        fakeFfmpeg();

        const res = await global.api.get(path(sessionIds.item));

        expect(res.status).toBe(200);
        expect(getItem).toHaveBeenCalledWith('item-7', expect.anything());
        expect(stream).toHaveBeenCalledWith('item-7', expect.anything());
        expect(byName).not.toHaveBeenCalled();
    });

    it('looks for the file by name when the recorded item has gone', async () => {
        jest.spyOn(jellyfinRepository, 'getItem').mockResolvedValue(null);
        const byName = jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ score: 100, item: { id: 'new-id' } });
        const stream = jest.spyOn(jellyfinRepository, 'buildDirectStreamUrl').mockResolvedValue('http://media/new-id');
        fakeFfmpeg();

        const res = await global.api.get(path(sessionIds.item));

        expect(res.status).toBe(200);
        expect(byName).toHaveBeenCalledWith('item-7', 1, expect.anything());
        expect(stream).toHaveBeenCalledWith('new-id', expect.anything());
    });

    it('never puts the media server\'s token in an error', async () => {
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ score: 100, item: { id: 'item-1' } });
        jest.spyOn(jellyfinRepository, 'buildDirectStreamUrl').mockResolvedValue('http://media/stream?api_key=secret');
        jest.spyOn(highlightExport.internals, 'runFfmpeg').mockResolvedValue({
            code: 1, stderr: 'http://media/stream?api_key=secret: Server returned 500', timedOut: false,
        });

        const res = await global.api.get(path(sessionIds.two));

        expect(res.status).toBe(502);
        expect(res.body.error.message).toMatch(/api_key=<elided>/);
        expect(JSON.stringify(res.body)).not.toMatch(/secret/);
    });
});

describe('the exported video\'s name (Isaac, 2026-12-30)', () => {
    const { exportName } = highlightExport;
    it('is projectname_dive_line_TC_HIGHLIGHTVID, with a hyphen for anything a file name cannot carry', () => {
        expect(exportName('CAMPA 2021', { dive: '126', line: '2' }, { tc: '23:35:28' })).toBe('CAMPA-2021_126_2_23-35-28_HIGHLIGHTVID.mp4');
        expect(exportName(' Bodega Head/East ', { dive: ' 7 ', line: 'A' }, { tc: '1.02:03:04' })).toBe('Bodega-Head-East_7_A_1.02-03-04_HIGHLIGHTVID.mp4');
    });
    it('says what is missing rather than leaving a field out, so the fields stay in their places', () => {
        expect(exportName(null, { dive: '126', line: null }, null)).toBe('project_126_line_TC_HIGHLIGHTVID.mp4');
    });
});

describe('the exported video\'s name, from the old program\'s time codes', () => {
    it('stops at whole seconds', () => {
        expect(highlightExport.exportName('P', { dive: '1', line: '2' }, { tc: '00:00:02.0000000' })).toBe('P_1_2_00-00-02_HIGHLIGHTVID.mp4');
    });
});
