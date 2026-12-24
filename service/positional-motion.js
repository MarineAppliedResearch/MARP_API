'use strict';
/**
 * The ROV's motion from its forward camera (#405, R19, 2026-12-22), as the video-flow feasibility
 * study measured it: points followed from one frame to the next, fitted to a camera tilted down
 * over a flat floor.
 *
 * The image motion of a floor point at normalised image position (x, y) is (Longuet-Higgins and
 * Prazdny) u = (-Tx + x Tz)/Z + wx x y - wy (1 + x^2) + wz y and v = (-Ty + y Tz)/Z +
 * wx (1 + y^2) - wy x y - wz x. A flat floor a height h below a camera tilted down by theta gives
 * 1/Z = (sin theta + y cos theta)/h, so the fit is linear in the three turning rates and the three
 * speeds divided by h. Each frame pair is solved by reweighted least squares (Tukey's biweight),
 * so particles, fish and laser spots that do not move with the floor count for nothing. Turning
 * needs no scale; the speeds come out divided by the height, which the altimeter supplies.
 *
 * Pure functions only; reading the video is positional-video-worker.js.
 *
 * @fileoverview Camera motion over a flat floor.
 * @module service/positional-motion
 */

/**
 * The camera, as the study assumed for Beagle's forward camera at 640x360: tilted 25° down, a 70°
 * field of view (a 457 px focal length). The burned-in overlay is masked out by these fractions.
 */
const CAMERA = { width: 640, height: 360, focalPx: 457, tiltDeg: 25 };
const OVERLAY = [
    [0, 0, 1, 0.13],        // top band: range, heading tape, altitude, date
    [0, 0, 0.17, 0.30],     // left column: turns, pitch, roll, depth
    [0.84, 0, 1, 0.22],     // right column: time, temperature
];

/** Solve a small square system by Gaussian elimination with partial pivoting; null if singular. */
function solve(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
        if (Math.abs(M[p][c]) < 1e-12) return null;
        [M[c], M[p]] = [M[p], M[c]];
        for (let r = c + 1; r < n; r++) {
            const f = M[r][c] / M[c][c];
            for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
        }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
        let s = M[r][n];
        for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
        x[r] = s / M[r][r];
    }
    return x;
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };

/**
 * One frame pair's motion from its matched points.
 *
 * @param {Float32Array|number[]} p0 - x0, y0, x1, y1, ... in pixels, in the first frame.
 * @param {Float32Array|number[]} p1 - The same points in the second frame.
 * @param {number} fps - Frames per second of the pair (their spacing).
 * @returns {{n, yaw, fwd, side, down, fitPx}|{n}} yaw in °/s; fwd, side, down in heights per second;
 *   fitPx the median leftover motion of a point, in pixels per 1/25 s -- not per frame, so the limit
 *   the study set at 25 frames a second (0.8 px) means the same at any reading rate (MARP reads at
 *   10, where a frame's leftover is 2.5 times larger). Just `n` when too few points.
 */
function fitPair(p0, p1, fps, cam = CAMERA) {
    const th = (cam.tiltDeg * Math.PI) / 180; const s = Math.sin(th); const c = Math.cos(th);
    const f = cam.focalPx; const cx = cam.width / 2; const cy = cam.height / 2;
    const X = []; const Y = []; const DU = []; const DV = []; const R = [];
    for (let i = 0; i < p0.length; i += 2) {
        const x = (p0[i] - cx) / f; const y = (p0[i + 1] - cy) / f;
        const rho = s + y * c;
        if (rho <= 0.03) continue;  // above the horizon of the floor
        X.push(x); Y.push(y); R.push(rho);
        DU.push(((p1[i] - p0[i]) / f) * fps); DV.push(((p1[i + 1] - p0[i + 1]) / f) * fps);
    }
    const n = X.length;
    if (n < 30) return { n };
    const rowsU = (i) => [X[i] * Y[i], -(1 + X[i] * X[i]), Y[i], -R[i], 0, X[i] * R[i]];
    const rowsV = (i) => [1 + Y[i] * Y[i], -X[i] * Y[i], -X[i], 0, -R[i], Y[i] * R[i]];
    let w = new Array(n).fill(1);
    let p = null; let r2 = [];
    for (let it = 0; it < 6; it++) {
        const AtA = Array.from({ length: 6 }, () => new Array(6).fill(0)); const Atb = new Array(6).fill(0);
        for (let i = 0; i < n; i++) {
            if (!w[i]) continue;
            for (const [row, val] of [[rowsU(i), DU[i]], [rowsV(i), DV[i]]]) {
                for (let a = 0; a < 6; a++) {
                    Atb[a] += w[i] * row[a] * val;
                    for (let b = 0; b < 6; b++) AtA[a][b] += w[i] * row[a] * row[b];
                }
            }
        }
        const sol = solve(AtA, Atb);
        if (!sol) return { n };
        p = sol;
        r2 = X.map((_, i) => {
            const u = rowsU(i).reduce((t, v, k) => t + v * p[k], 0); const v = rowsV(i).reduce((t, q, k) => t + q * p[k], 0);
            return Math.hypot(DU[i] - u, DV[i] - v);
        });
        const scale = 1.4826 * median(r2) + 1e-6;
        w = r2.map((r) => { const uu = r / (4.685 * scale); return uu < 1 ? (1 - uu * uu) ** 2 : 0; });
    }
    const [wx, wy, wz, tx, ty, tz] = p; // eslint-disable-line no-unused-vars
    return { n, yaw: ((wy * c + wz * s) * 180) / Math.PI, fwd: -ty * s + tz * c, side: tx, down: ty * c + tz * s, fitPx: (median(r2) * f) / 25 };
}

/**
 * Frames to seconds on the OSD clock: each second's median of the frames within half a second of
 * it -- a processed second is the value at that second, not over the second after it. `offsetS` is
 * added to the file-name clock (negative when the file name is late).
 *
 * @param {Array<{t: number, n, yaw?, fwd?, side?, down?, fitPx?}>} frames - t in seconds since 2000, file-name clock.
 * @returns {Map<number, {yaw, fwd, side, down, points, fitPx}>}
 */
function perSecond(frames, offsetS = 0) {
    const by = new Map();
    for (const fr of frames) {
        const sec = Math.round(fr.t + offsetS);
        if (!by.has(sec)) by.set(sec, []);
        by.get(sec).push(fr);
    }
    const out = new Map();
    for (const [sec, list] of by) {
        const fitted = list.filter((x) => x.yaw !== undefined);
        out.set(sec, {
            yaw: median(fitted.map((x) => x.yaw)), fwd: median(fitted.map((x) => x.fwd)), side: median(fitted.map((x) => x.side)),
            down: median(fitted.map((x) => x.down)), points: Math.round(median(list.map((x) => x.n)) ?? 0), fitPx: median(fitted.map((x) => x.fitPx)),
        });
    }
    return out;
}

const wrap = (a) => ((a + 180) % 360 + 360) % 360 - 180;
function corr(a, b) {
    const n = a.length; if (n < 3) return null;
    const ma = a.reduce((t, v) => t + v, 0) / n; const mb = b.reduce((t, v) => t + v, 0) / n;
    let sab = 0; let saa = 0; let sbb = 0;
    for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
    return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}
const smooth3 = (m) => new Map([...m].map(([k, v]) => { const xs = [m.get(k - 1), v, m.get(k + 1)].filter((x) => x !== undefined && x !== null); return [k, xs.reduce((t, x) => t + x, 0) / xs.length]; }));

/**
 * The video's clock against the OSD's, found automatically (A22): the shift that best lines up the
 * video's turning with the compass's. Only trusted where the ROV turned enough to tell, and the
 * match is good; otherwise null, and the file name's clock is used.
 *
 * @param {Array<{t, yaw?}>} frames - The recording's frames, file-name clock.
 * @param {Map<number, number>} heading - The compass by second (OSD clock).
 * @returns {{offsetS: number, r: number, seconds: number}|null}
 */
function clockOffset(frames, heading, { minR = 0.5, minSeconds = 60, range = 3, step = 0.1 } = {}) {
    const rate = new Map();
    for (const [sec, h] of heading) {
        const a = heading.get(sec - 1); const b = heading.get(sec + 1);
        if (a !== undefined && b !== undefined && a !== null && b !== null && h !== null) rate.set(sec, wrap(b - a) / 2);
    }
    const compass = smooth3(rate);
    let best = null;
    for (let L = -range; L <= range + 1e-9; L += step) {
        const vid = perSecond(frames, L);
        const yaw = smooth3(new Map([...vid].filter(([, v]) => v.yaw !== null).map(([k, v]) => [k, v.yaw])));
        const a = []; const b = [];
        for (const [k, y] of yaw) if (compass.has(k)) { a.push(y); b.push(compass.get(k)); }
        const r = corr(a, b);
        if (r !== null && (!best || r > best.r)) best = { offsetS: Math.round(L * 10) / 10, r: Math.round(r * 100) / 100, seconds: a.length };
    }
    return best && best.r >= minR && best.seconds >= minSeconds ? best : null;
}

module.exports = { CAMERA, OVERLAY, solve, fitPair, perSecond, clockOffset };
