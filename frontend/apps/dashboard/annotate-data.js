/**
 * The data screen (#418): the old program's third window. Every record of the sessions being
 * worked, as they go in, in MARP's table (Tabulator, #70):
 *
 * - the columns follow what is on screen -- each session type's own, as the old screen chose
 *   them, and the union with a Type column when several types are shown;
 * - the rows the video is inside are lit and kept in view, as the old cyan rows were;
 * - TC and ETC send the video there; every cell edits in place and saves at once; a delete asks
 *   twice; a failed save says so and puts the old value back;
 * - a tap in the species picker shows up here at once, picked, ready to change.
 */
(function () {
    'use strict';
    const S = window.AnnotateStart;
    const D = window.AnnotateData;
    const Q = window.AnnotateChecks;
    const WIDTHS = 'annotate.data.columns';
    const $ = (id) => document.getElementById(id);
    const CHANNEL = 'marp-work';
    const OPENED = 'marp.annotate.opened';
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : null;

    const state = {
        sessions: [],             // { session, list: Map name -> entry, on }
        rows: [],
        link: null, heardAt: 0,
        inside: new Set(), current: null, picked: null,
        handScrolledAt: -Infinity,
        diveId: null,             // the line's dive in the position data, for the Dive map
        columnsKey: '',
        confirmDelete: null,
        checks: new Map(),        // observation id -> { problems, short }
        onlyWarn: false,
        widths: {},               // field -> width, the person's own (user_preferences)
    };
    let table = null;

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
    const warn = (text) => { $('pageError').hidden = !text; $('pageError').querySelector('span').textContent = text || ''; };
    function saving(text, kind) { const s = $('save'); s.textContent = text; s.className = `save ${kind}`; }

    /* ---------------------------------------------------------------- the video window */

    const linked = () => state.link && Date.now() - state.heardAt < 2500;
    function drawLink() {
        const box = $('link');
        if (linked()) {
            const clock = String(state.link.clock || '').slice(11, 19) || S.lengthOf(state.link.t * 1e7);
            const p = el('span', 'pill', [el('i', 'dot'), ` Video ${state.link.paused ? 'paused' : 'playing'}`]);
            p.dataset.state = state.link.paused ? 'paused' : 'running';
            box.replaceChildren(p, el('span', 'clock', clock));
            return;
        }
        const p = el('span', 'pill', [el('i', 'dot'), ' No video']);
        p.dataset.state = 'offline';
        box.replaceChildren(p);
    }
    setInterval(drawLink, 1000);

    /* Light the rows the video is in, and keep the current one in view while following. */
    function follow() {
        if (!table || !linked()) return;
        const at = D.followed(state.rows, state.link.video, state.link.t);
        const changed = new Set([...state.inside, ...at.inside, state.current, at.current].filter((x) => x != null));
        const moved = at.current !== state.current;
        state.inside = at.inside;
        state.current = at.current;
        for (const id of changed) {
            const row = table.getRow(id);
            if (row) mark(row);
        }
        if (moved && at.current != null && $('follow').checked && Date.now() - state.handScrolledAt > 4000 && !document.querySelector('.tabulator-editing')) {
            table.scrollToRow(at.current, 'center', false).catch(() => {});
        }
    }

    function mark(row) {
        const element = row.getElement();
        const id = row.getData().observation_id;
        element.classList.toggle('inside', state.inside.has(id));
        element.classList.toggle('current', state.current === id);
        element.classList.toggle('picked', state.picked === id);
        const judged = state.checks.get(id);
        element.classList.toggle('qa-warn', Boolean(judged && judged.problems.length));
        element.classList.toggle('qa-short', Boolean(judged && judged.short));
        element.classList.toggle('pending', Boolean(row.getData().pending));
    }

    /* The old checks over every session, each judged with its own rows and its list's records. */
    function judge() {
        state.checks = new Map();
        for (const x of state.sessions) {
            const rows = state.rows.filter((r) => r.session_id === x.session.session_id);
            const records = new Map([...x.list.values()].map((e) => [Number(e.taxserial), Number(e.record_max) || null]));
            for (const [id, judged] of Q.checkSession(rows, x.session.type, (tax) => records.get(Number(tax)) ?? null)) state.checks.set(id, judged);
        }
        const warned = [...state.checks.values()].filter((j) => j.problems.length).length;
        $('warnCount').textContent = warned ? `${warned.toLocaleString()} ${warned === 1 ? 'warning' : 'warnings'}` : 'No warnings';
    }

    /* After a change, judge again and redraw the marks and the checks column. */
    function rejudge() {
        judge();
        if (!table) return;
        applyFilter();
        // One whole redraw rather than a row at a time: rows reformatted one by one while the
        // table was redrawing slipped out of line with their headings.
        table.redraw(true);
    }

    function pick(id, { scroll = true } = {}) {
        const before = state.picked;
        state.picked = id;
        for (const x of [before, id]) { const row = x != null && table && table.getRow(x); if (row) mark(row); }
        if (scroll && id != null && table) table.scrollToRow(id, 'center', false).catch(() => {});
    }

    channel?.addEventListener('message', (event) => {
        const m = event.data;
        if (!m) return;
        if (m.type === 'time') {
            const mine = state.sessions.some((x) => (m.sessions || []).includes(x.session.session_id));
            if (mine) { state.link = m; state.heardAt = Date.now(); drawLink(); follow(); }
        }
        // A tap in the species picker: shown the moment the video window takes it, then the record
        // MARP made in its place, then everything read again (walkthrough, 2026-12-30).
        if (m.type === 'recording' && state.sessions.some((x) => x.session.session_id === m.sessionId)) addPending(m);
        if (m.type === 'failed' && m.id) dropPending(m.id);
        if (m.type === 'recorded' && m.observation && state.sessions.some((x) => x.session.session_id === m.observation.session_id)) {
            const made = settlePending(m);
            if (made != null) pick(made);
            reload().then(() => pick(m.observation.observation_id));
        }
        if (m.type === 'changed' || m.type === 'ended') reload();
    });

    /* The Dive map (#418): a row picked here centres the map on that record, and a record picked
       on the map picks its row here. They talk on the map's own channel. */
    const DIVE = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('marp-dive-map') : null;
    const me = Math.random().toString(36).slice(2);
    const secondOfRow = (row) => (row.observed_at ? Math.floor(Date.parse(row.observed_at) / 1000) - 946684800 : null);
    function tellMap(row) {
        const second = secondOfRow(row);
        if (DIVE && state.diveId && second != null) DIVE.postMessage({ type: 'focus', diveId: state.diveId, second, from: me });
    }
    DIVE?.addEventListener('message', (event) => {
        const m = event.data;
        if (!m || m.from === me || !state.diveId || m.diveId !== state.diveId || !Array.isArray(m.seconds) || !m.seconds.length) return;
        if (m.type !== 'mark' && m.type !== 'select') return;
        const want = Math.min(...m.seconds);
        let best = null;
        for (const row of state.rows) {
            const s = secondOfRow(row);
            if (s == null || Math.abs(s - want) > 2) continue;
            if (!best || Math.abs(s - want) < Math.abs(secondOfRow(best) - want)) best = row;
        }
        if (best) pick(best.observation_id);
    });

    function seek(row, which) {
        const span = D.spanOf(row);
        if (!span) return;
        channel?.postMessage({ type: 'seek', videoSource: row.video_source, t: which === 'etc' ? span.end : span.start });
        pick(row.observation_id, { scroll: false });
    }

    /* ---------------------------------------------------------------- saving */

    async function save(cell, fields) {
        const row = cell.getRow().getData();
        saving('Saving…', 'pending');
        try {
            await api('/observation', { method: 'PUT', body: { observation: { observation_id: row.observation_id, ...fields } } });
            Object.assign(row, fields);
            cell.getRow().update(fields);
            rejudge();
            saving(`Saved ${new Date().toTimeString().slice(0, 8)}`, 'ok');
            channel?.postMessage({ type: 'changed', from: 'data' });
        } catch (error) {
            saving(`Not saved: ${error.message}`, 'bad');
            cell.restoreOldValue();
        }
    }

    function edited(cell) {
        const key = cell.getField();
        const row = cell.getRow().getData();
        let value = cell.getValue();
        if (key === 'count') {
            value = Math.round(Number(value));
            if (!Number.isFinite(value) || value < 1) { saving('A count is a whole number of 1 or more', 'bad'); cell.restoreOldValue(); return; }
            return save(cell, { count: value });
        }
        if (key === 'coarsesize') {
            value = value === '' || value == null ? null : Math.round(Number(value));
            if (value != null && !Number.isFinite(value)) { cell.restoreOldValue(); return; }
            return save(cell, { coarsesize: value });
        }
        if (key === 'etc') {
            const etc = D.etcValue(value);
            if (!etc.ok) { saving('An ETC is a time, hh:mm:ss', 'bad'); cell.restoreOldValue(); return; }
            return save(cell, { etc: etc.value });
        }
        if (key === 'sex') return save(cell, { sex: value || null });
        if (key === 'note') return save(cell, { note: value ? String(value).replace(/,/g, ';') : null });
        if (key === 'comname') {
            const s = state.sessions.find((x) => x.session.session_id === row.session_id);
            const entry = s && s.list.get(value);
            if (!entry) { saving(`${value} is not on this session's list`, 'bad'); cell.restoreOldValue(); return; }
            return save(cell, { comname: entry.comname, species_id: entry.id, taxserial: entry.taxserial });
        }
        return undefined;
    }

    async function remove(row) {
        const data = row.getData();
        if (state.confirmDelete !== data.observation_id) {
            state.confirmDelete = data.observation_id;
            row.reformat();
            setTimeout(() => { if (state.confirmDelete === data.observation_id) { state.confirmDelete = null; const r = table.getRow(data.observation_id); if (r) r.reformat(); } }, 4000);
            return;
        }
        state.confirmDelete = null;
        saving('Deleting…', 'pending');
        try {
            await api(`/observation/${data.observation_id}`, { method: 'DELETE' });
            state.rows = state.rows.filter((r) => r.observation_id !== data.observation_id);
            row.delete();
            rejudge();
            saving(`Deleted obs ${data.obsID}`, 'ok');
            channel?.postMessage({ type: 'changed', from: 'data' });
            count();
        } catch (error) {
            saving(`Not deleted: ${error.message}`, 'bad');
        }
    }

    /* ---------------------------------------------------------------- the columns */

    /* A record on its way: drawn faint, with what the video window knew when it took it. */
    const pendingKey = (id) => `pending-${id}`;
    function addPending(m) {
        if (!table) return;
        const s = state.sessions.find((x) => x.session.session_id === m.sessionId);
        const row = {
            observation_id: pendingKey(m.id), pending: true, session_id: m.sessionId, session_type: s ? s.session.type : null,
            comname: m.comname || '…', count: 1, obsID: null, video_source: m.videoSource,
            tc: m.clock ? String(m.clock).slice(11, 19) : '', observed_at: m.clock ? `${String(m.clock).slice(0, 10)}T${String(m.clock).slice(11, 23)}Z` : null,
        };
        state.rows.push(row);
        table.addData([row]).then(() => pick(row.observation_id)).catch(() => {});
        count();
    }
    function dropPending(id) {
        const key = pendingKey(id);
        state.rows = state.rows.filter((r) => r.observation_id !== key);
        const row = table && table.getRow(key);
        if (row) row.delete();
    }
    /* The record MARP made, in the faint one's place; its id, or null when there was none here. */
    function settlePending(m) {
        const key = pendingKey(m.id);
        const was = state.rows.find((r) => r.observation_id === key);
        if (!was || !table) return null;
        dropPending(m.id);
        const o = m.observation;
        const row = { ...was, pending: false, observation_id: o.observation_id, obsID: o.obs_id, comname: o.comname || was.comname, count: o.count || 1 };
        if (!table.getRow(o.observation_id)) { state.rows.push(row); table.addData([row]).catch(() => {}); }
        return o.observation_id;
    }
    const tick = (v) => (String(v) === '1' || v === true ? '<i class="bi bi-check-lg tick"></i>' : '<span class="muted">–</span>');
    const clockSorter = (a, b) => (D.secondsOf(a) ?? Infinity) - (D.secondsOf(b) ?? Infinity);

    function columnDef(c) {
        const base = { title: c.title, field: c.key, headerSort: true, resizable: true };
        switch (c.key) {
        case 'goto':
            return {
                title: 'Go to', field: 'goto', headerSort: false, frozen: true, width: 94,
                formatter: (cell) => {
                    const row = cell.getRow().getData();
                    const box = el('span', 'goto');
                    const tc = el('button', null, 'TC'); tc.type = 'button'; tc.dataset.which = 'tc'; tc.title = 'Send the video to its start';
                    const etc = el('button', null, 'ETC'); etc.type = 'button'; etc.dataset.which = 'etc'; etc.disabled = !row.etc; etc.title = 'Send the video to its end';
                    box.append(tc, etc);
                    return box;
                },
                cellClick: (e, cell) => { const b = e.target.closest('button'); if (b && !b.disabled) seek(cell.getRow().getData(), b.dataset.which); },
            };
        case 'session_type':
            return { ...base, formatter: (cell) => S.typeName(cell.getValue()), headerFilter: 'list', headerFilterParams: { valuesLookup: true, clearable: true } };
        case 'obsID': return { ...base, sorter: 'number', hozAlign: 'right', width: 90, headerFilter: 'input' };
        case 'tc': return { ...base, sorter: clockSorter, width: 104, headerFilter: 'input', tooltip: (e, cell) => D.dayAndTime(cell.getRow().getData(), 'tc') };
        case 'frame': case 'taxserial': return { ...base, sorter: 'number', hozAlign: 'right', headerFilter: 'input' };
        case 'comname':
            return {
                ...base, minWidth: 170, headerFilter: 'input',
                // Video quality's types by what they mean (walkthrough, 2026-12-30).
                formatter: (cell) => { const q = /videoquality/i.test(cell.getRow().getData().session_type || '') ? D.qualityOf(cell.getValue()) : null; return q ? `${cell.getValue()} · ${q}` : (cell.getValue() ?? ''); },
                editor: 'list',
                editorParams: (cell) => {
                    const s = state.sessions.find((x) => x.session.session_id === cell.getRow().getData().session_id);
                    return { values: s ? [...s.list.keys()].sort() : [], autocomplete: true, listOnEmpty: true, freetext: false };
                },
            };
        case 'count': return { ...base, sorter: 'number', hozAlign: 'right', width: 84, editor: 'number', editorParams: { min: 1, step: 1 }, headerFilter: 'input' };
        case 'sex':
            return { ...base, width: 74, hozAlign: 'center', editor: 'list', editorParams: { values: ['', 'M', 'F', 'U'] }, headerFilter: 'list', headerFilterParams: { values: ['M', 'F', 'U'], clearable: true } };
        case 'coarsesize':
            // Patch cover is a category 1 to 4, shown with its range (walkthrough, 2026-12-30).
            return {
                ...base, sorter: 'number', hozAlign: 'right', width: 90, headerFilter: 'input',
                formatter: (cell) => { const row = cell.getRow().getData(); const c = /patch/i.test(row.session_type || '') ? D.coverOf(cell.getValue()) : null; return c ? `${c.value} · ${c.range}` : (cell.getValue() ?? ''); },
                editor: (cell, onRendered, success, cancel) => {
                    const patch = /patch/i.test(cell.getRow().getData().session_type || '');
                    const input = document.createElement(patch ? 'select' : 'input');
                    if (patch) input.append(new Option('', ''), ...D.COVER_CATEGORIES.map((c) => new Option(`${c.value} · ${c.range}`, String(c.value))));
                    else { input.type = 'number'; input.min = '0'; input.step = '1'; }
                    input.value = cell.getValue() == null ? '' : String(cell.getValue());
                    input.style.cssText = 'width:100%;box-sizing:border-box';
                    onRendered(() => input.focus());
                    const done = () => success(input.value === '' ? null : Number(input.value));
                    input.addEventListener('change', done);
                    input.addEventListener('blur', done);
                    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(); if (e.key === 'Escape') cancel(); });
                    return input;
                },
            };
        case 'etc': return { ...base, sorter: clockSorter, width: 104, editor: 'input', headerFilter: 'input', tooltip: (e, cell) => D.dayAndTime(cell.getRow().getData(), 'etc') };
        case 'taxReview': case 'sizereview':
            return {
                ...base, width: 100, hozAlign: 'center', formatter: (cell) => tick(cell.getValue()),
                cellClick: (e, cell) => {
                    const on = String(cell.getValue()) === '1';
                    const v = c.key === 'taxReview' ? (on ? '0' : '1') : (on ? 0 : 1);
                    cell.setValue(v, false);
                    save(cell, { [c.key]: v });
                },
            };
        case 'note': return { ...base, minWidth: 160, editor: 'input', headerFilter: 'input' };
        case 'delete':
            return {
                title: '', field: 'delete', headerSort: false, width: 84, hozAlign: 'center',
                formatter: (cell) => {
                    const id = cell.getRow().getData().observation_id;
                    const b = el('button', `del${state.confirmDelete === id ? ' confirm' : ''}`, state.confirmDelete === id ? 'Delete?' : 'Delete');
                    b.type = 'button';
                    return b;
                },
                cellClick: (e, cell) => remove(cell.getRow()),
            };
        default:
            if (c.substrate) {
                return {
                    ...base, width: 92, hozAlign: 'center', formatter: (cell) => tick(cell.getValue()),
                    cellClick: (e, cell) => { const v = !cell.getValue(); cell.setValue(v, false); save(cell, { [c.key]: v }); },
                };
            }
            return base;
        }
    }

    const shownTypes = () => state.sessions.filter((x) => x.on).map((x) => x.session.type);

    /* The warnings column: how many, and what, on hover. */
    const checksColumn = {
        title: 'Checks', field: 'checks', width: 84, hozAlign: 'center', resizable: true,
        sorter: (a, b, ra, rb) => ((state.checks.get(ra.getData().observation_id) || { problems: [] }).problems.length
            - (state.checks.get(rb.getData().observation_id) || { problems: [] }).problems.length),
        formatter: (cell) => {
            const judged = state.checks.get(cell.getRow().getData().observation_id);
            if (!judged || (!judged.problems.length && !judged.short)) return '';
            const words = [...judged.problems, ...(judged.short ? ['The count is less than the seconds it spans'] : [])];
            const mark = el('span', `qa-mark${judged.problems.length ? '' : ' qa-short-only'}`, [icon('exclamation-triangle'), ` ${words.length}`]);
            mark.title = words.join('\n');
            return mark;
        },
    };

    function columns() {
        const defs = D.columnsShown(shownTypes(), state.rows).map(columnDef);
        if (defs.length) defs.splice(1, 0, checksColumn);
        /*
         * The columns share the window's width (biologists' walkthrough, 2026-12-30: all of them
         * on screen without scrolling, where they fit): each may shrink to about two thirds of its
         * usual width, and the names and notes take the most of what is left. A width the person
         * dragged stays as they left it.
         */
        return defs.map((d) => {
            const def = { ...d };
            if (state.widths[def.field]) { def.width = state.widths[def.field]; return def; }
            if (def.field === 'goto' || def.field === 'delete') return def;
            const usual = def.width || def.minWidth || 90;
            delete def.width;
            def.minWidth = Math.max(46, Math.round(usual * 0.62));
            def.widthGrow = def.field === 'comname' || def.field === 'note' ? 3 : 1;
            return def;
        });
    }

    let widthsTimer = null;
    function columnResized(column) {
        state.widths[column.getField()] = Math.round(column.getWidth());
        clearTimeout(widthsTimer);
        widthsTimer = setTimeout(() => {
            api(`/me/preferences/${WIDTHS}`, { method: 'PUT', body: { value: state.widths } }).catch(() => {});
        }, 800);
    }

    /* What the table shows: the sessions switched on, and the words typed. */
    function applyFilter() {
        const on = new Set(state.sessions.filter((x) => x.on).map((x) => x.session.session_id));
        const words = $('find').value.trim().toLowerCase();
        table.setFilter((row) => on.has(row.session_id)
            && (!state.onlyWarn || (state.checks.get(row.observation_id) || { problems: [] }).problems.length > 0 || (state.checks.get(row.observation_id) || {}).short)
            && (!words || String(row.comname || '').toLowerCase().includes(words) || String(row.note || '').toLowerCase().includes(words)));
        const key = shownTypes().join('|');
        if (key !== state.columnsKey) { state.columnsKey = key; table.setColumns(columns()); }
        count();
    }

    /*
     * A video quality session must cover its whole line (biologists' walkthrough, 2026-12-30):
     * the stretches no record spans, between the line's start and end as the positional data
     * has them, said beside the count, and drawn on the map. The line's times are read once.
     */
    let lineWindow;
    async function lineTimes() {
        if (lineWindow !== undefined) return lineWindow;
        lineWindow = null;
        const first = state.sessions[0] && state.sessions[0].session;
        if (!first || !state.diveId) return null;
        const track = await api(`/position/dives/${state.diveId}/track`).catch(() => null);
        const line = track && (track.features || []).find((f) => f.properties && f.properties.kind === 'transect' && String(f.properties.label).trim() === String(first.line).trim());
        if (line && line.properties.startUtc && line.properties.endUtc) {
            const sod = (iso) => { const d = new Date(iso); return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(); };
            lineWindow = { from: sod(line.properties.startUtc), to: sod(line.properties.endUtc) };
        }
        return lineWindow;
    }
    async function drawGaps() {
        const box = $('qualityGaps');
        const quality = state.sessions.filter((x) => /videoquality/i.test(x.session.type));
        if (!quality.length) { box.hidden = true; return; }
        const line = await lineTimes();
        const hms = (s) => new Date(Math.round(s) * 1000).toISOString().slice(11, 19);
        const words = [];
        for (const x of quality) {
            const rows = state.rows.filter((r) => r.session_id === x.session.session_id && !r.pending);
            const starts = rows.map((r) => Q.timeOf(r.tc)).filter((v) => v != null);
            const from = line ? line.from : (starts.length ? Math.min(...starts) : null);
            if (from == null) continue;
            for (const [a, b] of Q.qualityGaps(rows, from, line ? line.to : null)) words.push(`${hms(a)} to ${hms(b)}`);
        }
        box.hidden = !words.length && !!line;
        box.innerHTML = '';
        box.append(Object.assign(document.createElement('i'), { className: 'bi bi-exclamation-triangle' }),
            document.createTextNode(words.length ? ` Video quality: ${words.length} gap${words.length === 1 ? '' : 's'} on the line` : ' Video quality: the line\'s start and end are not known, so only gaps between records are checked'));
        box.title = words.length ? `No video quality recorded from\n${words.join('\n')}\n\nThey are drawn on the map in red.` : 'There is no positional data for this line.';
    }

    function count(visible) {
        if (!table) return;
        const shown = Number.isInteger(visible) ? visible : table.getDataCount('active');
        const all = state.rows.length;
        const word = all === 1 ? 'record' : 'records';
        $('count').textContent = shown === all ? `${all.toLocaleString()} ${word}` : `${shown.toLocaleString()} of ${all.toLocaleString()} ${word}`;
        const filtered = table.getHeaderFilters().length > 0 || $('find').value.trim() || state.onlyWarn || state.sessions.some((x) => !x.on);
        $('clear').hidden = !filtered;
    }

    function drawKinds() {
        $('kinds').replaceChildren(...state.sessions.map((x) => {
            const n = state.rows.filter((r) => r.session_id === x.session.session_id).length;
            const b = el('button', x.on ? 'on' : '', [S.typeName(x.session.type), el('small', null, String(n))]);
            b.type = 'button';
            b.setAttribute('aria-pressed', String(x.on));
            b.title = `Session ${x.session.session_id}`;
            b.addEventListener('click', () => {
                // At least one stays on: an empty table says nothing.
                if (x.on && state.sessions.filter((y) => y.on).length === 1) return;
                x.on = !x.on;
                drawKinds();
                applyFilter();
            });
            return b;
        }));
    }

    /* ---------------------------------------------------------------- loading */

    function sessionIds() {
        try {
            const fromHash = JSON.parse(decodeURIComponent(window.location.hash.slice(1)) || 'null');
            if (fromHash && Array.isArray(fromHash.sessionIds)) return fromHash.sessionIds;
        } catch { /* Not in the address. */ }
        try { return (JSON.parse(localStorage.getItem(OPENED) || 'null') || {}).sessionIds || []; } catch { return []; }
    }

    async function readRows() {
        const all = await Promise.all(state.sessions.map(async (x) => {
            const rows = await api(`/observations/bySessionID/${x.session.session_id}`);
            return (Array.isArray(rows) ? rows : []).map((r) => ({ ...r, session_type: x.session.type, keyframes: undefined }));
        }));
        return all.flat().sort(D.byTime);
    }

    /* One read at a time; a read asked for while one runs runs again after it, so a record
       added during the first read is never missed (a tap answered mid-read was). */
    let reading = null;
    let again = null;
    async function reload() {
        if (!table) return undefined;
        if (reading) {
            if (!again) again = reading.then(() => { again = null; return reload(); });
            return again;
        }
        reading = (async () => {
            try {
                state.rows = await readRows();
                judge();
                await table.replaceData(state.rows);
                drawKinds();
                count();
                drawGaps();
                warn('');
            } catch (error) {
                warn(`The records could not be read again: ${error.message}`);
            } finally {
                reading = null;
            }
        })();
        return reading;
    }

    async function load() {
        const ids = sessionIds().filter(Number.isInteger);
        if (!ids.length) { warn('No sessions: open the data screen from the Session Viewer.'); drawLink(); return; }
        // One of a session's windows: closing it closes the others, and theirs closes this.
        window.AnnotateWindows.closeTogether(ids, 'data');
        try {
            const [projects, ...sessions] = await Promise.all([api('/projects').catch(() => []), ...ids.map((id) => api(`/session/${id}`))]);
            const lists = new Map();
            state.sessions = await Promise.all(sessions.filter(Boolean).map(async (session) => {
                const meta = S.SESSION_TYPES.find((t) => t.type === session.type);
                const name = meta ? meta.list : null;
                if (name && !lists.has(name)) lists.set(name, api(`/species/list/${encodeURIComponent(name)}`).catch(() => []));
                const entries = name ? await lists.get(name) : [];
                return { session, on: true, list: new Map((Array.isArray(entries) ? entries : []).map((e) => [e.comname, e])) };
            }));
            const first = state.sessions[0] && state.sessions[0].session;
            const project = first && (projects || []).find((p) => p.project_id === first.project_id);
            if (first) {
                const dives = await api(`/position/projects/${first.project_id}/dives`).catch(() => []);
                const dive = (Array.isArray(dives) ? dives : []).find((d) => String(d.diveNumber).trim() === String(first.dive).trim());
                state.diveId = dive ? dive.id : null;
            }
            $('lineSub').textContent = first ? [project && String(project.name).trim(), `Dive ${first.dive}`, `Line ${first.line}`].filter(Boolean).join(' · ') : '';
            state.rows = await readRows();
            const saved = await api(`/me/preferences/${WIDTHS}`).catch(() => null);
            if (saved && saved.value && typeof saved.value === 'object') state.widths = saved.value;
        } catch (error) {
            warn(`The sessions could not be read: ${error.message}`);
        }
        judge();
        table = new Tabulator('#table', {
            data: state.rows,
            index: 'observation_id',
            layout: 'fitColumns',
            height: '100%',
            columns: columns(),
            placeholder: 'No records yet: tap a species in the picker',
            rowFormatter: mark,
            columnDefaults: { headerFilterPlaceholder: '', resizable: true, headerWordWrap: true, editable: (cell) => !cell.getRow().getData().pending },
        });
        state.columnsKey = shownTypes().join('|');
        table.on('cellEdited', edited);
        table.on('columnResized', columnResized);
        // The rows the filters leave, as Tabulator hands them over: counted before it draws them.
        table.on('dataFiltered', (filters, rows) => count(rows.length));
        table.on('rowClick', (e, row) => { if (!e.target.closest('button')) { pick(row.getData().observation_id, { scroll: false }); tellMap(row.getData()); } });
        // Starting to change a cell picks its row too.
        table.on('cellEditing', (cell) => pick(cell.getRow().getData().observation_id, { scroll: false }));
        drawGaps();
        table.on('tableBuilt', () => {
            const holder = document.querySelector('.tabulator-tableholder');
            // A hand on the scroll bar or wheel pauses following for a few seconds, as on the video page.
            holder?.addEventListener('wheel', () => { state.handScrolledAt = Date.now(); }, { passive: true });
            holder?.addEventListener('touchmove', () => { state.handScrolledAt = Date.now(); }, { passive: true });
            drawKinds();
            count();
        });
        drawLink();
        channel?.postMessage({ type: 'hello' });
        // Others' changes too, now and then: a session can be edited from somewhere else.
        setInterval(() => { if (!document.hidden && !document.querySelector('.tabulator-editing')) reload(); }, 20000);
    }

    // For checking from a browser: what is picked and followed, read only.
    window.MARP_DATA = { get picked() { return state.picked; }, get current() { return state.current; }, get inside() { return [...state.inside]; } };

    $('find').addEventListener('input', () => { if (table) applyFilter(); });
    // The old video keys work from here too, sent to the video window, unless a cell is being edited (#418).
    // And the record keys, to the species picker, for the last record made (walkthrough, 2026-12-30).
    let typedThere = '';
    channel?.addEventListener('message', (event) => { if (event.data && event.data.type === 'typed') typedThere = event.data.typed || ''; });
    document.addEventListener('keydown', (event) => {
        const W = window.AnnotateWindows;
        if (W.typing(event.target) || document.querySelector('.tabulator-editing')) return;
        const k = W.recordKey(event, typedThere);
        if (k === '?') { event.preventDefault(); W.showKeys(); return; }
        if (k) { event.preventDefault(); channel?.postMessage({ type: 'recordKey', key: k }); return; }
        if (W.isVideoKey(event)) { event.preventDefault(); channel?.postMessage({ type: 'key', key: event.key }); }
    });

    /* ---------------------------------------------------------------- outputs (#418) */

    /* Hand the browser a file to save, named for the line. */
    function download(name, bytes, type) {
        const url = URL.createObjectURL(new Blob([bytes], { type }));
        const a = el('a');
        a.href = url; a.download = name;
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    const lineName = () => { const s = state.sessions[0] && state.sessions[0].session; return s ? `Dive ${s.dive || '-'} Line ${s.line || '-'}` : 'records'; };

    // Export Data: what is on screen -- the rows the filters leave and the columns shown, in order.
    $('csv').addEventListener('click', () => {
        if (!table) return;
        const columns = table.getColumns().filter((c) => c.isVisible() && c.getField() && !['checks', 'goto', 'delete'].includes(c.getField()))
            .map((c) => ({ key: c.getField(), label: c.getDefinition().title || c.getField() }));
        const rows = table.getData('active');
        download(`${lineName()}.csv`, window.AnnotateOutputs.toCsv(rows, columns), 'text/csv');
    });

    // Every session on the line, whoever made it, with its records: what the comparison and the summary read.
    async function lineSessions() {
        const first = state.sessions[0] && state.sessions[0].session;
        if (!first) return [];
        const all = await api(`/sessions/project/${first.project_id}`);
        const O = window.AnnotateOutputs;
        const same = (Array.isArray(all) ? all : []).filter((x) => O.sameTestLine(first.dive, first.line, x.dive, x.line));
        return Promise.all(same.map(async (x) => ({ ...x, observations: await api(`/observations/bySessionID/${x.session_id}`).catch(() => []) })));
    }

    $('summary').addEventListener('click', async () => {
        const b = $('summary');
        b.disabled = true;
        try {
            const O = window.AnnotateOutputs;
            const rows = O.testLineSummary(await lineSessions());
            download(`${lineName()} Test Line Summary.xlsx`, O.testLineWorkbook(rows), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            warn('');
        } catch (error) { warn(`The test line summary could not be made: ${error.message}`); }
        b.disabled = false;
    });

    $('compare').addEventListener('click', () => {
        const ids = state.sessions.map((x) => x.session.session_id).join(',');
        window.open(`/apps/dashboard/annotate-compare.html?sessions=${ids}`, 'marp-work-compare');
    });

    $('onlyWarn').addEventListener('click', () => {
        state.onlyWarn = !state.onlyWarn;
        $('onlyWarn').setAttribute('aria-pressed', String(state.onlyWarn));
        if (table) applyFilter();
    });
    $('clear').addEventListener('click', () => {
        $('find').value = '';
        state.onlyWarn = false;
        $('onlyWarn').setAttribute('aria-pressed', 'false');
        for (const x of state.sessions) x.on = true;
        if (table) { table.clearHeaderFilter(); drawKinds(); applyFilter(); }
    });
    window.addEventListener('hashchange', () => window.location.reload());
    // Where this window is, kept on the person's account for the next start (#418).
    window.AnnotateWindows.remember('data', window.AnnotateWindows.savePreference);
    window.AnnotateWindows.relayShuttle('data');
    load();
}());
