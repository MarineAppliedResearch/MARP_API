/**
 * The Dive map's tile cache (#393): a service worker that keeps every map tile this browser
 * has been shown, so a tile seen once loads from disk afterwards and still draws without a
 * connection.
 *
 * Only tiles someone has actually looked at are kept -- nothing is downloaded ahead, which the
 * tile servers' terms of use ask of a client. Each is served from the cache first; one older
 * than REFRESH_DAYS is still served, and fetched again behind it. Past MAX_TILES the oldest go.
 *
 * Every other request passes through untouched: this only answers for the tile hosts below.
 */

'use strict';

const CACHE = 'marp-map-tiles-v2';
const MAX_TILES = 20000;          // tens of kilobytes each: a few hundred megabytes at most
const REFRESH_DAYS = 60;
const TRIM_EVERY = 200;           // check the count after this many new tiles, not every one
const STORED_AT = 'x-marp-stored-at';

const TILE_HOSTS = [
    /^[abc]\.tile\.openstreetmap\.org$/,
    /^server\.arcgisonline\.com$/,
    /^wms\.gebco\.net$/,
    /^gis\.ngdc\.noaa\.gov$/,
];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
    // Answer for the page that registered it straight away, not from its next load.
    event.waitUntil((async () => {
        for (const name of await caches.keys()) {
            if (name.startsWith('marp-map-tiles-') && name !== CACHE) await caches.delete(name);
        }
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (!TILE_HOSTS.some((host) => host.test(url.hostname))) return;
    event.respondWith(tile(request, event));
});

/* One key per tile: OpenStreetMap serves the same tile from a, b and c. */
function keyOf(url) {
    return url.replace(/^https:\/\/[abc]\.tile\.openstreetmap\.org\//, 'https://tile.openstreetmap.org/');
}

async function tile(request, event) {
    const cache = await caches.open(CACHE);
    const key = keyOf(request.url);
    const kept = await cache.match(key);
    if (kept) {
        const age = Date.now() - Number(kept.headers.get(STORED_AT));
        if (!(age < REFRESH_DAYS * 864e5)) event.waitUntil(fetchAndKeep(request, cache, key).catch(() => null));
        return kept;
    }
    return fetchAndKeep(request, cache, key);
}

let added = 0;
async function fetchAndKeep(request, cache, key) {
    const response = await fetch(request);
    // A real picture only: an error page or a refusal is not kept in its place.
    if (response.ok && response.type !== 'opaque' && /^image\//.test(response.headers.get('content-type') || '')) {
        // Stamped with when it was kept: a tile server's own `Date` is not readable here.
        const headers = new Headers(response.headers);
        headers.set(STORED_AT, String(Date.now()));
        await cache.put(key, new Response(await response.clone().blob(), { status: response.status, headers }));
        if (++added % TRIM_EVERY === 0) await trim(cache);
    }
    return response;
}

/* The oldest first: a cache lists its entries in the order they were put. */
async function trim(cache) {
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_TILES))) await cache.delete(old);
}
