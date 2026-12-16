/**
 * Which California MPA a point falls inside, from CDFW's boundaries (#393).
 *
 * The Dive map colours a site by its recorded designation. Only CAMPA's files record one,
 * so a site from the older surveys has none; this places it by the boundary instead. The
 * map shows the two differently: a boundary says where a site is today, not what it was
 * designated when it was surveyed, and it cannot tell a reference site from any other.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /** Ray casting: is [lon, lat] inside this ring of [lon, lat] points? */
    function inRing(lon, lat, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];
            if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }

    // A polygon's first ring is its outline; the rest are holes cut out of it.
    const inPolygon = (lon, lat, rings) => inRing(lon, lat, rings[0]) && !rings.slice(1).some((h) => inRing(lon, lat, h));

    /**
     * The first MPA feature containing the point, or null.
     *
     * @param {number} lon
     * @param {number} lat
     * @param {Object} fc - GeoJSON FeatureCollection of Polygon / MultiPolygon features.
     * @returns {Object|null} The feature.
     */
    function mpaAt(lon, lat, fc) {
        for (const f of (fc && fc.features) || []) {
            const g = f.geometry;
            if (!g) continue;
            const polygons = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
            if (polygons.some((rings) => inPolygon(lon, lat, rings))) return f;
        }
        return null;
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { mpaAt };
    else root.mpaAt = mpaAt;
})(this);
