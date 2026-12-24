'use strict';
/**
 * The ROV's motion from its forward camera (#405, R19, 2026-12-22): the flat-floor fit, robust to
 * points that do not move with the floor, per-second medians, and the video's clock found by
 * matching its turning to the compass. Made-up points; no video.
 */
const { CAMERA, fitPair, perSecond, clockOffset, solve } = require('../service/positional-motion');

const th = (CAMERA.tiltDeg * Math.PI) / 180; const S = Math.sin(th); const C = Math.cos(th);
const f = CAMERA.focalPx; const cx = CAMERA.width / 2; const cy = CAMERA.height / 2;

/** Points on the floor and where they move to in one frame, for a given motion (rad/s, heights/s). */
function flow({ wx = 0, wy = 0, wz = 0, tx = 0, ty = 0, tz = 0 }, fps = 10, n = 300, seed = 1) {
    let r = seed;
    const rand = () => { r = (r * 16807) % 2147483647; return r / 2147483647; };
    const p0 = []; const p1 = [];
    for (let i = 0; i < n; i++) {
        const px = 40 + rand() * (CAMERA.width - 80); const py = 140 + rand() * (CAMERA.height - 160);
        const x = (px - cx) / f; const y = (py - cy) / f; const rho = S + y * C;
        const u = -tx * rho + x * tz * rho + wx * x * y - wy * (1 + x * x) + wz * y;
        const v = -ty * rho + y * tz * rho + wx * (1 + y * y) - wy * x * y - wz * x;
        p0.push(px, py); p1.push(px + (u * f) / fps, py + (v * f) / fps);
    }
    return { p0, p1 };
}

describe('the flat-floor fit', () => {
    test('a small linear system solves; a singular one says so', () => {
        expect(solve([[2, 1], [1, 3]], [3, 5]).map((x) => Math.round(x * 1000) / 1000)).toEqual([0.8, 1.4]);
        expect(solve([[1, 2], [2, 4]], [1, 2])).toBeNull();
    });

    test('a turn about the vertical comes back as the yaw rate, with no speed', () => {
        const yaw = (10 * Math.PI) / 180; // 10 °/s
        const { p0, p1 } = flow({ wy: yaw * C, wz: yaw * S });
        const m = fitPair(p0, p1, 10);
        expect(m.yaw).toBeCloseTo(10, 1);
        expect(Math.abs(m.fwd)).toBeLessThan(0.01);
        expect(Math.abs(m.side)).toBeLessThan(0.01);
    });

    test('moving forward comes back as forward speed over the height', () => {
        // Forward along the floor at 0.4 heights a second: in the tilted camera, ty and tz.
        const fwd = 0.4;
        const { p0, p1 } = flow({ ty: -fwd * S, tz: fwd * C });
        const m = fitPair(p0, p1, 10);
        expect(m.fwd).toBeCloseTo(0.4, 2);
        expect(Math.abs(m.yaw)).toBeLessThan(0.1);
        expect(m.fitPx).toBeLessThan(0.01);
    });

    test('particles and fish that do not move with the floor count for nothing', () => {
        const fwd = 0.4;
        const { p0, p1 } = flow({ ty: -fwd * S, tz: fwd * C });
        // A fifth of the points are particles drifting across the view.
        for (let i = 0; i < p0.length; i += 10) { p1[i] = p0[i] + 9; p1[i + 1] = p0[i + 1] - 7; }
        expect(fitPair(p0, p1, 10).fwd).toBeCloseTo(0.4, 2);
    });

    test('too few points: no fit', () => {
        const { p0, p1 } = flow({ wy: 0.1 }, 10, 20);
        expect(fitPair(p0, p1, 10)).toEqual({ n: 20 });
    });
});

describe('frames to seconds, and the video clock', () => {
    test('each second is the median of its frames, after the clock correction', () => {
        // Grouped within half a second of each second: 999.6-1000.4 is second 1000.
        const frames = [0.05, 0.15, 0.95, 1.05].map((t, i) => ({ t: 1000 + t, n: 300, yaw: [1, 2, 9, 4][i], fwd: 0.4, side: 0, down: 0, fitPx: 0.3 }));
        const per = perSecond(frames);
        expect(per.get(1000).yaw).toBe(2);
        expect([...per.keys()]).toEqual([1000, 1001]);
        expect([...perSecond(frames, -0.6).keys()]).toEqual([999, 1000]);
    });

    test('the clock is found where the ROV turned, and not where it did not', () => {
        // The compass turns back and forth; the video shows the same turning 0.8 s late.
        const heading = new Map(); const frames = [];
        const rate = (t) => 8 * Math.sin(t / 7) + 5 * Math.sin(t / 2.3);
        let h = 100;
        for (let s = 0; s < 300; s++) { heading.set(s, ((h % 360) + 360) % 360); h += rate(s); }
        for (let k = 0; k < 3000; k++) { const t = k / 10; frames.push({ t: t + 0.8, n: 300, yaw: rate(t), fwd: 0.4, side: 0, down: 0, fitPx: 0.3 }); }
        const found = clockOffset(frames, heading);
        expect(found.offsetS).toBeGreaterThanOrEqual(-1.3);
        expect(found.offsetS).toBeLessThanOrEqual(-0.3);
        expect(found.r).toBeGreaterThan(0.8);
        // A straight run: no turning to match, so no offset is claimed.
        const flat = new Map([...heading.keys()].map((s) => [s, 100]));
        expect(clockOffset(frames.map((x) => ({ ...x, yaw: 0.01 * Math.sin(x.t * 13) })), flat)).toBeNull();
    });
});
