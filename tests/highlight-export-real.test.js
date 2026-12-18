/**
 * A real highlight export: real ffmpeg cutting and joining a real video (#396).
 *
 * The media server is the one thing stood in for -- it is asked for a stream and
 * handed back a video file this test made, which ffmpeg reads exactly as it reads a
 * stream URL. Everything else is what runs in production: the route, the plan, the
 * stream copy, the join.
 *
 * **Needs ffmpeg and ffprobe**, which CI does not install, so CI excludes this by name
 * and `npm run test:clips` runs it. A missing ffmpeg fails here rather than skips.
 *
 * Refs #396, MarineAppliedResearch/VIDEO_PROCESSING_GUI#298.
 *
 * @fileoverview Real ffmpeg test of the highlight export.
 * @module tests/highlight-export-real
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const { FFMPEG_PATH, FFPROBE_PATH } = require('../config/thumbnails');

const { QueryTypes } = db.Sequelize;

const runId = Date.now();

/** What ffprobe says a file holds. */
function probe(file) {
    return JSON.parse(execFileSync(FFPROBE_PATH, [
        '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file,
    ]).toString());
}

describe('A real highlight export', () => {
    let workDir;
    let video;
    let sessionId;

    beforeAll(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-hl-test-'));
        video = path.join(workDir, `source-${runId}.mp4`);

        // Twenty seconds of picture and tone, a keyframe every second, so a fast cut
        // starts at most a second early.
        execFileSync(FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=20',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
            '-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
            video,
        ]);

        const session = await db.sessions.create({ dive: 'Jest HL real', line: `L${runId}`, lineId: runId, type: 'Fish' });
        sessionId = session.session_id;

        // 2s to 5s and 10s to 14s: seven seconds of highlights in two clips.
        for (const [obsID, start, etc] of [[1, '00:00:02', '00:00:05'], [2, '00:00:10', '00:00:14']]) {
            await db.sequelize.query(
                'INSERT INTO observations (session_id, "obsID", comname, taxserial, video_source, "mediaPosition", '
                + '"actualPosition", tc, etc, "createdAt", "updatedAt") '
                + 'VALUES (:sessionId, :obsID, \'Highlight\', 999990, :source, :start, :start, :start, :etc, now(), now())',
                { type: QueryTypes.INSERT, logging: false, replacements: { sessionId, obsID, source: path.basename(video), start, etc } },
            );
        }
    }, 60000);

    afterAll(async () => {
        jest.restoreAllMocks();
        await db.observations.destroy({ where: { session_id: sessionId } });
        await db.sessions.destroy({ where: { session_id: sessionId } });
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('downloads one MP4 holding both clips, with their sound', async () => {
        jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ score: 100, item: { id: 'local' } });
        jest.spyOn(jellyfinRepository, 'buildDirectStreamUrl').mockResolvedValue(video);

        const res = await global.api.get(`/api/v2/sessions/${sessionId}/highlights/video`).buffer(true).parse((r, done) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () => done(null, Buffer.concat(chunks)));
        });

        expect(res.status).toBe(200);

        const out = path.join(workDir, 'downloaded.mp4');
        fs.writeFileSync(out, res.body);

        const info = probe(out);
        const duration = Number(info.format.duration);

        // Seven seconds asked for; a keyframe cut may add up to a second per clip.
        expect(duration).toBeGreaterThanOrEqual(6.8);
        expect(duration).toBeLessThanOrEqual(9.2);
        expect(info.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
    }, 120000);
});
