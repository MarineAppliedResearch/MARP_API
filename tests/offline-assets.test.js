/**
 * MARP works with no internet access: no page loads anything from an outside address.
 *
 * Every library a page uses is kept in `frontend/shared/vendor/` and served by MARP; reference
 * data such as the California MPA boundaries is in `frontend/shared/data/`; base-map tiles come
 * through MARP's own tile cache. This reads the frontend's files off disk and fails on any
 * http(s) address in them that is not on the short list below, each with its reason -- so a CDN
 * link added to a page fails here rather than in the field with no network.
 *
 * Pure file reading; nothing here touches the database or the network.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const FRONTEND = path.join(__dirname, '..', 'frontend');
const VENDOR = path.join(FRONTEND, 'shared', 'vendor');

/** Folders that are not served pages: dependencies, the vendored libraries themselves, dev tools and tests. */
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'tools', 'tests', 'test', 'test-results', 'playwright-report', 'dist']);

/** Addresses that are not loads from the internet, each with why. */
const ALLOWED = [
    [/^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/, 'this machine'],
    [/^http:\/\/www\.w3\.org\//, 'an XML namespace (SVG), an identifier the browser never fetches'],
    [/^http:\/\/schemas\.openxmlformats\.org\//, 'the XML namespaces of an Excel file, never fetched either'],
    [/^https:\/\/jellyfin\.local\//, 'made-up addresses in the mock data of the ML dashboard'],
    [/^https:\/\/…/, 'placeholder text in a mockup'],
];

function files(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) files(path.join(dir, entry.name), out); continue; }
        if (/\.(html|js|mjs|css)$/.test(entry.name) && !/^playwright\.config/.test(entry.name)) out.push(path.join(dir, entry.name));
    }
    return out;
}

describe('MARP works offline', () => {
    test('no page, script or stylesheet loads anything from the internet', () => {
        const found = [];
        for (const file of files(FRONTEND)) {
            fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
                for (const m of line.matchAll(/https?:\/\/[^\s"'`)<>]+/g)) {
                    if (!ALLOWED.some(([re]) => re.test(m[0]))) found.push(`${path.relative(FRONTEND, file)}:${i + 1}  ${m[0]}`);
                }
                // A protocol-relative src or href ("//cdn...") is an internet load too.
                for (const m of line.matchAll(/(?:src|href)\s*=\s*["']\/\/[^"']+/g)) found.push(`${path.relative(FRONTEND, file)}:${i + 1}  ${m[0]}`);
            });
        }
        expect(found).toEqual([]);
    });

    test('every vendored library says which release it is and carries its licence', () => {
        const missing = [];
        for (const lib of fs.readdirSync(VENDOR, { withFileTypes: true }).filter((d) => d.isDirectory())) {
            const names = fs.readdirSync(path.join(VENDOR, lib.name));
            if (!names.includes('VERSION')) missing.push(`${lib.name}: no VERSION`);
            if (!names.some((n) => /^LICEN[CS]E/i.test(n))) missing.push(`${lib.name}: no LICENSE`);
        }
        expect(missing).toEqual([]);
    });

    test('the MPA boundaries the Dive map draws are served by MARP, all of them', () => {
        const fc = JSON.parse(fs.readFileSync(path.join(FRONTEND, 'shared', 'data', 'ca-mpa-boundaries.geojson'), 'utf8'));
        expect(fc.type).toBe('FeatureCollection');
        expect(fc.features.length).toBeGreaterThanOrEqual(155);
        expect(fc.exceededTransferLimit).toBeUndefined();
    });
});
