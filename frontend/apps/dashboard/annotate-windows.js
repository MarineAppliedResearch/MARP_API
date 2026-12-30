/**
 * Start work's windows (#418): the video, the species picker, the data screen and the Dive map,
 * each opened where the person last left it and kept there on their account.
 *
 * Each window saves its own place as it is moved or resized (`remember`); Start work reads the
 * four places and opens each window with them (`features`). Chrome keeps a window on the screen
 * it is opened from until MARP may place windows; `askToPlace` asks for that once.
 *
 * Loaded by pages as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    const WINDOWS = Object.freeze({
        video: { name: 'marp-dive-video', key: 'annotate.window.video', width: 1280, height: 800 },
        picker: { name: 'marp-work-picker', key: 'annotate.window.picker', width: 1280, height: 900 },
        data: { name: 'marp-work-data', key: 'annotate.window.data', width: 1400, height: 900 },
        map: { name: 'marp-work-map', key: 'annotate.window.map', width: 1200, height: 860 },
    });

    /* A saved place, if it is one: whole numbers, and a size a window can have. */
    function placeOf(value) {
        if (!value || typeof value !== 'object') return null;
        const { left, top, width, height } = value;
        if (![left, top, width, height].every(Number.isFinite) || width < 200 || height < 150) return null;
        return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
    }

    /* The window.open features for one window: its saved place, or its usual size. */
    function features(which, saved) {
        const w = WINDOWS[which];
        const place = placeOf(saved);
        return place
            ? `popup,left=${place.left},top=${place.top},width=${place.width},height=${place.height}`
            : `popup,width=${w.width},height=${w.height}`;
    }

    /* In a window: save where it is whenever it settles somewhere new. */
    function remember(which, save) {
        const w = WINDOWS[which];
        let seen = '';
        let saved = '';
        return setInterval(() => {
            const place = { left: window.screenX, top: window.screenY, width: window.innerWidth, height: window.innerHeight };
            const key = JSON.stringify(place);
            if (key === seen && key !== saved) { saved = key; save(w.key, place); }
            seen = key;
        }, 1500);
    }

    /* Ask once to place windows on any screen (Chrome's window management). Not waited for. */
    function askToPlace() {
        try { if (typeof window.getScreenDetails === 'function') window.getScreenDetails().catch(() => {}); } catch { /* Not offered. */ }
    }

    /* A personal setting, saved through MARP. */
    function savePreference(key, value) {
        return fetch(`/api/v2/me/preferences/${encodeURIComponent(key)}`, {
            method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }),
        }).catch(() => {});
    }

    /*
     * The old program's video keys, passed from the picker and the data screen to the video
     * window so they work whichever window has the focus (#418): the speed ladder Q-\, J K L,
     * M and Down, Space, Left/Right and A/S. The video window decides what each does.
     */
    const VIDEO_KEYS = new Set(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']', '\\', 'j', 'k', 'l', 'm', 'a', 's', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowDown']);
    function isVideoKey(event) {
        if (!event || event.ctrlKey || event.metaKey || event.altKey) return false;
        const k = event.key && event.key.length === 1 ? event.key.toLowerCase() : event.key;
        return VIDEO_KEYS.has(k);
    }
    const typing = (target) => Boolean(target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]'));

    const api = { WINDOWS, placeOf, features, remember, askToPlace, savePreference, isVideoKey, typing };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateWindows = api;
}(typeof self !== 'undefined' ? self : this));
