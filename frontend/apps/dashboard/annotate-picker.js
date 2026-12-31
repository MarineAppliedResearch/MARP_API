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
        typed: '',             // digits typed after a tap, for its count or size
        editing: false,        // Edit layout is on
        chosen: null,          // the species id picked to edit
        layouts: new Map(),    // list -> { mine: {version, tiles}|null, def: {version, updated_at, updated_by} }
        canPromote: false,     // species:write, the head biologist's or an administrator's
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
        if (t === 'Substrate60Second') return 'substrate';
        if (/patch/i.test(t)) return 'patch';
        // Rugosity is recorded as habitat is, a range from TC to ETC (every one of its rows has an ETC).
        if (/habitat|videoquality|rugosity/i.test(t)) return 'habitat';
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
        window.open('/apps/dashboard/session_viewer.html', '_blank');
    }

    channel?.addEventListener('message', (event) => {
        const m = event.data;
        if (!m) return;
        // A record key pressed in the video, the data screen or the map (walkthrough, 2026-12-30).
        if (m.type === 'recordKey') { runRecordKey(m.key); return; }
        if (m.type === 'time') {
            const mine = state.sessions.some((x) => (m.sessions || []).includes(x.session.session_id));
            if (mine) { state.link = m; state.heardAt = Date.now(); drawLink(); }
            return;
        }
        // The video's early word of a tap (for the data screen and the map) is not its answer.
        if (m.type === 'recording' || m.type === 'screenshot') return;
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
            const b = button(i === state.at ? 'on' : '', [A.typeName(x.session.type), el('small', null, String(x.session.session_id))], () => {
                state.at = i; state.tab = 0; state.sub = 0;
                // The bar below shows this session's last record, not the other tab's (#418): a
                // size typed now must not land on a record in another session.
                state.current = state.recent.find((r) => r.session.session_id === x.session.session_id) || null;
                state.typed = '';
                draw();
            });
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', String(i === state.at));
            return b;
        }));
        $('sessionTabs').hidden = state.sessions.length < 2;
        const s = showing();
        // A 60 second session keeps a screenshot with each record (walkthrough, 2026-12-30).
        $('shotsButton').hidden = !(s && kindOf(s.session.type) === 'substrate');
        $('shotsButton').onclick = () => window.open(`/apps/dashboard/screenshots.html?session=${s.session.session_id}`, 'marp-screenshots');
        $('lineSub').textContent = s ? [s.projectName, `Dive ${s.session.dive}`, `Line ${s.session.line}`].filter(Boolean).join(' · ') : '';
    }

    /* One slim row of tabs across the top: the main tabs, then the open one's sub-tabs. The
       species take the rest of the window, as they did in the old chooser. */
    function drawTabs() {
        const s = showing();
        const tabs = s ? tabsOf(s) : [];
        const count = (tab) => tab.subs.reduce((n, sub) => n + sub.items.length, 0);
        $('mainTabs').replaceChildren(...tabs.map((tab, i) => {
            const b = button(i === state.tab && !state.find ? 'on' : '', [tab.name, el('span', 'n', String(count(tab)))],
                () => { state.tab = i; state.sub = 0; state.find = ''; $('find').value = ''; draw(); });
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', String(i === state.tab && !state.find));
            return b;
        }));
        $('mainTabs').hidden = tabs.length < 2;
        $('title').textContent = s ? A.typeName(s.session.type) : 'Species';
        const tab = tabs[state.tab];
        const subs = tab ? tab.subs : [];
        $('subTabs').hidden = subs.length < 2 || Boolean(state.find);
        $('tabsDivider').hidden = $('subTabs').hidden || $('mainTabs').hidden;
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
            : ((tabsOf(s)[state.tab] && tabsOf(s)[state.tab].subs[state.sub]) || { items: [] }).items;
        $('tiles').replaceChildren(...(items.length ? items.map((item) => {
            const url = P.pictureOf(item.entry);
            const pic = el('div', 'pic');
            if (url) { const img = document.createElement('img'); img.decoding = 'async'; img.alt = ''; img.src = url; pic.append(img); } else pic.append(icon('image'));
            // Video quality's types say what they mean (walkthrough, 2026-12-30).
            const meaning = /videoquality/i.test(s.session.type) ? window.AnnotateData.qualityOf(item.entry.comname) : null;
            const tile = button('sp-tile', [pic, el('div', 'sp-name', meaning ? [document.createTextNode(item.name), el('small', 'sp-meaning', meaning)] : item.name)], () => (state.editing ? choose(item.entry.id) : record(tile, item.entry)), meaning ? `${item.entry.comname}: ${meaning}` : item.entry.comname);
            if (state.editing) editableTile(tile, item);
            return tile;
        }) : [el('p', 'empty-list', state.find ? 'No species matches' : 'Nothing on this tab')]));
    }

    function draw() {
        drawSessions();
        drawTabs();
        drawTiles();
        drawRecord();
        drawLink();
        importShown();
        drawHighlights();
        drawEdit();
        drawNotice();
    }

    /* ---------------------------------------------------------------- recording */

    /*
     * A tap: the record bar shows it at once, at the time the video last said (walkthrough,
     * 2026-12-30: taps showed late), and fills in its obs ID and exact time when the video window
     * has had MARP make it. Anything typed meanwhile waits for that (`row.made`).
     */
    async function record(tile, entry) {
        const s = showing();
        tile.classList.remove('hit', 'miss');
        const row = {
            observation_id: null, obs_id: '…', comname: entry.comname, count: 1, session_id: s.session.session_id,
            session: s.session, clock: (linked() && (P.clockOf(state.link.clock) || A.lengthOf(state.link.t * 1e7))) || '…',
            sex: null, coarsesize: null, note: null, taxReview: '0', sizereview: 0, etc: null,
            // For the checks: the species' tax serial and its record size.
            taxserial: entry.taxserial, recordMax: Number(entry.record_max) || null,
        };
        state.recent.unshift(row);
        state.recent = state.recent.slice(0, 12);
        state.current = row;
        state.typed = '';
        tile.classList.add('hit');
        setTimeout(() => tile.classList.remove('hit', 'miss'), 900);
        drawRecord();
        row.made = ask({ type: 'record', sessionId: s.session.session_id, speciesId: entry.id, comname: entry.comname });
        // A 60 second record: its window opens at once, for the secondary substrates.
        if (kindOf(s.session.type) === 'substrate') openSubstrates(row);
        try {
            const answer = await row.made;
            Object.assign(row, answer.observation, { clock: P.clockOf(answer.clock) || A.lengthOf(answer.t * 1e7) });
            warn('');
        } catch (error) {
            state.recent = state.recent.filter((r) => r !== row);
            if (state.current === row) state.current = state.recent.find((r) => r.session.session_id === s.session.session_id) || null;
            tile.classList.remove('hit');
            tile.classList.add('miss');
            warn(error.message);
        } finally {
            row.made = null;
            drawRecord();
        }
    }
    /* The record, once MARP has made it: null when it was not made. */
    async function madeRow(row) {
        if (row && row.made) await row.made.catch(() => {});
        return row && row.observation_id ? row : null;
    }

    /* Save fields of the current record, then tell the video window to read again. */
    async function save(fields, said) {
        const row = await madeRow(state.current);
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
        const row = await madeRow(state.current);
        if (!row) return;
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

    /* The video a minute on, paused there, as the old Next Minute button did (exactly 60 seconds). */
    function jumpAMinute() { channel?.postMessage({ type: 'jump', by: 60 }); }

    /*
     * The 60 second substrate window (biologists' walkthrough, 2026-12-30), as the old program's
     * "Select One Or More and Press Update": it opens on the tap, the secondary substrates are
     * ticked, and Update saves them and moves the video a minute on, ready for the next tap.
     * Cancel clears the boxes and saves nothing (Substrate60SecondCheckbox.xaml.cs).
     */
    function openSubstrates(row) {
        const dlg = $('substrateDlg');
        const boxes = window.AnnotateData.SUBSTRATES.map(([key, label]) => {
            const l = el('label', 'check');
            const b = document.createElement('input');
            b.type = 'checkbox'; b.dataset.key = key; b.checked = Boolean(row[key]);
            l.append(b, el('span', null, label));
            return l;
        });
        $('substrateWhat').textContent = `${row.comname} · ${row.clock}`;
        $('substrateBoxes').replaceChildren(...boxes);
        $('substrateUpdate').onclick = async () => {
            const fields = {};
            for (const l of boxes) { const b = l.querySelector('input'); fields[b.dataset.key] = b.checked; }
            dlg.close();
            await save(fields, 'Substrates saved');
            jumpAMinute();
        };
        $('substrateNext').onclick = () => { dlg.close(); jumpAMinute(); };
        $('substrateCancel').onclick = () => { boxes.forEach((l) => { l.querySelector('input').checked = false; }); dlg.close(); };
        if (!dlg.open) dlg.showModal();
        $('substrateUpdate').focus();
    }

    /* ---------------------------------------------------------------- highlights (#418) */

    /* A highlight is an ordinary record of the list's "Highlight" item, from its TC to its ETC,
       as in the old program (Highlights.cs); Export joins them into one video (#396). */
    async function sessionRows() {
        const s = showing();
        const rows = await api(`/observations/bySessionID/${s.session.session_id}`);
        return Array.isArray(rows) ? rows : [];
    }
    const isHighlight = (row) => String(row.comname || '').trim().toLowerCase() === 'highlight';
    const openHighlight = (rows) => rows.filter((r) => isHighlight(r) && !String(r.etc || '').trim()).sort((a, b) => (b.obsID || 0) - (a.obsID || 0))[0] || null;

    async function startHighlight() {
        const s = showing();
        const entry = s && s.entries.find(isHighlight);
        if (!entry) { warn('This list has no Highlight item'); return; }
        if (openHighlight(await sessionRows())) { warn('A highlight is still open: press Stop HL first'); return; }
        const tile = $('hlStart');
        await record(tile, entry);
        drawHighlights();
    }

    async function stopHighlight() {
        const open = openHighlight(await sessionRows());
        if (!open) { warn('No highlight is open: press Start HL first'); return; }
        const now = linked() ? P.clockOf(state.link.clock) : '';
        const secs = (t) => { const m = /(\d+):(\d+):(\d+)/.exec(t || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null; };
        if (now && secs(now) != null && secs(open.tc) != null && secs(now) <= secs(open.tc)) { warn('A highlight must end after it starts: move the video on first'); return; }
        try {
            const answer = await ask({ type: 'end', observationId: open.observation_id });
            const mine = state.recent.find((r) => r.observation_id === open.observation_id);
            if (mine) mine.etc = answer.etc;
            warn('');
            channel?.postMessage({ type: 'changed' });
        } catch (error) { warn(error.message); }
        drawRecord();
        drawHighlights();
    }

    async function exportHighlights() {
        const rows = await sessionRows();
        const highlights = rows.filter(isHighlight);
        if (!highlights.length) { warn('There are no highlights in this session to export'); return; }
        if (openHighlight(rows)) { warn('A highlight is still open: press Stop HL before exporting'); return; }
        warn('');
        // The server cuts and joins the clips; the browser saves the file it sends, named by the server.
        const a = el('a');
        a.href = `/api/v2/sessions/${showing().session.session_id}/highlights/video`;
        a.download = '';
        document.body.append(a); a.click(); a.remove();
        warn(`Saving ${highlights.length} highlight${highlights.length === 1 ? '' : 's'} as one video`);
        setTimeout(() => warn(''), 4000);
    }

    async function drawHighlights() {
        const s = showing();
        if (!s) return;
        try {
            const open = openHighlight(await sessionRows());
            $('hlStart').classList.toggle('open', Boolean(open));
            $('hlStart').title = open ? `A highlight is open since ${open.tc}` : 'Start a highlight at the moment on screen';
        } catch { /* Drawn as before. */ }
    }

    /* ---------------------------------------------------------------- stops and pulls (#418) */

    /* The old Import Stops/Pulls: the Access export's rows for this dive and line, placed on the
       video by their clock times, checked against the Habitat list and what is already recorded,
       shown before anything is written. Rules: annotate-stops-pulls.js, a port of StopPullImport.cs. */
    const SP = () => window.AnnotateStopsPulls;
    let importing = null;
    const secondsOfClock = (t) => { const m = /(\d+):(\d+):(\d+)/.exec(t || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null; };

    function importShown() {
        const s = showing();
        $('importSp').hidden = !(s && kindOf(s.session.type) === 'habitat' && !/rugosity/i.test(s.session.type));
    }

    async function importFile(file) {
        const s = showing();
        const said = $('importSaid');
        said.className = 'imp-said';
        said.textContent = '';
        $('importGo').hidden = true;
        const body = $('importBody');
        try {
            if (kindOf(s.session.type) !== 'habitat') throw new Error(SP().HABITAT_ONLY);
            if (!linked() || state.link.t == null || !P.clockOf(state.link.clock)) throw new Error(SP().NEEDS_SYNC);
            const rows = SP().parse(SP().decode(new Uint8Array(await file.arrayBuffer())));
            let clockStart = secondsOfClock(P.clockOf(state.link.clock)) - state.link.t;
            if (clockStart < 0) clockStart += 86400;
            const habitatNames = {};
            for (const e of s.entries) habitatNames[e.comname] = e.taxserial;
            const planned = SP().plan(rows, {
                habitatNames, existing: await sessionRows(), clockStart, videoLengthS: state.link.length || 0,
                dive: s.session.dive, line: s.session.line,
            });
            const sum = SP().summary(planned);
            importing = { planned, session: s };
            const parts = [el('div', 'stats', [
                stat('To add', String(sum.add)), stat('Already recorded', String(sum.duplicates)),
                stat('Left out', String(sum.skipped)), stat('Other lines', String(sum.otherLines)),
            ])];
            if (sum.byComname.length) {
                parts.push(el('h3', null, 'Will be added'));
                parts.push(el('table', 'tbl', [el('tbody', null, sum.byComname.map((x) => el('tr', null, [el('td', null, x.comname), el('td', 'num', String(x.count))])))]));
            }
            if (sum.problems.length) {
                parts.push(el('h3', null, 'Left out, and why'));
                parts.push(el('table', 'tbl', [el('tbody', null, sum.problems.map((x) => el('tr', null, [el('td', 'num', `line ${x.fileLine}`), el('td', null, x.reason)])))]));
            }
            body.replaceChildren(...parts);
            $('importGo').hidden = sum.add === 0;
            $('importGo').textContent = `Add ${sum.add}`;
        } catch (error) {
            importing = null;
            body.replaceChildren(el('div', 'warn', error.message));
        }
        if (!$('importDlg').open) $('importDlg').showModal();
    }
    const stat = (label, value) => el('div', 'stat', [el('div', 'stat-lab', label), el('div', 'stat-num', value)]);

    async function importGo() {
        if (!importing) return;
        const { planned, session } = importing;
        const go = $('importGo');
        const said = $('importSaid');
        go.disabled = true;
        let done = 0;
        try {
            for (const item of planned.add) {
                const entry = session.entries.find((e) => String(e.comname).toLowerCase() === String(item.comname).toLowerCase());
                if (!entry) throw new Error(`${item.comname} is not on this session's list`);
                const rec = await ask({ type: 'record', sessionId: session.session.session_id, speciesId: entry.id, t: item.startS, quiet: true });
                const id = rec.observation.observation_id;
                if (item.endS > item.startS) await ask({ type: 'end', observationId: id, t: item.endS, quiet: true });
                if (item.note) await api('/observation', { method: 'PUT', body: { observation: { observation_id: id, note: item.note } } });
                done += 1;
                said.textContent = `Added ${done} of ${planned.add.length}`;
            }
            said.textContent = `Added ${done}.`;
            go.hidden = true;
            importing = null;
        } catch (error) {
            said.className = 'imp-said bad';
            said.textContent = `Stopped after ${done}: ${error.message}`;
        }
        go.disabled = false;
        channel?.postMessage({ type: 'changed' });
        drawHighlights();
    }

    /* ---------------------------------------------------------------- the layout (#418) */

    /* Each person may arrange a list their own way -- order, tabs, shown names, pictures -- kept on
       their account; the default is the list's own columns, and the head biologist can promote a
       layout to be everybody's. A default that changes under somebody's own layout is said so. */
    // Preference names are lower case (user-preference.routes.js), and list names are not.
    const prefName = (list) => `annotate.picker.${String(list).toLowerCase()}`;
    const layoutOf = (s) => (s && s.list ? state.layouts.get(s.list) : null);
    const tilesOf = (s) => { const l = layoutOf(s); return (l && l.mine && l.mine.tiles) || {}; };

    // The tiles as this person has them, and in edit mode a last tab of the list's items not shown.
    function rebuild(s) {
        s.entries = P.applyLayout(s.raw, tilesOf(s));
        s.tabs = P.buildTabs(s.entries);
        s.unplaced = s.entries.filter((e) => P.placesOf(e).length === 0).map((entry) => ({ entry, name: P.displayName(entry) }));
    }
    function tabsOf(s) {
        if (!state.editing || !s.unplaced || !s.unplaced.length) return s.tabs;
        return [...s.tabs, { name: 'Not shown', hidden: true, subs: [{ name: 'Not shown', items: s.unplaced }] }];
    }

    async function loadLayouts() {
        const me = await api('/auth/me').catch(() => null);
        state.canPromote = Boolean(me && me.user && (me.user.permissions || []).includes('species:write'));
        const lists = [...new Set(state.sessions.map((x) => x.list).filter(Boolean))];
        await Promise.all(lists.map(async (list) => {
            const [mine, def] = await Promise.all([
                api(`/me/preferences/${encodeURIComponent(prefName(list))}`).then((r) => (r && r.value) || null).catch(() => null),
                api(`/species/list/${encodeURIComponent(list)}/layout`).catch(() => ({ version: 0 })),
            ]);
            state.layouts.set(list, { mine, def });
        }));
        state.sessions.forEach(rebuild);
    }

    async function saveMine(s, tiles) {
        const l = layoutOf(s);
        l.mine = { version: l.mine ? l.mine.version : l.def.version, tiles };
        state.sessions.filter((x) => x.list === s.list).forEach(rebuild);
        draw();
        try { await api(`/me/preferences/${encodeURIComponent(prefName(s.list))}`, { method: 'PUT', body: { value: l.mine } }); editSaid('Saved to your layout'); }
        catch (error) { editSaid(`Not saved: ${error.message}`, true); }
    }

    function editSaid(text, bad) {
        const n = $('editBody').querySelector('.lay-said');
        if (n) { n.textContent = text; n.style.color = bad ? 'var(--red-400)' : ''; }
    }

    // One entry's tile settings, starting from where it is now.
    function tileOf(s, id) {
        const tiles = tilesOf(s);
        const entry = s.entries.find((e) => e.id === id);
        return { places: P.placesOf(entry), ...(tiles[id] || {}) };
    }
    function setTile(s, id, change) {
        saveMine(s, { ...tilesOf(s), [id]: { ...tileOf(s, id), ...change } });
    }

    function choose(id) { state.chosen = state.chosen === id ? null : id; drawTiles(); drawEdit(); }

    let dragged = null;
    function editableTile(tile, item) {
        tile.draggable = true;
        if (item.entry.id === state.chosen) tile.classList.add('chosen');
        tile.addEventListener('dragstart', (e) => { dragged = item.entry.id; tile.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(item.entry.id)); });
        tile.addEventListener('dragend', () => { tile.classList.remove('dragging'); dragged = null; });
        tile.addEventListener('dragover', (e) => { if (dragged != null && dragged !== item.entry.id) { e.preventDefault(); tile.classList.add('drop-here'); } });
        tile.addEventListener('dragleave', () => tile.classList.remove('drop-here'));
        tile.addEventListener('drop', (e) => {
            e.preventDefault();
            tile.classList.remove('drop-here');
            const s = showing();
            const tab = tabsOf(s)[state.tab];
            const sub = tab && tab.subs[state.sub];
            if (dragged == null || !sub || tab.hidden) return;
            moveBefore(s, tab.name, sub.name, dragged, item.entry.id);
        });
    }
    // Put one tile before another on the tab showing; a tile from elsewhere is added to this tab.
    function moveBefore(s, tab, sub, fromId, toId) {
        let tiles = tilesOf(s);
        const here = (p) => p.tab === tab && p.sub === sub;
        if (!tileOf(s, fromId).places.some(here)) {
            tiles = { ...tiles, [fromId]: { ...tileOf(s, fromId), places: [...tileOf(s, fromId).places, { tab, sub, order: 9999 }] } };
        }
        saveMine(s, P.reorder(s.raw, tiles, tab, sub, fromId, toId));
    }

    /*
     * A new picture for a species (Isaac, 2026-12-30): chosen from the computer, cropped to the
     * tiles' shape by dragging it and zooming, and uploaded. MARP resizes it to the width every
     * species picture has. Needs species:write, as making it everybody's default does.
     */
    const TILE_RATIO = 244 / 165;
    function cropPicture(file) {
        return new Promise((resolve) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            const dlg = el('dialog', 'sp-crop');
            const VW = Math.min(640, Math.round(innerWidth * 0.8));
            const VH = Math.round(VW / TILE_RATIO);
            const view = Object.assign(document.createElement('canvas'), { width: VW, height: VH });
            view.title = 'Drag the picture to place it; zoom with the slider or the mouse wheel';
            const zoom = Object.assign(document.createElement('input'), { type: 'range', min: '1', max: '4', step: '0.01', value: '1' });
            zoom.title = 'Zoom in or out';
            const done = (blob) => { URL.revokeObjectURL(url); dlg.close(); dlg.remove(); resolve(blob); };
            const use = button('btn primary', [icon('check2'), ' Upload this']);
            use.title = 'Upload the part inside the frame';
            const cancel = button('btn', 'Cancel', () => done(null), 'Upload nothing');
            dlg.append(el('div', 'crop-head', [el('b', null, 'Crop the picture'), el('span', null, file.name)]), view,
                el('div', 'crop-foot', [icon('zoom-out'), zoom, icon('zoom-in'), el('span', 'grow'), cancel, use]));
            document.body.append(dlg);
            const ctx = view.getContext('2d');
            let cover = 1, scale = 1, x = 0, y = 0;
            const clamp = () => {
                const w = img.width * scale, h = img.height * scale;
                x = Math.min(0, Math.max(VW - w, x));
                y = Math.min(0, Math.max(VH - h, y));
            };
            const paint = () => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, VW, VH); ctx.drawImage(img, x, y, img.width * scale, img.height * scale); };
            const zoomTo = (z, cx = VW / 2, cy = VH / 2) => {
                const next = cover * Math.min(4, Math.max(1, z));
                x = cx - (cx - x) * (next / scale);
                y = cy - (cy - y) * (next / scale);
                scale = next; zoom.value = String(scale / cover); clamp(); paint();
            };
            img.onload = () => {
                cover = Math.max(VW / img.width, VH / img.height);
                scale = cover; x = (VW - img.width * scale) / 2; y = (VH - img.height * scale) / 2;
                clamp(); paint(); dlg.showModal();
            };
            img.onerror = () => { done(null); };
            img.src = url;
            zoom.addEventListener('input', () => zoomTo(Number(zoom.value)));
            view.addEventListener('wheel', (e) => { e.preventDefault(); const r = view.getBoundingClientRect(); zoomTo(scale / cover * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
            view.addEventListener('pointerdown', (e) => {
                view.setPointerCapture(e.pointerId);
                const sx = e.clientX - x, sy = e.clientY - y;
                const move = (m) => { x = m.clientX - sx; y = m.clientY - sy; clamp(); paint(); };
                const up = () => { view.removeEventListener('pointermove', move); view.removeEventListener('pointerup', up); };
                view.addEventListener('pointermove', move); view.addEventListener('pointerup', up);
            });
            dlg.addEventListener('cancel', () => done(null));
            use.addEventListener('click', () => {
                // Four times the tile's size: MARP resizes it down, and a crop this size keeps it sharp.
                const out = Object.assign(document.createElement('canvas'), { width: 976, height: 660 });
                const f = out.width / VW;
                out.getContext('2d').drawImage(img, x * f, y * f, img.width * scale * f, img.height * scale * f);
                out.toBlob((blob) => done(blob), 'image/jpeg', 0.92);
            });
        });
    }

    async function uploadPicture(s, entry) {
        const chooser = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp' });
        chooser.addEventListener('change', async () => {
            const file = chooser.files && chooser.files[0];
            if (!file) return;
            const blob = await cropPicture(file);
            if (!blob) return;
            const form = new FormData();
            form.append('pictures', blob, `${(entry.comname || 'species').replace(/[^\w.-]+/g, '_')}.jpg`);
            editSaid('Uploading…');
            try {
                const r = await fetch(`/api/v2/species/${entry.id}/pictures`, { method: 'POST', credentials: 'same-origin', body: form });
                const json = await r.json().catch(() => null);
                if (!r.ok) throw new Error((json && json.error && json.error.message) || `the server answered ${r.status}`);
                const made = (Array.isArray(json) ? json : (json && json.pictures) || []);
                entry.pictures = [...(entry.pictures || []), ...made];
                draw();
                editSaid('Uploaded. Click it to use it yourself, or make it everybody\'s default.');
            } catch (error) { editSaid(`Not uploaded: ${error.message}`, true); }
        });
        chooser.click();
    }

    /* A picture as every species button shows it unless someone has chosen another for themselves. */
    async function makeDefaultPicture(s, entry, picture) {
        try {
            await api(`/species/pictures/${picture.id}/default`, { method: 'PUT' });
            for (const p of entry.pictures || []) p.is_default = p.id === picture.id;
            draw();
            editSaid(`Everybody's ${entry.comname} picture now`);
        } catch (error) { editSaid(`Not made the default: ${error.message}`, true); }
    }

    /*
     * Add a species to the list being arranged (Isaac, 2026-12-30): search every species MARP has,
     * on any list, and copy one here; or, when it is not there, make a new one. It starts on the
     * tab being looked at. Needs species:write.
     */
    function addSpeciesGroup(s) {
        const here = tabsOf(s)[state.tab];
        const tab = here && !here.hidden ? here.name : (s.tabs[0] && s.tabs[0].name) || 'Home';
        const sub = tab === 'Home' ? ((here && here.subs[state.sub] && here.subs[state.sub].name) || P.HOME_SUBTABS[0]) : tab;
        const where = tab === sub ? tab : `${tab} › ${sub}`;
        const find = el('input', 'inp');
        find.type = 'search';
        find.placeholder = 'Find a species in MARP';
        find.title = 'Type part of a common or scientific name, from any list';
        const results = el('div', 'lay-results');
        const newOne = button('btn sm', [icon('plus-lg'), ' Make a new one'], () => showForm(), `Not in MARP: make a new species on ${s.list.replace(/_/g, ' ')}`);
        const form = el('div', 'lay-new');
        form.hidden = true;

        async function added(created) {
            const all = await api(`/species/list/${encodeURIComponent(s.list)}`);
            for (const x of state.sessions.filter((y) => y.list === s.list)) { x.raw = P.forSessionType(x.session.type, all); rebuild(x); }
            state.chosen = created.id;
            draw();
            editSaid(`${created.comname} added to ${where}`);
        }
        async function add(body) {
            try { await added(await api(`/species/list/${encodeURIComponent(s.list)}/entries`, { method: 'POST', body: { ...body, tab, sub } })); }
            catch (error) { editSaid(`Not added: ${error.message}`, true); }
        }
        let asking = 0;
        find.addEventListener('input', async () => {
            const q = find.value.trim();
            const mine = ++asking;
            if (q.length < 2) { results.replaceChildren(); return; }
            const found = await api(`/species/search?q=${encodeURIComponent(q)}`).catch(() => []);
            if (mine !== asking) return;
            const rows = (Array.isArray(found) ? found : []).slice(0, 12).map((x) => {
                const onThis = x.species_list === s.list;
                const entry = onThis && s.entries.find((e) => e.id === x.id);
                const go = onThis
                    ? button('btn sm', 'Show it', () => { state.chosen = x.id; draw(); }, entry && P.placesOf(entry).length ? 'It is on this list: open it to move or copy it' : 'It is on this list but on no tab: open it to put it on one')
                    : button('btn sm primary', [icon('plus-lg'), ` Add to ${where}`], () => add({ from: x.id }), `Copy it from ${x.species_list.replace(/_/g, ' ')} onto ${s.list.replace(/_/g, ' ')}, with its pictures`);
                return el('div', 'lay-result', [el('b', null, x.comname), el('i', null, x.species || ''), el('small', null, x.species_list.replace(/_/g, ' ')), go]);
            });
            results.replaceChildren(...rows, rows.length ? '' : el('span', 'lay-said', 'Not in MARP. Make a new one.'));
        });
        function showForm() {
            form.hidden = false;
            const com = el('input', 'inp'); com.placeholder = 'Common name'; com.value = find.value.trim(); com.title = 'The name biologists use';
            const sci = el('input', 'inp'); sci.placeholder = 'Scientific name'; sci.title = 'Genus and species, if known';
            const tsn = el('input', 'inp'); tsn.placeholder = 'ITIS number'; tsn.inputMode = 'numeric'; tsn.title = 'Its ITIS serial number, if it has one';
            const make = button('btn sm primary', [icon('check2'), ` Make it on ${where}`], () => {
                if (!com.value.trim()) { editSaid('A new species needs a common name', true); return; }
                add({ comname: com.value.trim(), species: sci.value.trim(), itisTsn: tsn.value.trim() || null });
            }, `Make this species on ${s.list.replace(/_/g, ' ')}, starting on ${where}`);
            form.replaceChildren(com, sci, tsn, make);
            com.focus();
        }
        return el('div', 'lay-group lay-add-species', [el('span', null, `Add a species to ${where}`), el('div', 'lay-add', [find, newOne]), results, form]);
    }

    function drawEdit() {
        const bar = $('editBar');
        document.body.classList.toggle('editing', state.editing);
        $('editLayout').setAttribute('aria-pressed', String(state.editing));
        bar.hidden = !state.editing;
        if (!state.editing) return;
        $('record').hidden = true;
        const s = showing();
        const body = $('editBody');
        if (!s || !s.list) { body.replaceChildren(el('span', 'lay-said', 'This session has no list to arrange.')); return; }
        const parts = [];
        const entry = state.chosen != null ? s.entries.find((e) => e.id === state.chosen) : null;
        if (!entry) {
            parts.push(el('div', 'lay-group', [el('b', null, `Arranging ${s.list.replace(/_/g, ' ')}`),
                el('span', null, 'Drag a tile onto another to put it there. Click a tile to rename it, change its picture or its tabs.')]));
            if (state.canPromote) parts.push(addSpeciesGroup(s));
        } else {
            const t = tileOf(s, entry.id);
            const name = el('input', 'inp');
            name.value = P.displayName(entry);
            name.addEventListener('change', () => setTile(s, entry.id, { name: name.value.trim() }));
            parts.push(el('div', 'lay-group', [el('span', null, `${entry.comname} · shown as`), name]));
            const pics = (entry.pictures || []).map((p) => {
                const b = button(p.is_default ? 'on' : '', [Object.assign(document.createElement('img'), { src: `/api/v2/species/pictures/${p.id}?v=2`, alt: '' })], () => setTile(s, entry.id, { picture: p.id }), 'Use this picture on your own layout');
                if (!state.canPromote) return b;
                // Everybody's default: a star under each picture, filled on the one that is.
                const star = button('lay-star', [icon(p.is_default ? 'star-fill' : 'star')], () => { if (!p.is_default) makeDefaultPicture(s, entry, p); },
                    p.is_default ? "Everybody's default picture" : "Make this everybody's default picture");
                return el('span', 'lay-pic', [b, star]);
            });
            const upload = state.canPromote ? button('btn sm', [icon('upload'), ' Upload…'], () => uploadPicture(s, entry), "Upload a new picture from this computer, cropped to the tile's shape") : null;
            parts.push(el('div', 'lay-group', [el('span', null, pics.length ? 'Picture' : 'Picture: none uploaded'), el('div', 'lay-pics', [...pics, upload].filter(Boolean))]));
            const places = t.places.map((p, i) => el('span', 'lay-place', [document.createTextNode(p.tab === p.sub ? p.tab : `${p.tab} › ${p.sub}`),
                button('', '×', () => setTile(s, entry.id, { places: t.places.filter((_, j) => j !== i) }), 'Take it off this tab')]));
            /*
             * Move or copy it to another tab (Isaac, 2026-12-30): choose the tab -- and on Home its
             * sub-tab -- from lists. Move takes it off the tab it is being looked at on; copy
             * leaves it there as well.
             */
            const tabSel = el('select', 'sel');
            tabSel.title = 'The tab to move or copy it to';
            tabSel.append(...s.tabs.map((x) => Object.assign(document.createElement('option'), { value: x.name, textContent: x.name })));
            const subSel = el('select', 'sel');
            subSel.title = "Home's sub-tab";
            subSel.append(...P.HOME_SUBTABS.map((x) => Object.assign(document.createElement('option'), { value: x, textContent: x })));
            const here = tabsOf(s)[state.tab];
            const hereSub = here && here.subs[state.sub];
            tabSel.value = (s.tabs.find((x) => !here || x.name !== here.name) || s.tabs[0] || {}).name || '';
            const showSub = () => { subSel.hidden = tabSel.value !== 'Home'; };
            tabSel.addEventListener('change', showSub);
            showSub();
            const target = () => { const tab = tabSel.value; return { tab, sub: tab === 'Home' ? subSel.value : tab }; };
            const isHere = (p) => here && p.tab === here.name && (p.tab !== 'Home' || !hereSub || p.sub === hereSub.name);
            const copy = button('btn sm', [icon('copy'), ' Copy here'], () => {
                const to = target();
                if (!to.tab || t.places.some((p) => p.tab === to.tab && p.sub === to.sub)) { editSaid('It is on that tab already', true); return; }
                setTile(s, entry.id, { places: [...t.places, { ...to, order: 9999 }] });
                editSaid(`Copied to ${to.tab === to.sub ? to.tab : `${to.tab} › ${to.sub}`}`);
            }, 'Show it on the chosen tab as well, and keep it here');
            const move = button('btn sm primary', [icon('arrow-right'), ' Move here'], () => {
                const to = target();
                if (!to.tab) return;
                const kept = t.places.filter((p) => !isHere(p) && !(p.tab === to.tab && p.sub === to.sub));
                setTile(s, entry.id, { places: [...kept, { ...to, order: 9999 }] });
                editSaid(`Moved to ${to.tab === to.sub ? to.tab : `${to.tab} › ${to.sub}`}`);
            }, 'Take it off this tab and put it on the chosen one');
            parts.push(el('div', 'lay-group', [el('span', null, 'On these tabs'), el('div', 'lay-places', places.length ? places : [el('span', 'lay-said', 'Not shown')]),
                el('div', 'lay-add', [tabSel, subSel, move, copy])]));
        }
        const l = layoutOf(s);
        const reset = button('btn sm', [icon('arrow-counterclockwise'), ' Reset to default'], async () => {
            if (!reset.classList.contains('confirm')) { reset.classList.add('confirm'); reset.lastChild.textContent = ' Drop your layout?'; return; }
            l.mine = null;
            state.sessions.filter((x) => x.list === s.list).forEach(rebuild);
            state.chosen = null;
            await api(`/me/preferences/${encodeURIComponent(prefName(s.list))}`, { method: 'DELETE' }).catch(() => {});
            draw();
            editSaid('Back to the default');
        }, 'Throw your own layout away and use the default');
        reset.disabled = !l.mine;
        const end = [el('span', 'lay-said', l.mine ? 'Your own layout' : 'The default layout'), reset];
        if (state.canPromote) {
            const promote = button('btn sm', [icon('megaphone'), ' Promote to default'], async () => {
                if (!promote.classList.contains('confirm')) { promote.classList.add('confirm'); promote.lastChild.textContent = ' Make this everybody\'s default?'; return; }
                try {
                    const def = await api(`/species/list/${encodeURIComponent(s.list)}/layout`, { method: 'PUT', body: { tiles: tilesOf(s) } });
                    // The default is this layout now; the person's own copy is not needed.
                    await api(`/me/preferences/${encodeURIComponent(prefName(s.list))}`, { method: 'DELETE' }).catch(() => {});
                    const all = await api(`/species/list/${encodeURIComponent(s.list)}`);
                    for (const x of state.sessions.filter((y) => y.list === s.list)) { x.raw = P.forSessionType(x.session.type, all); }
                    Object.assign(l, { mine: null, def });
                    state.sessions.filter((x) => x.list === s.list).forEach(rebuild);
                    draw();
                    editSaid(`Everybody's default now (version ${def.version})`);
                } catch (error) { editSaid(`Not promoted: ${error.message}`, true); }
            }, 'Make your layout the default for everyone using this list');
            promote.disabled = !l.mine;
            end.push(promote);
        }
        end.push(button('btn sm primary', 'Done', () => { state.editing = false; state.chosen = null; draw(); }));
        parts.push(el('div', 'lay-end', end));
        body.replaceChildren(...parts);
    }

    function drawNotice() {
        const s = showing();
        const l = layoutOf(s);
        const box = $('layoutNotice');
        const changed = l && l.mine && l.def && l.def.version > (l.mine.version || 0);
        box.hidden = !changed;
        if (!changed) return;
        const when = l.def.updated_at ? new Date(l.def.updated_at).toLocaleDateString() : '';
        box.replaceChildren(icon('info-circle'),
            el('span', null, `The default ${s.list.replace(/_/g, ' ')} layout was changed${l.def.updated_by ? ` by ${l.def.updated_by}` : ''}${when ? ` on ${when}` : ''}. You are still on your own layout.`),
            el('span', 'grow'),
            button('btn sm', 'Use the new default', async () => {
                l.mine = null;
                await api(`/me/preferences/${encodeURIComponent(prefName(s.list))}`, { method: 'DELETE' }).catch(() => {});
                state.sessions.filter((x) => x.list === s.list).forEach(rebuild);
                draw();
            }),
            button('btn sm', 'Keep mine', async () => {
                l.mine = { ...l.mine, version: l.def.version };
                await api(`/me/preferences/${encodeURIComponent(prefName(s.list))}`, { method: 'PUT', body: { value: l.mine } }).catch(() => {});
                draw();
            }));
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

    /* Patch cover's pictures: a square with about as much of it covered as the category says. */
    const COVER = window.AnnotateData.COVER_CATEGORIES;
    function coverPicture(c) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 20 20');
        svg.setAttribute('class', 'cover-pic');
        svg.setAttribute('aria-hidden', 'true');
        // Cells of a 5 by 5 grid filled to the top of the range, in a scattered order, the lower
        // end of the range a lighter shade: a patch, not a bar.
        const ORDER = [12, 6, 18, 2, 22, 8, 16, 0, 24, 10, 14, 4, 20, 7, 17, 1, 23, 11, 13, 3, 21, 9, 15, 5, 19];
        const full = Math.round(c.to / 4);
        const low = Math.round(c.from / 4);
        svg.innerHTML = '<rect x="0" y="0" width="20" height="20" rx="2" class="cover-bed"/>'
            + ORDER.slice(0, full).map((cell, i) => `<rect x="${(cell % 5) * 4}" y="${Math.floor(cell / 5) * 4}" width="4" height="4" class="${i < low ? 'cover-on' : 'cover-maybe'}"/>`).join('');
        return svg;
    }

    /*
     * Quick notes (biologists' walkthrough, 2026-12-30), as the old on-screen keyboard's note
     * buttons: the old two, then any the person adds, kept on their account. A tap adds the
     * note to the last record's notes, and a second tap takes it out again.
     */
    const QUICK_NOTES_KEY = 'annotate.quickNotes';
    state.quickNotes = [];
    api(`/me/preferences/${QUICK_NOTES_KEY}`).then((a) => { if (a && Array.isArray(a.value)) { state.quickNotes = a.value.filter((x) => typeof x === 'string'); drawRecord(); } }).catch(() => {});
    const saveQuickNotes = () => api(`/me/preferences/${QUICK_NOTES_KEY}`, { method: 'PUT', body: { value: state.quickNotes } }).catch(() => {});
    const notesOf = (row) => String(row.note || '').split(/\s*;\s*/).map((x) => x.trim()).filter(Boolean);
    const hasNote = (row, text) => notesOf(row).some((x) => x.toLowerCase() === text.toLowerCase());
    function toggleNote(row, text) {
        const kept = notesOf(row).filter((x) => x.toLowerCase() !== text.toLowerCase());
        const on = !hasNote(row, text);
        const note = (on ? [...kept, text] : kept).join('; ');
        save({ note: note || null }, on ? `Note: ${text}` : `${text} taken out`);
    }
    function editQuickNotes(anchor) {
        const old = document.querySelector('.qn-pop');
        if (old) { old.remove(); return; }
        const pop = el('div', 'qn-pop');
        const draw = () => {
            const add = el('input', 'inp');
            add.placeholder = 'A note to keep as a button';
            add.title = 'Type a note and press Enter to keep it as a button';
            add.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' || !add.value.trim()) return;
                const text = add.value.trim().replace(/;/g, ',');
                if (!state.quickNotes.some((x) => x.toLowerCase() === text.toLowerCase())) { state.quickNotes.push(text); saveQuickNotes(); }
                draw(); drawRecord();
            });
            pop.replaceChildren(el('b', null, 'Your note buttons'),
                ...state.quickNotes.map((text) => el('div', 'qn-row', [el('span', null, text),
                    button('btn sm', [icon('x-lg')], () => { state.quickNotes = state.quickNotes.filter((x) => x !== text); saveQuickNotes(); draw(); drawRecord(); }, 'Take this button away')])),
                state.quickNotes.length ? null : el('span', 'lay-said', 'None yet'), add);
            add.focus();
        };
        draw();
        document.body.append(pop);
        const r = anchor.getBoundingClientRect();
        pop.style.top = `${r.bottom + 4}px`;
        pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 300, r.left - 120))}px`;
        setTimeout(() => document.addEventListener('pointerdown', function off(e) { if (!pop.contains(e.target) && e.target !== anchor) { pop.remove(); document.removeEventListener('pointerdown', off); } }), 0);
    }

    /*
     * The last record, in one slim strip in the empty space beside the tabs at the top
     * (biologists' walkthrough, 2026-12-30), wrapping under them only when the window is narrow.
     */
    function drawRecord() {
        const row = state.current;
        const body = $('recordBody');
        $('record').hidden = !row || state.editing;
        if (!row) { body.replaceChildren(); return; }
        const kind = kindOf(row.session.type);
        const day = row.observed_at ? `${String(row.observed_at).slice(0, 10)} ` : '';
        const who = el('div', 'who', [el('b', null, row.comname), el('span', null, `obs ${row.obs_id} · ${row.clock}${row.etc ? ` → ${row.etc}` : ''}`)]);
        who.title = `${row.comname}, obs ID ${row.obs_id}, at ${day}${row.clock}${row.etc ? `, to ${row.etc}` : ''}${row.made ? ' (being saved)' : ''}`;
        const parts = [who];
        const typed = el('span', 'pill typed');
        typed.dataset.state = 'running';
        parts.push(typed);
        // The old program's checks on this record: warnings, never a block; the words on hover.
        const found = Q.problems(row, row.session.type, { recordMax: row.recordMax });
        if (Q.shortCount(row, row.session.type)) found.push('The count is less than the seconds it spans');
        if (kind === 'fish' && Number(row.coarsesize) >= 80) found.push('A really big fish: check the size');
        if (found.length) { const w = el('span', 'rec-warn', [icon('exclamation-triangle'), ` ${found.length}`]); w.title = found.join('\n'); parts.push(w); }
        if (kind !== 'habitat' && kind !== 'patch' && kind !== 'substrate') {
            const n = el('input', 'inp');
            n.type = 'number'; n.min = '1'; n.inputMode = 'numeric'; n.value = String(row.count || 1);
            n.title = 'Count: type a number, or press digits then C on any window';
            n.addEventListener('change', () => { const v = Math.max(1, Math.round(Number(n.value) || 1)); save({ count: v }, `Count ${v}`); });
            parts.push(el('div', 'rec-row', [el('span', null, 'Count'), el('div', 'stepper', [
                button('btn', [icon('dash')], () => save({ count: Math.max(1, (row.count || 1) - 1) }), 'One fewer'),
                n,
                button('btn', [icon('plus')], () => save({ count: (row.count || 1) + 1 }), 'One more'),
            ])]));
        }
        if (kind === 'fish') {
            const s = el('input', 'inp');
            s.type = 'number'; s.min = '0'; s.inputMode = 'numeric'; s.value = row.coarsesize == null ? '' : String(row.coarsesize);
            s.placeholder = 'cm';
            s.title = 'Size in cm: type it and press Enter, or press digits then Enter on any window';
            const go = () => { const v = s.value === '' ? null : Math.round(Number(s.value)); save({ coarsesize: v }, v == null ? 'Size cleared' : `Size ${v} cm`); };
            s.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
            s.addEventListener('change', go);
            parts.push(el('div', 'rec-row', [el('span', null, 'Size'), s]));
            const seg = el('div', 'seg', ['M', 'F'].map((v) => button(row.sex === v ? 'on' : '', v, () => save({ sex: row.sex === v ? null : v }, row.sex === v ? 'Sex cleared' : `Sex ${v}`),
                `${v === 'M' ? 'Male' : 'Female'} (key ${v}); press again to clear`)));
            parts.push(el('div', 'rec-row', [el('span', null, 'Sex'), seg]));
        }
        if (kind === 'patch') {
            // Patch cover: a category 1 to 4, each a range of cover, with a picture of it.
            const seg = el('div', 'seg cover', COVER.map((c) => {
                const b = button(Number(row.coarsesize) === c.value ? 'on' : '', [coverPicture(c), el('b', null, String(c.value)), el('small', null, c.range)],
                    () => save({ coarsesize: Number(row.coarsesize) === c.value ? null : c.value }, Number(row.coarsesize) === c.value ? 'Cover cleared' : `Cover category ${c.value} (${c.range})`),
                    `Cover category ${c.value}: ${c.range} of the patch covered (key ${c.value} then Enter)`);
                return b;
            }));
            parts.push(el('div', 'rec-row', [el('span', null, 'Cover'), seg]));
        }
        if (kind === 'substrate') {
            parts.push(button('btn', [icon('ui-checks-grid'), ' Substrates…'], () => openSubstrates(row), 'Tick what this minute shows, then save and jump a minute'));
            parts.push(button('btn', [icon('fast-forward-fill'), ' Next minute'], jumpAMinute, 'Move the video one minute on, saving nothing'));
        } else {
            parts.push(button('btn end', [icon('stopwatch'), row.etc ? ` ETC ${row.etc}` : ' ETC'], setEnd, 'Ending time code: where the video is now (key X)'));
        }
        const toggles = [];
        const noteToggle = (text) => { const b = button('btn', text, () => toggleNote(row, text), hasNote(row, text) ? `Take "${text}" out of the notes` : `Add "${text}" to the notes`); b.setAttribute('aria-pressed', String(hasNote(row, text))); return b; };
        if (kind === 'fish') toggles.push(noteToggle('Not Sizeable'));
        if (!['habitat', 'patch', 'substrate'].includes(kind)) toggles.push(noteToggle('No ETC Needed'));
        for (const text of state.quickNotes) toggles.push(noteToggle(text));
        const pen = button('btn', [icon('pencil')], (e) => editQuickNotes(e.currentTarget), 'Add or take away your own note buttons');
        toggles.push(pen);
        if (!['habitat', 'patch', 'substrate'].includes(kind)) {
            const tax = button('btn', 'Tax review', () => save({ taxReview: String(row.taxReview) === '1' ? '0' : '1' }), 'Mark it for a taxonomist to check');
            tax.setAttribute('aria-pressed', String(String(row.taxReview) === '1'));
            toggles.push(tax);
        }
        if (kind === 'fish') {
            const size = button('btn', 'Size review', () => save({ sizereview: Number(row.sizereview) === 1 ? 0 : 1 }), 'Mark its size to be checked');
            size.setAttribute('aria-pressed', String(Number(row.sizereview) === 1));
            toggles.push(size);
        }
        parts.push(el('div', 'toggles', toggles));
        // The records made in this sitting, to pick an earlier one and change it.
        const earlier = el('select', 'sel earlier');
        earlier.setAttribute('aria-label', 'This sitting');
        earlier.title = 'An earlier record from this sitting, to change it instead';
        // Only this session's: the bar belongs to the tab on show.
        const mine = state.recent.filter((r) => r.session.session_id === row.session.session_id);
        earlier.append(...mine.map((r) => { const o = el('option', null, `${r.comname} · obs ${r.obs_id} · ${r.clock}`); o.value = String(state.recent.indexOf(r)); o.selected = r === row; return o; }));
        earlier.addEventListener('change', () => { state.current = state.recent[Number(earlier.value)]; confirmDelete = false; drawRecord(); });
        parts.push(el('span', 'saved', ''),
            mine.length > 1 ? earlier : null,
            button(`btn${confirmDelete ? ' danger' : ''}`, [icon('trash'), confirmDelete ? ' Delete it' : ''], remove, confirmDelete ? 'Press again to delete it' : 'Delete this record'),
            button('btn', [icon('keyboard')], () => window.AnnotateWindows.showKeys(), 'Keyboard shortcuts (key ?)'));
        body.replaceChildren(...parts.filter(Boolean));
        typedHint();
    }

    /* ---------------------------------------------------------------- the keyboard (#418) */

    /* The old on-screen keyboard's work from the real keyboard: digits typed after a tap, then
       Enter for its size (a fish or patch cover) or its count, or C for its count. The video keys
       go to the video window, whichever window has the focus. */
    function typedHint() {
        const box = $('recordBody') && $('recordBody').querySelector('.typed');
        const kind = kindOf(state.current && state.current.session.type);
        if (box) { box.hidden = !state.typed; box.textContent = state.typed ? `Typed ${state.typed} · Enter for ${{ fish: 'size', patch: 'cover category' }[kind] || 'count'}, C for count` : ''; }
    }
    /* The number being typed, said to the other windows: they pass Enter, C, Backspace and Esc here only while there is one. */
    function sayTyped() { channel?.postMessage({ type: 'typed', typed: state.typed }); }
    /* A note in the record bar's saved slot, for a key that cannot apply here. */
    function keyNote(text) { const n = $('recordBody').querySelector('.saved'); if (n) { n.classList.add('bad'); n.textContent = text; } }
    /*
     * One record key (walkthrough, 2026-12-30), from this window or passed from another, applied
     * to the last record made, as the old keyboard's were. True when it was the picker's to use.
     */
    function runRecordKey(key) {
        if (key === '?') { window.AnnotateWindows.showKeys(); return true; }
        const row = state.current;
        if (!row) return false;
        const kind = kindOf(row.session.type);
        if (/^[0-9]$/.test(key)) { state.typed = (state.typed + key).slice(0, 4); typedHint(); sayTyped(); return true; }
        if (key === 'Backspace' && state.typed) { state.typed = state.typed.slice(0, -1); typedHint(); sayTyped(); return true; }
        if (key === 'Escape' && state.typed) { state.typed = ''; typedHint(); sayTyped(); return true; }
        if ((key === 'Enter' || key === 'c') && state.typed) {
            const n = Number(state.typed);
            state.typed = '';
            typedHint();
            sayTyped();
            if (key === 'Enter' && kind === 'patch') {
                if (n >= 1 && n <= 4) save({ coarsesize: n }, `Cover category ${n} (${COVER[n - 1].range})`);
                else keyNote('A cover category is 1, 2, 3 or 4');
            } else if (key === 'Enter' && kind === 'fish') save({ coarsesize: n }, `Size ${n} cm`);
            else if (n >= 1) save({ count: n }, `Count ${n}`);
            return true;
        }
        if (key === 'm' || key === 'f') {
            if (kind !== 'fish') { keyNote('Sex is kept for fish only'); return true; }
            const v = key.toUpperCase();
            save({ sex: row.sex === v ? null : v }, row.sex === v ? 'Sex cleared' : `Sex ${v}`);
            return true;
        }
        if (key === 'x') {
            if (kind === 'substrate') { keyNote('A 60 second record has no ETC'); return true; }
            setEnd();
            return true;
        }
        return false;
    }
    document.addEventListener('keydown', (event) => {
        const W = window.AnnotateWindows;
        if (W.typing(event.target)) return;
        const k = W.recordKey(event, state.typed);
        if (k && runRecordKey(k)) { event.preventDefault(); return; }
        if (W.isVideoKey(event)) { event.preventDefault(); channel?.postMessage({ type: 'key', key: event.key }); }
    });

    /* ---------------------------------------------------------------- loading */

    $('find').addEventListener('input', () => { state.find = $('find').value.trim(); drawTabs(); drawTiles(); });
    $('editLayout').addEventListener('click', () => { state.editing = !state.editing; state.chosen = null; if (!state.editing && state.tab >= showing()?.tabs.length) state.tab = 0; draw(); });
    $('importSp').addEventListener('click', () => $('importFile').click());
    $('importFile').addEventListener('change', () => { const f = $('importFile').files[0]; $('importFile').value = ''; if (f) importFile(f); });
    $('importCancel').addEventListener('click', () => $('importDlg').close());
    $('importGo').addEventListener('click', importGo);
    $('hlStart').addEventListener('click', startHighlight);
    $('hlStop').addEventListener('click', stopHighlight);
    $('hlExport').addEventListener('click', exportHighlights);

    function sessionIds() {
        try {
            const fromHash = JSON.parse(decodeURIComponent(window.location.hash.slice(1)) || 'null');
            if (fromHash && Array.isArray(fromHash.sessionIds)) return fromHash.sessionIds;
        } catch { /* Not in the address. */ }
        try { return (JSON.parse(localStorage.getItem(OPENED) || 'null') || {}).sessionIds || []; } catch { return []; }
    }

    async function load() {
        const ids = sessionIds().filter(Number.isInteger);
        if (!ids.length) { warn('No sessions: open the species picker from the Session Viewer.'); drawLink(); return; }
        // One of a session's windows: closing it closes the others, and theirs closes this.
        window.AnnotateWindows.closeTogether(ids, 'picker');
        try {
            const [projects, ...sessions] = await Promise.all([api('/projects').catch(() => []), ...ids.map((id) => api(`/session/${id}`))]);
            const lists = new Map();
            state.sessions = await Promise.all(sessions.filter(Boolean).map(async (session) => {
                const meta = A.SESSION_TYPES.find((t) => t.type === session.type);
                const list = meta ? meta.list : null;
                if (list && !lists.has(list)) lists.set(list, api(`/species/list/${encodeURIComponent(list)}`).catch(() => []));
                const all = list ? await lists.get(list) : [];
                const raw = P.forSessionType(session.type, Array.isArray(all) ? all : []);
                const project = (projects || []).find((p) => p.project_id === session.project_id);
                return { session, list, raw, entries: raw, tabs: P.buildTabs(raw), projectName: project ? String(project.name).trim() : '' };
            }));
            await loadLayouts();
        } catch (error) {
            warn(`The sessions could not be read: ${error.message}`);
        }
        draw();
        channel?.postMessage({ type: 'hello' });
        warmPictures();
    }

    /*
     * Every tab's pictures, fetched quietly once the first tab is drawn (Isaac, 2026-12-30: they
     * must load fast), so turning to another tab or session shows them at once from the browser's
     * cache. Six at a time, so the tab on screen is not held up.
     */
    function warmPictures() {
        const urls = [...new Set(state.sessions.flatMap((x) => (x.entries || []).map((e) => P.pictureOf(e)))
            .filter((u) => u && u.startsWith('/api/')))];
        let next = 0;
        const one = () => {
            if (next >= urls.length) return;
            const img = new Image();
            img.onload = img.onerror = one;
            img.src = urls[next++];
        };
        for (let i = 0; i < 6; i += 1) one();
    }
    window.addEventListener('hashchange', () => { state.at = 0; state.tab = 0; state.sub = 0; load(); });
    // Where this window is, kept on the person's account for the next start (#418).
    window.AnnotateWindows.remember('picker', window.AnnotateWindows.savePreference);
    window.AnnotateWindows.relayShuttle('picker');
    load();
}());
