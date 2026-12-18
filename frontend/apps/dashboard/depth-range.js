/**
 * The depth range the Dive map colours its tracks by (#393).
 *
 * The range is what is being looked at, not the whole selection: a dive that spans 30 m in a
 * selection spanning 20-476 m would be one colour. So it is taken from the track points inside
 * the view -- the 2nd to the 98th percentile, so one bad reading cannot stretch it -- and from
 * the whole of the tracks when too few points are in view to say anything.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /** Fewer points in view than this, and the view says too little: use the whole tracks. */
    const MIN_IN_VIEW = 20;

    /**
     * @param {Array<Object>} features - GeoJSON line features with `properties.depths`, one per point.
     * @param {Function|null} inView - (lat, lon) -> boolean, or null for every point.
     * @returns {{min: number, max: number, inView: boolean}|null} Null when no point has a depth.
     */
    function depthRangeOf(features, inView) {
        const collect = (keep) => {
            const out = [];
            for (const f of features || []) {
                const c = (f.geometry && f.geometry.coordinates) || [];
                const d = (f.properties && f.properties.depths) || [];
                for (let i = 0; i < c.length; i++) {
                    if (d[i] === null || d[i] === undefined) continue;
                    if (!keep || keep(c[i][1], c[i][0])) out.push(d[i]);
                }
            }
            return out;
        };
        let depths = inView ? collect(inView) : [];
        const viewed = depths.length >= MIN_IN_VIEW;
        if (!viewed) depths = collect(null);
        if (!depths.length) return null;
        depths.sort((a, b) => a - b);
        const min = depths[Math.floor(depths.length * 0.02)];
        let max = depths[Math.min(depths.length - 1, Math.floor(depths.length * 0.98))];
        if (max <= min) max = min + 1;
        return { min, max, inView: viewed };
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { depthRangeOf, MIN_IN_VIEW };
    else root.depthRangeOf = depthRangeOf;
})(this);
