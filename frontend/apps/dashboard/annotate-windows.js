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
    /*
     * A saved place, if it is one. `width` and `height` are inside the window, as window.open
     * takes them; `outerWidth` and `outerHeight` are the whole window with its title bar and
     * edges, as resizeTo takes them. Only the inside was kept at first, and resizing to it made
     * every window a title bar smaller each session (walkthrough, 2026-12-30).
     */
    function placeOf(value) {
        if (!value || typeof value !== 'object') return null;
        const { left, top, width, height, outerWidth, outerHeight } = value;
        if (![left, top, width, height].every(Number.isFinite) || width < 200 || height < 150) return null;
        const place = { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
        if (Number.isFinite(outerWidth) && Number.isFinite(outerHeight) && outerWidth >= width && outerHeight >= height) {
            Object.assign(place, { outerWidth: Math.round(outerWidth), outerHeight: Math.round(outerHeight) });
        }
        return place;
    }
    /* Where a window is now, to save: inside and whole. */
    const placeNow = () => ({ left: window.screenX, top: window.screenY, width: window.innerWidth, height: window.innerHeight, outerWidth: window.outerWidth, outerHeight: window.outerHeight });
    /*
     * Put an open window at a place: moved, and sized whole when the whole size is known, else
     * the inside plus the window's own title bar and edges as it has them now.
     */
    function putAt(win, place) {
        try {
            win.moveTo(place.left, place.top);
            const w = place.outerWidth ?? place.width + Math.max(0, (win.outerWidth || 0) - (win.innerWidth || 0));
            const h = place.outerHeight ?? place.height + Math.max(0, (win.outerHeight || 0) - (win.innerHeight || 0));
            win.resizeTo(w, h);
        } catch { /* Left where it is. */ }
    }

    /* The window.open features for one window: its saved place, or its usual size. */
    function features(which, saved) {
        const w = WINDOWS[which];
        const place = placeOf(saved);
        return place
            ? `popup,left=${place.left},top=${place.top},width=${place.width},height=${place.height}`
            : `popup,width=${w.width},height=${w.height}`;
    }

    /*
     * Where each window goes when there is no usable saved place (Isaac, 2026-12-30): the four in
     * the four quarters of the screen the Session Viewer is on -- video and map along the top,
     * species picker and data screen along the bottom.
     */
    const QUARTER = { video: [0, 0], map: [1, 0], picker: [0, 1], data: [1, 1] };
    function defaultPlace(which, screen) {
        const [col, row] = QUARTER[which] || [0, 0];
        const width = Math.floor(screen.width / 2);
        const height = Math.floor(screen.height / 2);
        // The whole window fills its quarter, title bar and all.
        return { left: screen.left + col * width, top: screen.top + row * height, width, height, outerWidth: width, outerHeight: height };
    }

    /* A saved place works when most of it lies on one of the screens there are now. */
    function fits(place, screens) {
        return (screens || []).some((sc) => {
            const w = Math.min(place.left + place.width, sc.left + sc.width) - Math.max(place.left, sc.left);
            const h = Math.min(place.top + place.height, sc.top + sc.height) - Math.max(place.top, sc.top);
            return w > 0 && h > 0 && w * h >= 0.5 * place.width * place.height;
        });
    }

    /*
     * The saved place when it fits a screen there is, else the default one on `home`. When the
     * other screens are not known (Chrome has not been allowed to place windows), a saved place is
     * trusted: checked against this screen alone, every window left on another monitor fell back
     * to its quarter here, every session (biologists' walkthrough, 2026-12-30).
     */
    function placeFor(which, saved, screens, home, { screensKnown = true } = {}) {
        const place = placeOf(saved);
        return place && (!screensKnown || fits(place, screens)) ? place : defaultPlace(which, home);
    }

    /*
     * In a window: save where it is whenever it settles somewhere new, and say so to the Session
     * Viewer, which opens the next session's windows from what it holds -- read once when it
     * loaded, it opened every later session where the windows were before they were moved.
     */
    // Opened when first used: open at load, it kept Node's tests from ending.
    let placesChannel = null;
    function tellPlace(which, place) {
        try {
            if (!placesChannel && typeof BroadcastChannel !== 'undefined') placesChannel = new BroadcastChannel('marp-work-places');
            placesChannel?.postMessage({ type: 'place', which, place });
        } catch { /* Nobody listening. */ }
    }
    function remember(which, save) {
        const w = WINDOWS[which];
        let seen = '';
        let saved = '';
        return setInterval(() => {
            const place = placeNow();
            const key = JSON.stringify(place);
            if (key === seen && key !== saved) { saved = key; save(w.key, place); tellPlace(which, place); }
            seen = key;
        }, 1500);
    }

    /* Ask once to place windows on any screen (Chrome's window management). Not waited for. */
    function askToPlace() {
        try { if (typeof window.getScreenDetails === 'function') window.getScreenDetails().catch(() => {}); } catch { /* Not offered. */ }
    }

    /*
     * A session's windows close together (Isaac, 2026-12-30): closing the video, the species
     * picker, the data screen or the dive map closes the others opened for the same sessions on
     * this computer -- whether or not the Session Viewer that opened them is still there. Each
     * says it is here when it loads and gone when it unloads, and the others close at once (they
     * waited four seconds for a refresh, and closing felt broken -- walkthrough, 2026-12-30). A
     * refresh is told apart by its key: F5 or Ctrl+R says `reloading` first, and the others wait
     * for it to come back. These windows are pop-ups, with no reload button to miss.
     */
    const AWAIT_RETURN_MS = 8000;
    const CLOSE_AFTER_MS = 100;
    let reloading = false;
    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('keydown', (e) => {
            const k = String(e.key || '').toLowerCase();
            // Forgotten again if the page is still here: a refresh that did not happen is not one.
            if (k === 'f5' || ((e.ctrlKey || e.metaKey) && k === 'r')) { reloading = true; setTimeout(() => { reloading = false; }, 2000); }
        }, true);
    }
    let together = null;
    function closeTogether(sessionIds, who) {
        if (typeof BroadcastChannel === 'undefined' || !Array.isArray(sessionIds) || !sessionIds.length) return;
        const key = sessionIds.map(Number).filter(Number.isInteger).sort((a, b) => a - b).join(',');
        if (!key) return;
        if (!together) {
            together = { key, who, id: Math.random().toString(36).slice(2), channel: new BroadcastChannel('marp-work-windows'), waiting: new Map() };
            together.channel.onmessage = (e) => {
                const m = e.data;
                if (!m || m.key !== together.key || m.id === together.id) return;
                if (m.type === 'gone' && !together.waiting.has(m.who)) together.waiting.set(m.who, setTimeout(() => window.close(), m.reloading ? AWAIT_RETURN_MS : CLOSE_AFTER_MS));
                if (m.type === 'here') { clearTimeout(together.waiting.get(m.who)); together.waiting.delete(m.who); }
            };
            window.addEventListener('pagehide', () => together.channel.postMessage({ type: 'gone', key: together.key, who: together.who, id: together.id, reloading }));
        } else if (together.key === key) return;
        together.key = key;
        together.channel.postMessage({ type: 'here', key, who, id: together.id });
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
    // M is the record's sex now (walkthrough, 2026-12-30); Down still plays at 1x, as M did.
    const VIDEO_KEYS = new Set(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']', '\\', 'j', 'k', 'l', 'a', 's', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowDown']);
    function isVideoKey(event) {
        if (!event || event.ctrlKey || event.metaKey || event.altKey) return false;
        const k = event.key && event.key.length === 1 ? event.key.toLowerCase() : event.key;
        return VIDEO_KEYS.has(k);
    }
    /*
     * The record keys (biologists' walkthrough, 2026-12-30): pressed in any of a session's windows,
     * they go to the species picker, which applies them to the last record made, however far the
     * video has moved on since. Digits gather a number first, as on the old on-screen keyboard;
     * Enter, C, Backspace and Esc are the picker's only while a number is being typed.
     */
    const RECORD_KEYS = Object.freeze([
        ['0–9, then Enter', 'Size (fish), cover category 1–4 (patch), otherwise the count'],
        ['0–9, then C', 'Count'],
        ['M', 'Sex: male (again to clear)'],
        ['F', 'Sex: female (again to clear)'],
        ['X', 'Ending time code (ETC) where the video is now'],
        ['Backspace', 'Take back the last digit typed'],
        ['Esc', 'Forget the number typed'],
        ['?', 'Show this list'],
    ]);
    const VIDEO_KEY_LIST = Object.freeze([
        ['Space', 'Play or pause'],
        ['K', 'Pause'],
        ['L', 'Play at the speed set'],
        ['Down', 'Play forwards at 1x'],
        ['J', 'Play backwards at 1x'],
        ['Q W E R T Y', 'Backwards at 8x, 3x, 1x, 0.5x, 0.2x, 0.08x'],
        ['U I O P [ ] \\', 'Forwards at 0.08x, 0.2x, 0.5x, 1x, 2.5x, 6x, 16x'],
        ['Left / Right', 'Slower / faster'],
        ['A / S', 'One frame back / forward'],
    ]);
    /* The record key an event is, as the picker reads it, or null. `typed`: a number is being typed. */
    function recordKey(event, typed) {
        if (!event || event.ctrlKey || event.metaKey || event.altKey || typeof event.key !== 'string') return null;
        const k = event.key;
        if (/^[0-9]$/.test(k)) return k;
        const l = k.length === 1 ? k.toLowerCase() : k;
        if (l === 'm' || l === 'f' || l === 'x' || l === '?') return l;
        if (typed && (k === 'Enter' || k === 'Backspace' || k === 'Escape' || l === 'c')) return l;
        return null;
    }
    /* Every key, in a window of its own over the page: the record keys, then the video's. */
    function showKeys() {
        if (typeof document === 'undefined') return;
        let dlg = document.getElementById('marpKeys');
        if (!dlg) {
            dlg = document.createElement('dialog');
            dlg.id = 'marpKeys';
            dlg.style.cssText = 'max-width:640px;width:92vw;border:1px solid #3a4658;border-radius:10px;background:#141b26;color:#e6edf6;padding:16px 18px;font:13px/1.45 system-ui,sans-serif';
            const table = (title, rows) => `<h3 style="margin:10px 0 6px;font-size:14px">${title}</h3><table style="width:100%;border-collapse:collapse">${rows.map(([k, d]) => `<tr><td style="padding:3px 10px 3px 0;white-space:nowrap"><kbd style="background:#243044;border:1px solid #3a4658;border-radius:4px;padding:1px 6px">${k}</kbd></td><td style="padding:3px 0;color:#b8c4d4">${d}</td></tr>`).join('')}</table>`;
            dlg.innerHTML = `<div style="display:flex;align-items:center"><b style="font-size:15px">Keyboard shortcuts</b><span style="flex:1"></span><button type="button" title="Close (Esc)" style="background:none;border:0;color:#e6edf6;font-size:20px;cursor:pointer">×</button></div>`
                + `<p style="margin:6px 0 0;color:#8fa0b6">They work in the video, the species picker and the data screen, whichever has the focus. The record keys change the last record made.</p>`
                + table('The last record', RECORD_KEYS) + table('The video', VIDEO_KEY_LIST);
            dlg.querySelector('button').addEventListener('click', () => dlg.close());
            dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
            document.body.append(dlg);
        }
        if (!dlg.open) dlg.showModal();
    }

    /*
     * The ShuttleXpress from whichever window has the focus (biologists' walkthrough, 2026-12-30:
     * it zoomed and jumped about until the video was clicked again). The video window reads the
     * device itself; the picker, the data screen and the map open it too, and while one of them
     * has the focus it passes each report to the video window and says so, so the video acts on
     * it once. Contour's own driver turns the device into keystrokes and scrolls as well, which
     * zoomed the map: those arriving just after a report are dropped here, as the video drops them.
     */
    const CONTOUR_VENDOR = 0x0b33;
    const ECHO_MS = 150;
    function relayShuttle(who) {
        const hid = typeof navigator !== 'undefined' ? navigator.hid : null;
        if (!hid || typeof BroadcastChannel === 'undefined') return;
        const channel = new BroadcastChannel('marp-work');
        let lastReportAt = -Infinity;
        const sayFocus = () => channel.postMessage({ type: 'workFocus', who, focused: document.hasFocus() });
        window.addEventListener('focus', sayFocus);
        window.addEventListener('blur', sayFocus);
        const attach = (device) => {
            if (!device || device.vendorId !== CONTOUR_VENDOR || device.marpRelay) return;
            device.marpRelay = true;
            (device.opened ? Promise.resolve() : device.open()).then(() => {
                device.addEventListener('inputreport', (e) => {
                    lastReportAt = performance.now();
                    if (!document.hasFocus()) return;
                    channel.postMessage({ type: 'shuttleReport', who, bytes: Array.from(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)) });
                });
            }).catch(() => { device.marpRelay = false; });
        };
        hid.getDevices().then((devices) => devices.forEach(attach)).catch(() => {});
        hid.addEventListener('connect', (e) => attach(e.device));
        const echo = (e) => {
            if (performance.now() - lastReportAt > ECHO_MS || (e.type === 'keydown' && typing(e.target))) return;
            e.stopImmediatePropagation();
            e.preventDefault();
        };
        window.addEventListener('keydown', echo, true);
        window.addEventListener('wheel', echo, { capture: true, passive: false });
    }

    const typing = (target) => Boolean(target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]'));

    const api = { WINDOWS, placeOf, placeNow, putAt, features, defaultPlace, fits, placeFor, closeTogether, remember, tellPlace, askToPlace, savePreference, isVideoKey, typing, RECORD_KEYS, VIDEO_KEY_LIST, recordKey, showKeys, relayShuttle };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateWindows = api;
}(typeof self !== 'undefined' ? self : this));
