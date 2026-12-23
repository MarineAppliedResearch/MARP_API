'use strict';
/**
 * Reading one stretch of a dive recording (#405, R19, 2026-12-22), in a worker thread so the
 * server keeps answering while it runs.
 *
 * ffmpeg decodes the stream MARP asks Jellyfin for (A25: the video server's own lower-quality
 * stream), keeps the green channel only -- the red lasers fade -- at 640x360 and a fixed frame rate,
 * and hands over raw frames. OpenCV (installed with MARP, A24) finds corners away from the burned-in
 * overlay and follows them to the next frame and back, keeping a point only when it comes back to
 * within half a pixel. Each frame pair is then fitted (positional-motion.js).
 *
 * Input (workerData): { url, seekS, durationS, fps, ffmpeg, startT } -- startT is the stretch's
 * first frame on the file-name clock, in seconds since 2000.
 * Messages out: { type: 'frames', frames: [{t, n, yaw?, fwd?, side?, down?, fitPx?}] },
 * { type: 'progress', doneS }, { type: 'done', frames }, { type: 'error', message }.
 *
 * @fileoverview The video reader's worker thread.
 * @module service/positional-video-worker
 */

const { parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const motion = require('./positional-motion');

const { url, seekS, durationS, fps, ffmpeg, startT } = workerData;
const W = motion.CAMERA.width; const H = motion.CAMERA.height; const SIZE = W * H;

const cv = require('@techstark/opencv-js');
const ready = () => new Promise((resolve) => { if (cv.Mat) resolve(); else cv.onRuntimeInitialized = resolve; });

ready().then(() => {
    // The overlay mask: 255 where corners may be found.
    const mask = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(255));
    for (const [x0, y0, x1, y1] of motion.OVERLAY) {
        cv.rectangle(mask, new cv.Point(Math.round(x0 * W), Math.round(y0 * H)), new cv.Point(Math.round(x1 * W) - 1, Math.round(y1 * H) - 1), new cv.Scalar(0), -1);
    }
    const winSize = new cv.Size(21, 21);
    const crit = new cv.TermCriteria(cv.TERM_CRITERIA_EPS | cv.TERM_CRITERIA_COUNT, 30, 0.01);
    let prev = null;
    let k = 0;
    const frames = [];
    let batch = [];

    /** One frame pair: corners in the first, followed to the second and back. */
    function pair(g0, g1) {
        const p0 = new cv.Mat(); const p1 = new cv.Mat(); const pb = new cv.Mat();
        const st = new cv.Mat(); const st2 = new cv.Mat(); const e1 = new cv.Mat(); const e2 = new cv.Mat();
        try {
            cv.goodFeaturesToTrack(g0, p0, 600, 0.005, 7, mask, 7);
            if (!p0.rows) return { n: 0 };
            cv.calcOpticalFlowPyrLK(g0, g1, p0, p1, st, e1, winSize, 3, crit);
            cv.calcOpticalFlowPyrLK(g1, g0, p1, pb, st2, e2, winSize, 3, crit);
            const a = []; const b = [];
            for (let i = 0; i < p0.rows; i++) {
                if (!st.data[i] || !st2.data[i]) continue;
                const fb = Math.hypot(p0.data32F[2 * i] - pb.data32F[2 * i], p0.data32F[2 * i + 1] - pb.data32F[2 * i + 1]);
                if (fb >= 0.5) continue;
                a.push(p0.data32F[2 * i], p0.data32F[2 * i + 1]); b.push(p1.data32F[2 * i], p1.data32F[2 * i + 1]);
            }
            return motion.fitPair(a, b, fps);
        } finally {
            for (const m of [p0, p1, pb, st, st2, e1, e2]) m.delete();
        }
    }

    const args = ['-hide_banner', '-loglevel', 'error', ...(seekS > 0 ? ['-ss', String(seekS)] : []), '-i', url,
        ...(durationS ? ['-t', String(durationS)] : []), '-an',
        '-vf', `fps=${fps},scale=${W}:${H},format=gbrp,extractplanes=g`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'];
    const child = spawn(ffmpeg || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = Buffer.alloc(0);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
    child.stdout.on('data', (chunk) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= SIZE) {
            const g = new cv.Mat(H, W, cv.CV_8UC1);
            g.data.set(pending.subarray(0, SIZE));
            pending = pending.subarray(SIZE);
            if (prev) {
                const r = pair(prev, g);
                const fr = { t: startT + (k - 1) / fps, ...r };
                frames.push(fr); batch.push(fr);
                prev.delete();
            }
            prev = g; k += 1;
            if (batch.length >= 250) { parentPort.postMessage({ type: 'progress', doneS: k / fps }); batch = []; }
        }
    });
    child.on('close', (code) => {
        if (prev) prev.delete();
        if (code !== 0 && !frames.length) parentPort.postMessage({ type: 'error', message: `ffmpeg stopped (${code}): ${stderr.trim().split('\n').pop() || 'no frames'}` });
        else parentPort.postMessage({ type: 'done', frames });
    });
    child.on('error', (e) => parentPort.postMessage({ type: 'error', message: `ffmpeg could not start: ${e.message}` }));
});
