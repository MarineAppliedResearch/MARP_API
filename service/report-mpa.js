'use strict';

/**
 * Which MPA a point lies in, from the boundaries the Dive map draws
 * (frontend/shared/data/ca-mpa-boundaries.geojson). The test reports (#408) use it to tell MPA
 * from reference by the track, since many older sites have no designation recorded.
 *
 * @module service/report-mpa
 */

const fs = require('fs');
const path = require('path');

// When each region's MPAs took effect. The northern Channel Islands reserves are older (2003),
// and the federal ones there 2007.
const REGION_YEAR = { NCSR: 2012, NCCSR: 2010, SFBSR: 2011, CCSR: 2007, SCSR: 2012 };
const NCI_2003 = /^(Harris Point|Carrington Point|Gull Island|Scorpion|Anacapa Island|Judith Rock|Painted Cave|Skunk Point|South Point|Richardson Rock|Santa Barbara Island|Footprint)\b/;
// Where boundaries overlap (a federal reserve over a state one), the state one names the point.
const TYPE_RANK = ['SMR', 'SMCA (No-Take)', 'SMCA', 'SMRMA', 'SMP', 'FMR', 'FMCA', 'Special Closure'];
const rank = (t) => { const i = TYPE_RANK.indexOf(t); return i < 0 ? 99 : i; };

let mpas = null;
function loadMpas() {
    if (mpas) return mpas;
    const file = path.join(__dirname, '..', 'frontend', 'shared', 'data', 'ca-mpa-boundaries.geojson');
    const g = JSON.parse(fs.readFileSync(file, 'utf8'));
    mpas = g.features.map((f) => {
        const polys = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [f.geometry.coordinates];
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        for (const ring of polys.flat()) for (const [x, y] of ring) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const p = f.properties;
        const year = /^F/.test(p.Type) ? 2007 : NCI_2003.test(p.NAME) ? 2003 : REGION_YEAR[p.Study_Regi] ?? null;
        return { name: p.NAME, type: p.Type, region: p.Study_Regi, year, polys, box: [x0, y0, x1, y1] };
    });
    return mpas;
}

function inRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

/** The MPA a point lies in ({name, type, region, year}), or null. */
function mpaAt(lat, lon) {
    if (lat === null || lon === null || lat === undefined || lon === undefined) return null;
    const hits = loadMpas().filter((m) => lon >= m.box[0] && lon <= m.box[2] && lat >= m.box[1] && lat <= m.box[3]
        && m.polys.some(([outer, ...holes]) => inRing(lon, lat, outer) && !holes.some((h) => inRing(lon, lat, h))));
    hits.sort((a, b) => rank(a.type) - rank(b.type));
    const m = hits[0];
    return m ? { name: m.name, type: m.type, region: m.region, year: m.year } : null;
}

module.exports = { mpaAt };
