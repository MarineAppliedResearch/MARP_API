/**
 * Values worked out from a processed track when asked for, never stored (#405, R14): distance
 * moved, screen widths and areas, and backsides. Worked out on request so they can never go
 * stale after a redo.
 *
 * They follow what PositionalProcessingScript 5.8 delivered:
 * - **Distance moved** is the straight-line distance from the second before, 0 only at a dive's
 *   first second. The delivered CAMPA 2025 table measures a line's first second from the second
 *   before it, so it is not reset where the line changes (5.8's calculateXYDistance code did).
 * - **Screen widths** are forward range times the vehicle version's constants; **areas** are
 *   distance moved times width.
 * - **Backsides** are stretches where forward range is under the minimum or over the maximum for
 *   more than BACKSIDES_TIME seconds in a row (7 or more at 5.8's defaults). Each second in one
 *   carries its distance moved. That is 5.8's newer calculateBacksides (PFunctions.py), which the
 *   delivered CAMPA 2025 table matches; the older one in the post-GIS pass marked 6 seconds.
 *   Short gaps between backsides are not filled: 5.8's older fillBacksideBlanks (BACKSIDE_BLANKS)
 *   would fill 162 seconds the delivered table does not mark.
 *
 * @fileoverview Derived positional values.
 * @module service/positional-derived
 */

'use strict';

/** 5.8's CONFIG.csv defaults. */
const BACKSIDE_DEFAULTS = { minM: 0.5, maxM: 4, moreThanSeconds: 6 };

/**
 * Derived values for one dive's track.
 *
 * @param {{second: number, x: ?number, y: ?number, forward_range_m: ?number}[]} rows - The dive's
 *   seconds in order.
 * @param {{width_midscreen: number, width_bottomscreen: number}|null} version - The vehicle version's constants;
 *   null for an ROV that has none yet, whose widths and areas are then null.
 * @param {object} [backside] - {minM, maxM, moreThanSeconds}.
 * @returns {object[]} One per row: {second, distance_m, width_midscreen_m, width_bottomscreen_m,
 *   area_midscreen_m2, area_bottomscreen_m2, backside_m}. backside_m is the distance moved for a
 *   second in a backside, null otherwise.
 */
function derive(rows, version, backside = {}) {
    const { minM, maxM, moreThanSeconds } = { ...BACKSIDE_DEFAULTS, ...backside };
    const out = rows.map((r, i) => {
        const prev = rows[i - 1];
        let distance = 0;
        if (prev) {
            distance = [r.x, r.y, prev.x, prev.y].every((v) => v !== null && v !== undefined)
                ? Math.hypot(r.x - prev.x, r.y - prev.y) : null;
        }
        const fr = r.forward_range_m;
        const has = version && fr !== null && fr !== undefined;
        const mid = has ? fr * version.width_midscreen : null;
        const bottom = has ? fr * version.width_bottomscreen : null;
        return {
            second: r.second,
            distance_m: distance,
            width_midscreen_m: mid,
            width_bottomscreen_m: bottom,
            area_midscreen_m2: mid !== null && distance !== null ? distance * mid : null,
            area_bottomscreen_m2: bottom !== null && distance !== null ? distance * bottom : null,
            backside_m: null,
        };
    });
    // A run of out-of-range seconds, as 5.8 grouped them: consecutive rows, a missing forward
    // range ending the run (pandas compared it as false).
    const outOfRange = rows.map((r) => r.forward_range_m !== null && r.forward_range_m !== undefined
        && (r.forward_range_m < minM || r.forward_range_m > maxM));
    for (let i = 0; i < rows.length;) {
        if (!outOfRange[i]) { i += 1; continue; }
        let j = i;
        while (j < rows.length && outOfRange[j]) j += 1;
        if (j - i > moreThanSeconds) for (let k = i; k < j; k++) out[k].backside_m = out[k].distance_m;
        i = j;
    }
    return out;
}

module.exports = { BACKSIDE_DEFAULTS, derive };
