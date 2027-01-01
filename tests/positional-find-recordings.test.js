/**
 * A dive's recordings are found on the video server by their file names, and added to MARP with
 * the clock the name gives (#405).
 *
 * Automatic: every camera recording whose name puts it inside the dive is added, unless MARP has a
 * clock for it already. By hand: a recording the search found is added, with a typed start when
 * its name has none. Jellyfin and the database are stood in for, except where the test is about
 * the SQL itself. Made-up names and times only (R18).
 */

'use strict';

const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const videoClock = require('../service/video-clock.service');
const service = require('../service/positional.service');

const MIN = 60 * 1000;
const START = new Date(Date.UTC(2030, 0, 2, 16, 0, 0));
const END = new Date(Date.UTC(2030, 0, 2, 18, 0, 0));
const ticks = (minutes) => minutes * 60 * 1e7;
const item = (name, minutes, id = name) => ({ id, name: name.replace(/\.[^.]+$/, ''), path: `/media/cruise/${name}`, runtimeTicks: minutes === null ? null : ticks(minutes) });

afterEach(() => jest.restoreAllMocks());

/**
 * The database answering for one made-up dive (16:00-18:00), with `held` the names MARP already
 * has a clock for, `lines` its survey lines. Returns every statement it was sent.
 */
function aDive({ held = [], lines = [], have = null } = {}) {
    const sqls = [];
    jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options = {}) => {
        sqls.push({ sql, replacements: options.replacements });
        if (/FROM dives WHERE id/.test(sql)) return [{ id: 1, dive: '9', start: START, end: END }];
        if (/lower\(video_source\) AS name FROM videos/.test(sql)) {
            const asked = options.replacements?.names;
            return held.map((n) => ({ name: n.toLowerCase() })).filter((r) => !asked || asked.includes(r.name));
        }
        if (/FROM videos WHERE video_source = :name/.test(sql)) return have ? [have] : [];
        if (/FROM transects/.test(sql)) return lines;
        return [];
    });
    return sqls;
}

/** The video server's answer to a search for the dive's day. */
const onTheServer = (items) => jest.spyOn(jellyfinRepository, 'searchVideoItems').mockResolvedValue(items);
/** Setting a clock stood in for; so is retiming a held one, which times nothing unless a test says. */
const clockSet = (retimed = 0) => {
    jest.spyOn(videoClock, 'retime').mockResolvedValue(retimed);
    jest.spyOn(videoClock, 'nameStreamLinks').mockResolvedValue([]);
    return jest.spyOn(videoClock, 'setClock').mockResolvedValue({});
};

describe('finding a dive\'s recordings on the video server', () => {
    const inside = '20300102_163000_Fwd.mp4';
    const before = '20300102_120000_Fwd.mp4';
    const clip = 'Fishy clip 1_OSD off_20300102_170000 Fwd.mp4';
    const known = '20300102_171500_Fwd.mp4';
    const everything = [item(inside, 30), item(before, 30), item(clip, 1), item(known, 30)];

    test('a recording inside the dive is added with the clock its file name gives, set by whoever pressed', async () => {
        aDive();
        onTheServer([item(inside, 30)]);
        const set = clockSet();

        const result = await service.findRecordings(1, 7);

        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0][0]).toEqual({ videoSource: inside, start: '2030-01-02T16:30:00.000Z', source: 'file-name', userId: 7 });
        expect(result.added).toEqual([inside]);
    });

    test('an older cruise\'s recording, survey, dive and line ahead of the stamp, is added the same way', async () => {
        const older = 'SURVEY2030B_Dive9_Line1730_20300102_163000_Fwd.mp4';
        aDive();
        onTheServer([item(older, 30)]);
        const set = clockSet();

        const result = await service.findRecordings(1, 7);

        expect(set.mock.calls[0][0]).toEqual({ videoSource: older, start: '2030-01-02T16:30:00.000Z', source: 'file-name', userId: 7 });
        expect(result.added).toEqual([older]);
    });

    test('which names are recordings: the recorder\'s, the older cruises\', never a clip or highlight', () => {
        for (const name of ['20300102_163000_Fwd.mp4', 'SURVEY2030B_Dive9_Line1730_20300102_163000_Fwd.mp4', 'SURVEY-2030_Dive9_Line12_20300102_163000_Aft.MP4']) {
            expect(videoClock.isRecordingName(name)).toBe(true);
        }
        for (const name of ['Fishy clip 1_OSD off_20300102_170000 Fwd.mp4', 'SURVEY-2030_126_2_23-35-28_HIGHLIGHTVID.mp4', 'SURVEY2030B_Dive9_20300102_163000_Fwd.mp4', '']) {
            expect(videoClock.isRecordingName(name)).toBe(false);
        }
    });

    test('a recording that ended before the dive started is not added', async () => {
        aDive();
        onTheServer(everything);
        const set = clockSet();

        const result = await service.findRecordings(1, 7);

        expect(set.mock.calls.map(([r]) => r.videoSource)).not.toContain(before);
        expect(result.added).not.toContain(before);
    });

    test('a clip cut from a recording is not a recording, though its name holds a time inside the dive', async () => {
        aDive();
        onTheServer(everything);
        const set = clockSet();

        await service.findRecordings(1, 7);

        expect(set.mock.calls.map(([r]) => r.videoSource)).not.toContain(clip);
    });

    test('a recording MARP already has a clock for keeps it, whatever set it, and times records named for it since (#408)', async () => {
        aDive({ held: [known] });
        onTheServer(everything);
        const set = clockSet(3);

        const result = await service.findRecordings(1, 7);

        expect(set.mock.calls.map(([r]) => r.videoSource)).toEqual([inside]);
        expect(videoClock.retime.mock.calls).toEqual([[known]]);
        // Stream links on the dive take their session's video before the clocks time them.
        expect(videoClock.nameStreamLinks.mock.calls).toEqual([[{ diveId: 1 }]]);
        expect(videoClock.nameStreamLinks.mock.invocationCallOrder[0]).toBeLessThan(videoClock.retime.mock.invocationCallOrder[0]);
        expect(result).toMatchObject({ found: 2, added: [inside], retimed: 3 });
    });

    test('one recording that cannot be added does not stop the others', async () => {
        aDive();
        onTheServer([item(inside, 30), item(known, 30)]);
        clockSet();
        jest.spyOn(videoClock, 'setClock').mockImplementation(async ({ videoSource }) => {
            if (videoSource === inside) throw new Error('refused');
            return {};
        });

        const result = await service.findRecordings(1, 7);

        expect(result.added).toEqual([known]);
        expect(result.failed).toEqual([{ name: inside, error: 'refused' }]);
    });

    test('the lines a newly added forward recording covers are marked to read again, and nothing is queued', async () => {
        const lines = [
            { diveId: 1, label: 'A', start: new Date(START.getTime() + 5 * MIN), end: new Date(START.getTime() + 20 * MIN) },
            { diveId: 1, label: 'B', start: new Date(START.getTime() + 40 * MIN), end: new Date(START.getTime() + 50 * MIN) },
        ];
        const sqls = aDive({ lines: lines.map((l) => ({ ...l, start_utc: l.start, end_utc: l.end })) });
        onTheServer([item(inside, 30)]); // 16:30 to 17:00: line B only
        clockSet();
        // Queueing is off in tests; on here as on a server that does not read (the reader takes the queue).
        const env = { worker: process.env.JEST_WORKER_ID, read: process.env.POSITIONAL_VIDEO_READ };
        delete process.env.JEST_WORKER_ID;
        process.env.POSITIONAL_VIDEO_READ = 'off';
        try {
            const result = await service.findRecordings(1, 7);
            // Read only when someone asks (2026-12-23): marked out of date, never queued.
            expect(sqls.filter((s) => /INSERT INTO positional_video_reads/.test(s.sql))).toEqual([]);
            const marked = sqls.filter((s) => /UPDATE positional_video_reads SET code_version = 'out of date'/.test(s.sql)).map((s) => s.replacements.labels);
            expect(marked).toEqual([['B']]);
            expect(result.reread).toBe(1);
        } finally {
            process.env.JEST_WORKER_ID = env.worker;
            if (env.read === undefined) delete process.env.POSITIONAL_VIDEO_READ; else process.env.POSITIONAL_VIDEO_READ = env.read;
        }
    });
});

describe('adding a recording by hand', () => {
    /** The video server holds this one file, found by its name. */
    function onlyFile(name, minutes) {
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: `id-${name}` }, score: 100 });
        jest.spyOn(jellyfinRepository, 'getVideoFrameRate').mockResolvedValue({ realFrameRate: 25 });
        jest.spyOn(jellyfinRepository, 'getItem').mockResolvedValue(item(name, minutes, `id-${name}`));
    }

    test('a name with no time in it is refused without a typed start', async () => {
        const name = 'camera dump one.mp4';
        aDive();
        onlyFile(name, 30);
        const set = clockSet();

        await expect(service.addRecording(1, { videoSource: name }, 7)).rejects.toThrow(/no time in it/);
        expect(set).not.toHaveBeenCalled();
    });

    test('with a typed start it is added, its clock entered, the time read as UTC', async () => {
        const name = 'camera dump two.mp4';
        aDive();
        onlyFile(name, 30);
        const set = clockSet();

        const result = await service.addRecording(1, { videoSource: name, start: '2030-01-02 16:45:00' }, 7);

        expect(set.mock.calls[0][0]).toEqual({ videoSource: name, start: '2030-01-02T16:45:00.000Z', source: 'entered', userId: 7 });
        expect(result).toMatchObject({ added: name, clockFrom: 'entered', kept: false });
    });

    test('without a typed start, a clock MARP already has is kept', async () => {
        const name = '20300102_164500_Fwd.mp4';
        aDive({ have: { start: new Date(Date.UTC(2030, 0, 2, 16, 44, 58)), clockFrom: 'synced' } });
        onlyFile(name, 30);
        const set = clockSet();

        const result = await service.addRecording(1, { videoSource: name }, 7);

        expect(set).not.toHaveBeenCalled();
        expect(result).toMatchObject({ kept: true, clockFrom: 'synced', start: '2030-01-02T16:44:58.000Z' });
    });

    test('a recording its start puts outside the dive is refused', async () => {
        const name = '20300102_090000_Fwd.mp4';
        aDive();
        onlyFile(name, 30);
        const set = clockSet();

        await expect(service.addRecording(1, { videoSource: name }, 7)).rejects.toThrow(/not inside dive 9/);
        expect(set).not.toHaveBeenCalled();
    });

    test('only the recording asked for is added: a loose match to another file is refused', async () => {
        const asked = '20300102_165000_Fwd.mp4';
        aDive();
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: 'other' }, score: 100 });
        jest.spyOn(jellyfinRepository, 'getVideoFrameRate').mockResolvedValue({ realFrameRate: 25 });
        jest.spyOn(jellyfinRepository, 'getItem').mockResolvedValue(item('20300102_165000_Fwd copy.mp4', 30, 'other'));
        const set = clockSet();

        await expect(service.addRecording(1, { videoSource: asked }, 7)).rejects.toThrow(/no recording called/);
        expect(set).not.toHaveBeenCalled();
    });
});

describe('how much of a line a forward recording covers', () => {
    test('the share of the line under any recording, overlaps counted once', () => {
        expect(service.coveredShare(0, 100, [])).toBe(0);
        expect(service.coveredShare(0, 100, [[-50, 150]])).toBe(1);
        expect(service.coveredShare(0, 100, [[0, 40], [30, 60]])).toBeCloseTo(0.6);
        expect(service.coveredShare(0, 100, [[80, 120], [10, 20]])).toBeCloseTo(0.3);
        expect(service.coveredShare(0, 100, [[200, 300]])).toBe(0);
        expect(service.coveredShare(100, 100, [[0, 200]])).toBe(0);
    });
});

describe('the dive\'s recordings, as the Process page lists them', () => {
    // The real database answers: who set a clock is the person's name, as everywhere else on the
    // dashboard, not their sign-in. Seeds its own user and recording, and removes them.
    test('each recording comes with its clock, where the clock came from, and the name of who set it', async () => {
        const real = db.sequelize.query.bind(db.sequelize);
        const SELECT = { type: db.Sequelize.QueryTypes.SELECT };
        const tag = `find-recordings-${process.pid}-${Date.now()}`;
        const name = '20990101_000500_Fwd.mp4';
        const [user] = await real(`INSERT INTO users (name, username, "createdAt", "updatedAt") VALUES ('Clock Setter', :tag, NOW(), NOW()) RETURNING user_id`, { replacements: { tag }, ...SELECT });
        await real(`INSERT INTO videos (video_source, recorded_start, start_source, start_set_by, start_set_at) VALUES (:name, '2099-01-01T00:05:00Z', 'entered', :by, NOW())`,
            { replacements: { name, by: user.user_id } });
        try {
            jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options) => {
                // A made-up dive in 2099: only the seeded recording falls in it.
                if (/FROM dives WHERE id/.test(sql)) return [{ id: -1, dive: 'none', start: new Date(Date.UTC(2099, 0, 1)), end: new Date(Date.UTC(2099, 0, 1, 1)) }];
                return real(sql, options);
            });
            jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockRejectedValue(new Error('not on the server'));

            const result = await service.recordingsOfDive(-1);

            expect(result.recordings).toHaveLength(1);
            expect(result.recordings[0]).toMatchObject({ name, clockFrom: 'entered', setBy: 'Clock Setter', inServer: false });
            expect(new Date(result.recordings[0].start).toISOString()).toBe('2099-01-01T00:05:00.000Z');
        } finally {
            await real('DELETE FROM videos WHERE video_source = :name', { replacements: { name } });
            await real('DELETE FROM users WHERE user_id = :id', { replacements: { id: user.user_id } });
        }
    });
});
