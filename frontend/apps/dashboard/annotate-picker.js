/**
 * The species picker (#418): the old program's touch-screen chooser, beside the video.
 *
 * A tap asks the video window -- the one that knows the moment -- to record that species in the
 * session it belongs to. The record then sits in Last recorded with buttons for what the old
 * on-screen keyboard did: count, size, sex, its end, the two canned notes and the reviews.
 */
(function () {
    'use strict';
    const A = window.AnnotateStart;
    const P = window.AnnotatePicker;
    const Q = window.AnnotateChecks;
    const $ = (id) => document.getElementById(id);
    const CHANNEL = 'marp-work';
    const OPENED = 'marp.annotate.opened';
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : null;

    const state = {
        sessions: [],          // { session, list entries, tabs }
        at: 0,                 // the session tab showing
        tab: 0, sub: 0,        // the main tab and sub-tab showing
        find: '',
        link: null, heardAt: 0,
        recent: [], current: null,
        waiting: new Map(),    // request id -> { resolve, reject, timer }
    };

    async function api(path, { method = 'GET', body } = {}) {
        const init = { method, credentials: 'same-origin' };
        if (body !== undefined) Object.assign(init, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const r = await fetch(`/api/v2${path}`, init);
        const json = await r.json().catch(() => null);
        if (!r.ok) throw new Error((json && json.error && json.error.message) || `the server answered ${r.status}`);
        return json;
    }

    function el(tag, cls, content) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (Array.isArray(content)) node.append(...content.filter(Boolean));
        else if (content != null) node.textContent = content;
        return node;
    }
    const icon = (name) => el('i', `bi bi-${name}`);
    const button = (cls, content, onClick, title) => { const b = el('button', cls, content); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', onClick); return b; };
    const warn = (text) => { $('pageError').hidden = !text; $('pageError').querySelector('span').textContent = text || ''; };

    /* What the record's buttons offer, by the kind of session (the old data screen's columns). */
    function kindOf(type) {
        const t = String(type || '');
        if (/patch/i.test(t)) return 'patch';
        if (/habitat|videoquality/i.test(t)) return 'habitat';
        if (/fish/i.test(t)) return 'fish';
        if (/invert/i.test(t)) return 'invert';
        return 'other';
    }

    const showing = () => state.sessions[state.at] || null;

    /* ---------------------------------------------------------------- the video window */

    function linked() { return state.link && Date.now() - state.heardAt < 2500; }

    function drawLink() {
        const box = $('link');
        if (linked()) {
            const clock = P.clockOf(state.link.clock) || A.lengthOf(state.link.t * 1e7);
            const p = el('span', 'pill', [el('i', 'dot'), ` Video ${state.link.paused ? 'paused' : 'playing'}`]);
            p.dataset.state = state.link.paused ? 'paused' : 'running';
            box.replaceChildren(p, el('span', 'clock', clock));
            box.title = 'A tap records at this moment';
            return;
        }
        const p = el('span', 'pill', [el('i', 'dot'), ' No video']);
        p.dataset.state = 'offline';
        box.replaceChildren(p, button('btn sm', [icon('box-arrow-up-right'), ' Open the video'], openVideo));
        box.title = 'Open the video window to record';
    }

    function openVideo() {
        try {
            const opened = JSON.parse(localStorage.getItem(OPENED) || 'null');
            if (opened && opened.videoSource) { window.open(A.videoAddress(opened), 'marp-work-video'); return; }
        } catch { /* Nothing remembered. */ }
        window.open('/apps/dashboard/annotate.html', '_blank');
    }

    channel?.addEventListener('message', (event) => {
        const m = event.data;
        if (!m) return;
        if (m.type === 'time') {
            const mine = state.sessions.some((x) => (m.sessions || []).includes(x.session.session_id));
            if (mine) { state.link = m; state.heardAt = Date.now(); drawLink(); }
            return;
        }
        const waiting = m.id && state.waiting.get(m.id);
        if (!waiting) return;
        clearTimeout(waiting.timer);
        state.waiting.delete(m.id);
        if (m.type === 'failed') waiting.reject(new Error(m.message || 'The video window could not record it.'));
        else waiting.resolve(m);
    });
    setInterval(drawLink, 1000);

    /* Ask the video window, and wait for its answer. */
    function ask(message) {
        if (!channel) return Promise.reject(new Error('This browser cannot talk to the video window.'));
        const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { state.waiting.delete(id); reject(new Error('No video window answered. Open the video first.')); }, 6000);
            state.waiting.set(id, { resolve, reject, timer });
            channel.postMessage({ ...message, id });
        });
    }

    /* ---------------------------------------------------------------- tabs and tiles */

    function drawSessions() {
        $('sessionTabs').replaceChildren(...state.sessions.map((x, i) => {
            const b = button(i === state.at ? 'on' : '', [A.typeName(x.session.type), el('small', null, String(x.session.session_id))], () => { state.at = i; state.tab = 0; state.sub = 0; draw(); });
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', String(i === state.at));
            return b;
        }));
        $('sessionTabs').hidden = state.sessions.length < 2;
        const s = showing();
        $('lineSub').textContent = s ? [s.projectName, `Dive ${s.session.dive}`, `Line ${s.session.line}`].filter(Boolean).join(' · ') : '';
    }

    function drawTabs() {
        const s = showing();
        const tabs = (s && s.tabs) || [];
        const count = (tab) => tab.subs.reduce((n, sub) => n + sub.items.length, 0);
        const make = (tab, i, cls) => {
            const a = el(cls === 'rail' ? 'a' : 'button', i === state.tab && !state.find ? 'on' : '', cls === 'rail'
                ? [icon(i === 0 && tab.name === 'Home' ? 'house' : 'grid-3x3-gap'), el('span', null, tab.name), el('span', 'n', String(count(tab)))]
                : tab.name);
            if (cls === 'rail') { a.tabIndex = 0; if (i === state.tab && !state.find) a.setAttribute('aria-current', 'page'); }
            else a.type = 'button';
            a.addEventListener('click', () => { state.tab = i; state.sub = 0; state.find = ''; $('find').value = ''; rail(false); draw(); });
            return a;
        };
        $('mainTabs').replaceChildren(...tabs.map((t, i) => make(t, i, 'rail')));
        $('phoneTabs').replaceChildren(...tabs.map((t, i) => make(t, i, 'phone')));
        $('tabsTitle').textContent = s ? A.typeName(s.session.type) : 'Species';
        const tab = tabs[state.tab];
        const subs = tab ? tab.subs : [];
        $('subTabs').hidden = subs.length < 2 || Boolean(state.find);
        $('subTabs').replaceChildren(...subs.map((sub, i) => {
            const b = button(i === state.sub ? 'on' : '', `${sub.name}`, () => { state.sub = i; draw(); });
            b.setAttribute('role', 'tab');
            return b;
        }));
    }

    function drawTiles() {
        const s = showing();
        if (!s) { $('tiles').replaceChildren(); return; }
        if (!s.list) { $('tiles').replaceChildren(el('p', 'empty-list', `${A.typeName(s.session.type)} has no species list yet.`)); return; }
        const items = state.find ? P.search(s.entries, state.find)
            : ((s.tabs[state.tab] && s.tabs[state.tab].subs[state.sub]) || { items: [] }).items;
        $('tiles').replaceChildren(...(items.length ? items.map((item) => {
            const url = P.pictureOf(item.entry);
            const pic = el('div', 'pic');
            if (url) { const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = url; pic.append(img); } else pic.append(icon('image'));
            const tile = button('sp-tile', [pic, el('div', 'sp-name', item.name)], () => record(tile, item.entry), item.entry.comname);
            return tile;
        }) : [el('p', 'empty-list', state.find ? 'No species matches' : 'Nothing on this tab')]));
    }

    function draw() {
        drawSessions();
        drawTabs();
        drawTiles();
        drawRecord();
        drawLink();
    }

    /* ---------------------------------------------------------------- recording */

    async function record(tile, entry) {
        const s = showing();
        tile.classList.remove('hit', 'miss');
        tile.classList.add('sp-busy');
        try {
            const answer = await ask({ type: 'record', sessionId: s.session.session_id, speciesId: entry.id });
            const o = answer.observation;
            const row = {
                ...o, session: s.session, clock: P.clockOf(answer.clock) || A.lengthOf(answer.t * 1e7), sex: null, coarsesize: null, note: null, taxReview: '0', sizereview: 0, etc: null,
                // For the checks: the species' tax serial and its record size.
                taxserial: entry.taxserial, recordMax: Number(entry.record_max) || null,
            };
            state.recent.unshift(row);
            state.recent = state.recent.slice(0, 12);
            state.current = row;
            tile.classList.add('hit');
            warn('');
        } catch (error) {
            tile.classList.add('miss');
            warn(error.message);
        } finally {
            tile.classList.remove('sp-busy');
            setTimeout(() => tile.classList.remove('hit', 'miss'), 900);
            drawRecord();
        }
    }

    /* Save fields of the current record, then tell the video window to read again. */
    async function save(fields, said) {
        const row = state.current;
        if (!row) return;
        const note = $('recordBody').querySelector('.saved');
        try {
            await api('/observation', { method: 'PUT', body: { observation: { observation_id: row.observation_id, ...fields } } });
            Object.assign(row, fields);
            channel?.postMessage({ type: 'changed' });
            drawRecord();
            const n = $('recordBody').querySelector('.saved');
            if (n) { n.classList.remove('bad'); n.textContent = said || 'Saved'; }
        } catch (error) {
            if (note) { note.classList.add('bad'); note.textContent = `Not saved: ${error.message}`; }
        }
    }

    async function setEnd() {
        const row = state.current;
        try {
            const answer = await ask({ type: 'end', observationId: row.observation_id });
            row.etc = answer.etc;
            drawRecord();
            $('recordBody').querySelector('.saved').textContent = `Ends ${answer.etc}`;
        } catch (error) {
            const n = $('recordBody').querySelector('.saved');
            n.classList.add('bad');
            n.textContent = error.message;
        }
    }

    let confirmDelete = false;
    async function remove() {
        const row = state.current;
        if (!confirmDelete) { confirmDelete = true; drawRecord(); return; }
        confirmDelete = false;
        try {
            await api(`/observation/${row.observation_id}`, { method: 'DELETE' });
            state.recent = state.recent.filter((r) => r !== row);
            state.current = state.recent[0] || null;
            channel?.postMessage({ type: 'changed' });
            drawRecord();
        } catch (error) {
            warn(`It was not deleted: ${error.message}`);
        }
    }

    function drawRecord() {
        const row = state.current;
        const body = $('recordBody');
        $('recentPanel').hidden = state.recent.length < 2;
        $('recentCount').textContent = state.recent.length ? `(${state.recent.length})` : '';
        $('recent').replaceChildren(...state.recent.map((r) => {
            const b = button('', [el('b', null, `${r.comname} · ${r.count}`), el('span', null, `${r.obs_id} · ${r.clock}`)], () => { state.current = r; confirmDelete = false; drawRecord(); });
            b.setAttribute('aria-current', String(r === row));
            return b;
        }));
        $('record').classList.toggle('rec-idle', !row);
        if (!row) {
            $('recordCount').textContent = '';
            body.replaceChildren(el('p', 'empty-list', 'Tap a species to record it at the moment on screen'));
            return;
        }
        const kind = kindOf(row.session.type);
        $('recordCount').textContent = `obs ${row.obs_id}`;
        const parts = [el('div', 'who', [el('b', null, row.comname), el('span', null, `${A.typeName(row.session.type)} · ${row.clock}${row.etc ? ` to ${row.etc}` : ''}`)])];
        // The old program's checks on this record, as the data screen shows them: warnings, never a block.
        const found = Q.problems(row, row.session.type, { recordMax: row.recordMax });
        if (Q.shortCount(row, row.session.type)) found.push('The count is less than the seconds it spans');
        if (found.length) parts.push(el('div', 'rec-checks', found.map((w) => el('div', 'warn', [icon('exclamation-triangle'), ` ${w}`]))));
        if (kind !== 'habitat' && kind !== 'patch') {
            const n = el('input', 'inp');
            n.type = 'number'; n.min = '1'; n.inputMode = 'numeric'; n.value = String(row.count || 1);
            n.addEventListener('change', () => { const v = Math.max(1, Math.round(Number(n.value) || 1)); save({ count: v }, `Count ${v}`); });
            parts.push(el('div', 'rec-row', [el('span', null, 'Count'), el('div', 'stepper', [
                button('btn', [icon('dash-lg')], () => save({ count: Math.max(1, (row.count || 1) - 1) }), 'One fewer'),
                n,
                button('btn', [icon('plus-lg')], () => save({ count: (row.count || 1) + 1 }), 'One more'),
            ])]));
        }
        if (kind === 'fish' || kind === 'patch') {
            const s = el('input', 'inp');
            s.type = 'number'; s.min = '0'; s.inputMode = 'numeric'; s.value = row.coarsesize == null ? '' : String(row.coarsesize);
            s.placeholder = kind === 'patch' ? '%' : 'cm';
            const go = () => { const v = s.value === '' ? null : Math.round(Number(s.value)); save({ coarsesize: v }, v == null ? 'Size cleared' : `${kind === 'patch' ? 'Cover' : 'Size'} ${v}${kind === 'patch' ? '%' : ' cm'}`); };
            s.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
            parts.push(el('div', 'rec-row', [el('span', null, kind === 'patch' ? '% Cover' : 'Size'), el('div', 'size', [s, button('btn', 'Set', go)])]));
            // The old program warned at 80 cm and saved anyway; this says so and saves too.
            if (kind === 'fish' && Number(row.coarsesize) >= 80) parts.push(el('div', 'warn', [icon('exclamation-triangle'), ' A really big fish: check the size']));
        }
        if (kind === 'fish') {
            const seg = el('div', 'seg', ['M', 'F', 'U'].map((v) => button(row.sex === v || (v === 'U' && !row.sex) ? 'on' : '', v === 'U' ? 'Unknown' : v === 'M' ? 'Male' : 'Female', () => save({ sex: v === 'U' ? null : v }, v === 'U' ? 'Sex cleared' : `Sex ${v}`))));
            parts.push(el('div', 'rec-row', [el('span', null, 'Sex'), seg]));
        }
        parts.push(button('btn end', [icon('stopwatch'), row.etc ? ` End: ${row.etc} · set again here` : ' Set the end here'], setEnd, 'When it leaves the picture: the moment the video is showing'));
        const toggles = [];
        const noteOn = (text) => String(row.note || '').toLowerCase() === text.toLowerCase();
        const noteToggle = (text) => { const b = button('btn', text, () => save({ note: noteOn(text) ? null : text }, noteOn(text) ? 'Note cleared' : text)); b.setAttribute('aria-pressed', String(noteOn(text))); return b; };
        if (kind === 'fish') toggles.push(noteToggle('Not Sizeable'));
        if (kind !== 'habitat' && kind !== 'patch') toggles.push(noteToggle('No ETC Needed'));
        if (kind !== 'habitat' && kind !== 'patch') {
            const tax = button('btn', 'Tax review', () => save({ taxReview: String(row.taxReview) === '1' ? '0' : '1' }));
            tax.setAttribute('aria-pressed', String(String(row.taxReview) === '1'));
            toggles.push(tax);
        }
        if (kind === 'fish') {
            const size = button('btn', 'Size review', () => save({ sizereview: Number(row.sizereview) === 1 ? 0 : 1 }));
            size.setAttribute('aria-pressed', String(Number(row.sizereview) === 1));
            toggles.push(size);
        }
        if (toggles.length) parts.push(el('div', 'toggles', toggles));
        parts.push(el('div', 'actions', [
            el('span', 'saved', ''),
            button(`btn sm${confirmDelete ? ' danger' : ''}`, [icon('trash'), confirmDelete ? ' Delete it' : ' Delete'], remove, 'Delete this record'),
        ]));
        body.replaceChildren(...parts);
    }

    /* ---------------------------------------------------------------- loading */

    function rail(open) { document.body.dataset.rail = open ? 'open' : 'closed'; $('scrim').hidden = !open; }
    $('railBtn').addEventListener('click', () => rail(document.body.dataset.rail !== 'open'));
    $('scrim').addEventListener('click', () => rail(false));
    $('find').addEventListener('input', () => { state.find = $('find').value.trim(); drawTabs(); drawTiles(); });

    function sessionIds() {
        try {
            const fromHash = JSON.parse(decodeURIComponent(window.location.hash.slice(1)) || 'null');
            if (fromHash && Array.isArray(fromHash.sessionIds)) return fromHash.sessionIds;
        } catch { /* Not in the address. */ }
        try { return (JSON.parse(localStorage.getItem(OPENED) || 'null') || {}).sessionIds || []; } catch { return []; }
    }

    async function load() {
        const ids = sessionIds().filter(Number.isInteger);
        if (!ids.length) { warn('No sessions: open the species picker from Start work.'); drawLink(); return; }
        try {
            const [projects, ...sessions] = await Promise.all([api('/projects').catch(() => []), ...ids.map((id) => api(`/session/${id}`))]);
            const lists = new Map();
            state.sessions = await Promise.all(sessions.filter(Boolean).map(async (session) => {
                const meta = A.SESSION_TYPES.find((t) => t.type === session.type);
                const list = meta ? meta.list : null;
                if (list && !lists.has(list)) lists.set(list, api(`/species/list/${encodeURIComponent(list)}`).catch(() => []));
                const all = list ? await lists.get(list) : [];
                const entries = P.forSessionType(session.type, Array.isArray(all) ? all : []);
                const project = (projects || []).find((p) => p.project_id === session.project_id);
                return { session, list, entries, tabs: P.buildTabs(entries), projectName: project ? String(project.name).trim() : '' };
            }));
        } catch (error) {
            warn(`The sessions could not be read: ${error.message}`);
        }
        draw();
        channel?.postMessage({ type: 'hello' });
    }
    window.addEventListener('hashchange', () => { state.at = 0; state.tab = 0; state.sub = 0; load(); });
    // Where this window is, kept on the person's account for the next start (#418).
    window.AnnotateWindows.remember('picker', window.AnnotateWindows.savePreference);
    load();
}());
