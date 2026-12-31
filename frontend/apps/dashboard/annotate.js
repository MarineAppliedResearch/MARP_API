/**
 * The Session Viewer (#418): the old program's Load Session and New Session, for the person signed in.
 *
 * Sessions lists every session in one project or all of them, whoever made it, by line -- narrowed
 * by dive, then by line, where each is ticked to open, and by the site, processor and last-worked
 * boxes. Each change is a step the browser's Back button undoes. New session takes a
 * project (a new one is made when the name is new), a dive and a line from lists of what MARP
 * already knows, the session types, and the recording -- found from the position data where it
 * can be, otherwise picked in a video browser opened at the dive's folder.
 */
(function () {
    'use strict';
    const A = window.AnnotateStart;
    const $ = (id) => document.getElementById(id);
    const VIDEO_WINDOW = 'marp-work-video';
    const REMEMBER = 'marp.annotate.start';

    const state = {
        me: null, projects: [], lists: new Map(), libraries: null,
        mode: 'mine',
        // The project both tabs are about, and what it holds.
        project: null, typedNew: false, sessions: [], dives: [],
        types: new Set(['Fish']),
        // The recording: its file name, the video server item when known, where to open it, and why.
        video: null,
        // Where the video browser is: a trail of { id, name }, and what is in the last.
        trail: [], items: [], browsing: 0,
        opened: null,
        lineView: null, ticked: new Set(),   // Sessions: the line opened ({ projectId, dive, line }), its sessions ticked
        page: 1, lineRow: null,              // Sessions: the page shown, and the line opened
        filters: { ...A.NO_FILTERS },        // Sessions: each column header's filter
        shown: new Set(),          // New session: other sessions on the line ticked to be shown while working
        managing: null,           // the line whose sessions are open for upkeep, as "dive\u0000line"
        confirmDelete: null,      // the session a delete has been asked for once
    };

    async function api(path, body, method = 'POST') {
        const init = { credentials: 'same-origin' };
        if (body !== undefined) Object.assign(init, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const r = await fetch(`/api/v2${path}`, init);
        const json = await r.json().catch(() => null);
        if (!r.ok) throw new Error((json && json.error && json.error.message) || `the server answered ${r.status}`);
        return json;
    }

    try {
        const saved = JSON.parse(localStorage.getItem(REMEMBER) || 'null');
        if (saved && Array.isArray(saved.types)) state.types = new Set(saved.types);
        if (saved && saved.projectId) state.savedProject = saved.projectId;
        if (saved && saved.tableFilters) state.savedFilters = saved.tableFilters;
    } catch { /* No storage: the defaults. */ }
    function remember() {
        try { localStorage.setItem(REMEMBER, JSON.stringify({ projectId: state.project && state.project.project_id, tableFilters: state.filters, types: [...state.types] })); } catch { /* Not kept. */ }
    }

    /* ---------------------------------------------------------------- small helpers */

    function el(tag, cls, content) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (Array.isArray(content)) node.append(...content.filter(Boolean));
        else if (content != null) node.textContent = content;
        return node;
    }
    const icon = (name) => el('i', `bi bi-${name}`);
    // A session type's icon from the old program, coloured by its family (AnnotateStart.typeIcon).
    const typeIco = (type, cls) => {
        const i = el('i', `type-ico${cls ? ` ${cls}` : ''}`);
        const t = A.typeIcon(type);
        if (t) { i.style.setProperty('--ico', `url("${t.src}")`); i.dataset.tone = t.tone; }
        i.setAttribute('aria-hidden', 'true');
        return i;
    };
    const typed = (type, text = A.typeName(type)) => [typeIco(type), document.createTextNode(` ${text}`)];
    const fmt = (n) => Number(n || 0).toLocaleString();
    const pill = (label, st, ico) => { const p = el('span', 'pill', [ico ? icon(ico) : el('i', 'dot'), ` ${label}`]); p.dataset.state = st; return p; };
    function say(text) { $('status').textContent = text || ''; }
    function warn(id, text) { $(id).hidden = !text; $(id).querySelector('span').textContent = text || ''; }

    const projectName = () => $('project').value.trim();
    const dive = () => $('dive').value.trim();
    const line = () => $('line').value.trim();
    const myName = () => (state.me && (state.me.name || state.me.username)) || '';
    const ready = () => Boolean(state.me && projectName() && dive() && line());

    function thumb(itemId) {
        if (!itemId) return el('div', 'video-thumb none', [icon('camera-video')]);
        const box = el('div', 'video-thumb');
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = `/api/v2/jellyfin/items/${encodeURIComponent(itemId)}/images/Primary`;
        img.addEventListener('error', () => box.replaceWith(el('div', 'video-thumb none', [icon('camera-video')])));
        box.append(img);
        return box;
    }

    const lengthOf = (seconds) => (Number.isFinite(seconds) ? A.lengthOf(seconds * 1e7) : '');
    const positionDive = () => state.dives.find((d) => String(d.diveNumber).trim() === dive()) || null;
    const transect = () => {
        const d = positionDive();
        return d ? (d.transects || []).find((t) => String(t.label).trim() === line()) || null : null;
    };

    function plan() {
        if (!ready()) return [];
        const sessions = state.project ? state.sessions : [];
        return A.startPlan({ sessions, dive: dive(), line: line(), userId: state.me.user_id, types: [...state.types] });
    }

    /* ---------------------------------------------------------------- the two tabs */

    function setMode(mode) {
        state.mode = mode;
        $('tabMine').classList.toggle('on', mode === 'mine');
        $('tabNew').classList.toggle('on', mode === 'new');
        $('tabMine').setAttribute('aria-selected', String(mode === 'mine'));
        $('tabNew').setAttribute('aria-selected', String(mode === 'new'));
        $('minePanel').hidden = mode !== 'mine';
        $('newPanel').hidden = mode !== 'new';
        if (mode === 'new') browseToLine();
        draw();
        record();
    }

    /* ---------------------------------------------------------------- sessions */

    // A row of another project's (All projects) reads that project's position data.
    function siteOf(row) {
        const other = row.projectId != null && !(state.project && state.project.project_id === row.projectId);
        const dives = other ? [] : state.dives;
        const d = dives.find((x) => String(x.diveNumber).trim() === row.dive);
        const t = d && (d.transects || []).find((x) => String(x.label).trim() === row.line);
        return (t && t.siteName) || '';
    }

    /* A list's options, keeping the chosen value even when nothing has it any more. */
    function fillSelect(select, first, choices, value) {
        const opts = [el('option', null, first), ...choices.map((c) => { const o = el('option', null, c.label); o.value = c.value; return o; })];
        opts[0].value = '';
        if (value && !choices.some((c) => c.value === value)) { const o = el('option', null, value); o.value = value; opts.push(o); }
        select.replaceChildren(...opts);
        select.value = value || '';
    }

    const button = (cls, ico, text, onClick, tip) => {
        const b = el('button', `btn sm${cls ? ` ${cls}` : ''}`, [icon(ico), ` ${text}`]);
        b.type = 'button';
        if (tip) b.title = tip;
        b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
        return b;
    };

    /* ---------------------------------------------------------------- the Sessions table */

    /*
     * A page at a time from the server (Isaac, 2026-12-30): the first page shows at once, and the
     * pages either side are read ahead -- four on, two back, as the Mosaic does -- so turning to
     * one shows it straight away.
     */
    const PAGE_SIZE = 50;
    const pageCache = new Map();          // `${filters}|${page}` -> rows
    const totals = new Map();             // filters -> { lines, sessions, everything }
    const sig = () => JSON.stringify(state.filters);
    const filtering = () => Object.values(state.filters).some((v) => v != null);
    let everything = null;
    const shown = () => totals.get(sig()) || null;
    const lastPage = () => Math.max(1, Math.ceil(((shown() && shown().lines) || 0) / PAGE_SIZE));
    let asking = 0;

    async function readPage() {
        const key = sig();
        const mine = ++asking;
        try {
            const answer = await api('/sessions/lines', { filters: state.filters, pages: [state.page], pageSize: PAGE_SIZE, includeTotal: true });
            if (mine !== asking || key !== sig()) return;
            totals.set(key, answer.total);
            everything = answer.total.everything;
            pageCache.set(`${key}|${state.page}`, answer.pages[state.page] || []);
            warn('pageError', '');
            drawMine();
            readAhead(key);
        } catch (error) {
            if (mine === asking) warn('pageError', `The sessions could not be read: ${error.message}`);
        }
    }
    function readAhead(key) {
        const p = state.page;
        const want = [p + 1, p + 2, p + 3, p + 4, p - 1, p - 2, 1, lastPage()]
            .filter((n, i, all) => n >= 1 && n <= lastPage() && all.indexOf(n) === i && !pageCache.has(`${key}|${n}`));
        if (!want.length) return;
        api('/sessions/lines', { filters: state.filters, pages: want, pageSize: PAGE_SIZE })
            .then((answer) => { for (const [n, rows] of Object.entries(answer.pages || {})) pageCache.set(`${key}|${n}`, rows); })
            .catch(() => { /* Read when turned to instead. */ });
    }
    function goToPage(n) {
        state.page = Math.min(lastPage(), Math.max(1, n));
        drawMine();
        record();
    }
    // The left and right arrow keys turn the pages, as in the Mosaic -- not while typing or choosing.
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || pop || state.mode !== 'mine' || state.lineView) return;
        if (e.target.closest && e.target.closest('input, select, textarea, [contenteditable]')) return;
        e.preventDefault();
        goToPage(state.page + (e.key === 'ArrowRight' ? 1 : -1));
    });
    // Sessions made or changed here: every page is read again.
    function forgetAll() { pageCache.clear(); totals.clear(); drawMine(); }

    /* A line opened from a row: its project is read for opening and upkeep, and the person's own ticked. */
    async function goToLine(row) {
        const project = state.projects.find((p) => p.project_id === row.projectId) || null;
        if (project && project !== state.project) await useProject(project);
        state.lineView = { projectId: row.projectId, dive: row.dive, line: row.line };
        state.lineRow = row;
        state.managing = null;
        state.confirmDelete = null;
        state.ticked = new Set(row.sessions.filter((s) => s.user_id === state.me.user_id).map((s) => s.session_id));
        drawMine();
        record();
    }
    function backToLines() {
        state.lineView = null;
        state.lineRow = null;
        state.managing = null;
        drawMine();
        record();
    }
    // A line returned to by Back or a reload: read again, with every session on it if the filters hide them all.
    async function readLine() {
        const v = state.lineView;
        let answer = await api('/sessions/lines', { filters: state.filters, line: v }).catch(() => null);
        let row = answer && answer.pages[1] && answer.pages[1][0];
        if (!row) { answer = await api('/sessions/lines', { line: v }).catch(() => null); row = answer && answer.pages[1] && answer.pages[1][0]; }
        if (state.lineView !== v) return;
        state.lineRow = row || null;
        if (!row) state.lineView = null;
        drawMine();
    }

    /*
     * The Back button undoes the last change to the Sessions list (Isaac, 2026-12-30): leaving the
     * page by accident was the trouble. Each change is a step of the browser's history, except that
     * several ticks in one column's filter in a row are one step.
     */
    let restoring = false;
    let changing = null;
    const viewState = () => ({ tab: state.mode, filters: state.filters, page: state.page, line: state.lineView });
    function record(column = null) {
        if (restoring || !state.me) return;
        const now = viewState();
        if (JSON.stringify(history.state) === JSON.stringify(now)) return;
        if (column && column === changing) history.replaceState(now, '');
        else history.pushState(now, '');
        changing = column;
        remember();
    }
    async function restore(view) {
        if (!view || !view.filters) return;
        restoring = true;
        changing = null;
        closeFilter();
        try {
            state.filters = { ...A.NO_FILTERS, ...view.filters };
            state.page = view.page || 1;
            state.lineView = view.line || null;
            state.lineRow = null;
            state.managing = null;
            if (state.lineView) {
                const project = state.projects.find((p) => p.project_id === state.lineView.projectId) || null;
                if (project && project !== state.project) await useProject(project);
                readLine();
            }
            setMode(view.tab === 'new' ? 'new' : 'mine');
        } finally {
            restoring = false;
        }
    }
    window.addEventListener('popstate', (e) => { restore(e.state); });

    /*
     * A column header's filter: the column's values from the server, each with its count of
     * sessions, to tick one, several or all of -- and a box to type in to find a value among many.
     */
    let pop = null;
    function closeFilter() { if (pop) { pop.box.remove(); pop = null; } }
    document.addEventListener('mousedown', (e) => { if (pop && !pop.box.contains(e.target) && !e.target.closest('.hf')) closeFilter(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeFilter(); });
    window.addEventListener('resize', closeFilter);

    const COLUMN_TIPS = {
        projects: 'Show the lines of one, several or all projects', dives: 'Show one, several or all dives',
        lines: 'Show one, several or all line numbers', sites: 'Show the lines at one, several or all sites',
        types: 'Show one, several or all session types', people: 'Show the sessions of one, several or all processors',
        dates: 'Show the sessions last worked on one, several or all days',
    };
    function filterHead(key, label, cls, line = null) {
        const chosen = state.filters[key];
        const b = el('button', 'hf', [label, chosen ? el('span', 'hf-n', ` ${fmt(chosen.length)}`) : null, icon(chosen ? 'funnel-fill' : 'funnel')]);
        b.type = 'button';
        b.title = `${COLUMN_TIPS[key]}. ${chosen ? `${fmt(chosen.length)} chosen.` : 'All shown.'}`;
        b.addEventListener('click', (e) => { e.stopPropagation(); if (pop && pop.key === key) closeFilter(); else openFilter(key, label, b, line); });
        return el('th', `${cls || ''}${chosen ? ' filtered' : ''}`.trim(), [b]);
    }
    function openFilter(key, label, anchor, line) {
        closeFilter();
        const box = el('div', 'hf-pop');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', `Filter ${label}`);
        const find = el('input', 'inp');
        find.type = 'search';
        find.placeholder = 'Type to find';
        find.title = 'Type part of a value to find it in the list';
        const list = el('div', 'hf-list', [el('p', 'hf-note', 'Reading…')]);
        const clear = button('', 'x-lg', 'Clear', () => { state.filters = { ...state.filters, [key]: null }; changed(); }, `Show every ${label.toLowerCase()} again`);
        box.append(find, list, el('div', 'hf-foot', [clear]));
        document.body.append(box);
        const at = anchor.getBoundingClientRect();
        box.style.left = `${Math.max(8, Math.min(at.left, innerWidth - box.offsetWidth - 8))}px`;
        box.style.top = `${at.bottom + 4}px`;
        const me = { key, box, options: null };
        pop = me;
        const labelOf = (o) => (key === 'types' ? A.typeName(o.value) : o.label);
        function changed() { state.page = 1; drawMine(); record(key); fill(); }
        function fill() {
            if (!me.options) return;
            const options = me.options;
            const all = options.map((o) => o.value);
            const text = find.value.trim().toLowerCase();
            const shown = text ? options.filter((o) => (labelOf(o) || 'none').toLowerCase().includes(text)) : options;
            const chosen = state.filters[key];
            const has = (v) => chosen == null || chosen.includes(v);
            const every = el('label', 'check hf-all');
            const everyBox = document.createElement('input');
            everyBox.type = 'checkbox';
            // With text typed, ticked means only what was found is kept -- not merely that it is included.
            everyBox.checked = shown.length > 0 && (text ? chosen != null : true) && shown.every((o) => has(o.value));
            everyBox.addEventListener('change', () => {
                let next;
                if (!text) next = everyBox.checked ? null : [];
                else if (everyBox.checked) next = shown.map((o) => o.value);
                else next = (chosen == null ? all : chosen).filter((v) => !shown.some((o) => o.value === v));
                state.filters = { ...state.filters, [key]: next };
                changed();
            });
            every.append(everyBox, el('span', null, text ? `All ${fmt(shown.length)} found` : 'All'));
            every.title = text ? 'Show only the values found, or untick to leave them out' : `Tick for every ${label.toLowerCase()}, untick for none`;
            const CAP = 300;
            const rows = shown.slice(0, CAP).map((o) => {
                const row = el('label', 'check');
                const tick = document.createElement('input');
                tick.type = 'checkbox';
                tick.checked = has(o.value);
                tick.addEventListener('change', () => { state.filters = { ...state.filters, [key]: A.tickValue(chosen, o.value, tick.checked, all) }; changed(); });
                row.append(tick, el('span', o.value ? null : 'muted', labelOf(o) || 'None'), el('small', null, fmt(o.count)));
                row.title = `${labelOf(o) || 'None'}: ${fmt(o.count)} ${o.count === 1 ? 'session' : 'sessions'}`;
                return row;
            });
            const note = shown.length > CAP ? el('p', 'hf-note', `${fmt(CAP)} of ${fmt(shown.length)} shown. Type to find the others.`) : !shown.length ? el('p', 'hf-note', 'Nothing found') : null;
            list.replaceChildren(every, ...rows, note || '');
        }
        // The values under the other columns' filters: they do not change while this one is ticked.
        api('/sessions/lines/options', { column: key, filters: state.filters, line })
            .then((options) => { if (pop !== me) return; me.options = Array.isArray(options) ? options : []; fill(); })
            .catch((error) => { if (pop === me) list.replaceChildren(el('p', 'hf-note', `Could not read the values: ${error.message}`)); });
        find.addEventListener('input', fill);
        find.focus();
    }

    /* The lines, or one line's sessions. */
    function drawMine() {
        $('clearFilters').hidden = !filtering();
        $('mineCount').textContent = everything != null ? `(${fmt(everything)})` : '';
        if (!state.me) return;
        if (state.lineView) {
            if (!state.lineRow) { $('mineRows').replaceChildren(el('tr', null, [el('td', 'empty', 'Reading…')])); return; }
            $('mineLines').textContent = `(${fmt(state.lineRow.sessions.length)} ${state.lineRow.sessions.length === 1 ? 'session' : 'sessions'})`;
            $('pager').hidden = true;
            drawLine(state.lineRow);
            return;
        }
        const rows = pageCache.get(`${sig()}|${state.page}`);
        if (!rows || !shown()) readPage();
        const t = shown();
        $('mineLines').textContent = t ? `(${fmt(t.sessions)} ${t.sessions === 1 ? 'session' : 'sessions'} on ${fmt(t.lines)} ${t.lines === 1 ? 'line' : 'lines'})` : '';
        drawLines(rows || null);
        drawPager();
    }

    /* Page numbers: the first and last, and two either side of this one. */
    function drawPager() {
        const last = lastPage();
        const p = state.page;
        $('pager').hidden = last <= 1;
        const nums = [...new Set([1, p - 2, p - 1, p, p + 1, p + 2, last])].filter((n) => n >= 1 && n <= last).sort((a, b) => a - b);
        const out = [];
        const go = (n, content, tip, disabled) => {
            const b = el('button', null, content);
            b.type = 'button';
            b.title = tip;
            b.disabled = disabled;
            if (n === p && typeof content === 'string') b.setAttribute('aria-current', 'page');
            b.addEventListener('click', () => goToPage(n));
            return b;
        };
        out.push(go(p - 1, [icon('chevron-left')], 'The page before', p <= 1));
        nums.forEach((n, i) => {
            if (i && n - nums[i - 1] > 1) out.push(el('span', 'gap', '…'));
            if (n !== p) { out.push(go(n, String(n), `Page ${n}`, false)); return; }
            // This page's number is a box to type another into, as in the Mosaic.
            const box = el('input', 'inp pg');
            box.value = String(p);
            box.id = 'pageInput';
            box.inputMode = 'numeric';
            box.title = `Type a page number from 1 to ${fmt(last)} and press Enter. The arrow keys turn the pages.`;
            box.setAttribute('aria-label', 'Page');
            box.addEventListener('change', () => { const n2 = Number(box.value); if (Number.isInteger(n2)) goToPage(n2); else box.value = String(p); });
            out.push(box);
        });
        out.push(go(p + 1, [icon('chevron-right')], 'The next page', p >= last));
        const from = (p - 1) * PAGE_SIZE + 1;
        const to = Math.min(p * PAGE_SIZE, (shown() && shown().lines) || 0);
        $('pager').replaceChildren(el('span', 'grow', shown() && shown().lines ? `Lines ${fmt(from)}–${fmt(to)} of ${fmt(shown().lines)}` : ''), el('div', 'pager', out));
    }

    /* The lines: one row each, every processor's sessions on it. A row opens the line. */
    function drawLines(rows) {
        $('lineBar').hidden = true;
        $('mineHead').replaceChildren(el('tr', null, [
            filterHead('projects', 'Project', 'proj'), filterHead('dives', 'Dive'), filterHead('lines', 'Line'), filterHead('sites', 'Site', 'site'),
            filterHead('types', 'Sessions'), filterHead('people', 'Processors', 'who'), filterHead('dates', 'Last worked', 'last'), el('th')]));
        const out = (rows || []).map((r) => {
            const mine = r.sessions.filter((s) => s.user_id === state.me.user_id);
            const go = mine.length
                ? button('primary', 'play-fill', 'Open yours', () => openYours(r, mine), 'Open your sessions on this line in the video, species picker, data screen and dive map')
                : button('', 'chevron-right', 'View', () => goToLine(r), 'See each session on this line');
            const tr = el('tr', 'pick', [
                el('td', 'proj', r.project), el('td', null, r.dive), el('td', null, r.line), el('td', 'site', r.site),
                el('td', 'wrap', r.sessions.map((s) => {
                    const tag = el('span', 'tag', typed(s.type, `${A.typeName(s.type)} · ${fmt(s.observationCount)}`));
                    tag.title = `${A.typeName(s.type)} session ${s.session_id} by ${A.personOf(s)}: ${fmt(s.observationCount)} records`;
                    return tag;
                })),
                el('td', 'who wrap', r.people.length > 3 ? `${r.people.slice(0, 2).join(', ')} and ${r.people.length - 2} more` : r.people.join(', ')), el('td', 'last', r.last.slice(0, 10)), el('td', 'go', [go]),
            ]);
            tr.title = 'See each session on this line';
            tr.addEventListener('click', () => goToLine(r));
            return tr;
        });
        if (!out.length) {
            const td = el('td', 'empty', !rows ? 'Reading…' : filtering() ? 'Nothing matches the filters' : 'No sessions yet');
            td.colSpan = 8;
            out.push(el('tr', null, [td]));
        }
        $('mineRows').replaceChildren(...out);
        $('mineRows').parentElement.parentElement.scrollTop = 0;
    }

    /* One line: each session on it, ticked to open; the person's own can be managed. */
    function drawLine(r) {
        const key = `${r.dive}\u0000${r.line}`;
        const mine = r.sessions.filter((s) => s.user_id === state.me.user_id);
        const ticked = r.sessions.filter((s) => state.ticked.has(s.session_id));
        const open = button('primary', 'play-fill', ticked.length ? `Open ${ticked.length} ${ticked.length === 1 ? 'session' : 'sessions'}` : 'Open', () => openLine({ ...r, sessions: ticked }), 'Open the ticked sessions in the video, species picker, data screen and dive map');
        open.disabled = !ticked.length;
        open.id = 'openTicked';
        const bar = [button('', 'arrow-left', 'All lines', backToLines, 'Back to the list of lines'),
            el('span', 'grow', [r.project, `Dive ${r.dive}`, `Line ${r.line}`, r.site].filter(Boolean).join(' · ')),
            button('', 'plus-circle', 'Add session types', () => addToLine(r.dive, r.line), 'Start more session types on this line')];
        if (mine.length) {
            const manage = button(state.managing === key ? 'on' : '', 'gear', 'Manage yours', () => { state.managing = state.managing === key ? null : key; state.confirmDelete = null; drawMine(); }, 'Change the dive, line or timecode rate of your sessions on this line, or delete one');
            manage.setAttribute('aria-expanded', String(state.managing === key));
            bar.push(manage);
        }
        bar.push(open);
        $('lineBar').replaceChildren(...bar);
        $('lineBar').hidden = false;
        // The header filters here choose among this line's sessions.
        const one = { projectId: r.projectId, dive: r.dive, line: r.line };
        const th = (cls, text, tip) => { const c = el('th', cls, text); c.title = tip; return c; };
        $('mineHead').replaceChildren(el('tr', null, [th('tick', '', 'Tick the sessions to open'), filterHead('types', 'Type', null, one),
            filterHead('people', 'Processor', null, one), th(null, 'Records', 'How many records the session has'),
            filterHead('dates', 'Last worked', 'last', one), th(null, 'Session', 'The session number')]));
        const out = r.sessions.map((s) => {
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'checkbox';
            box.checked = state.ticked.has(s.session_id);
            box.setAttribute('aria-label', `Open session ${s.session_id}`);
            box.title = 'Tick to open this session with the others ticked';
            const flip = () => { if (state.ticked.has(s.session_id)) state.ticked.delete(s.session_id); else state.ticked.add(s.session_id); drawMine(); };
            box.addEventListener('click', (e) => { e.stopPropagation(); flip(); });
            const tr = el('tr', `pick${box.checked ? ' sel' : ''}`, [el('td', 'tick', [box]), el('td', null, typed(s.type)),
                el('td', null, [A.personOf(s), s.user_id === state.me.user_id ? el('span', 'tag', 'You') : null].filter(Boolean)),
                el('td', null, fmt(s.observationCount)), el('td', 'last', A.lastWorked(s)), el('td', 'muted', String(s.session_id))]);
            tr.dataset.session = String(s.session_id);
            tr.title = 'Click to tick or untick this session';
            tr.addEventListener('click', flip);
            return tr;
        });
        if (state.managing === key && mine.length) out.push(upkeepRow({ ...r, sessions: mine }));
        $('mineRows').replaceChildren(...out);
    }

    /*
     * Session upkeep, as the old program's session corrections and Delete Session (#418): the
     * line's dive and line for all of the person's sessions on it, each session's timecode rate --
     * set only while it has no records, as before -- and a delete that asks twice and says how many
     * records go with it.
     */
    function upkeepRow(r) {
        const dive = el('input', 'inp'); dive.value = r.dive; dive.setAttribute('aria-label', 'Dive');
        const line = el('input', 'inp'); line.value = r.line; line.setAttribute('aria-label', 'Line');
        const saveLine = el('button', 'btn sm', [icon('check2'), ' Save dive and line']);
        saveLine.type = 'button';
        saveLine.addEventListener('click', async () => {
            const d = dive.value.trim();
            const l = line.value.trim();
            if (!d || !l) { warn('pageError', 'A session needs a dive and a line'); return; }
            try {
                for (const s of r.sessions) await api('/session', { session: { session_id: s.session_id, dive: d, line: l, lineId: A.lineIdOf(d, l) } }, 'PUT');
                state.managing = `${d}\u0000${l}`;
                if (state.lineView) state.lineView = { ...state.lineView, dive: d, line: l };
                warn('pageError', '');
                await useProject(state.project, { fromMine: true });
            } catch (error) { warn('pageError', `The dive and line were not changed: ${error.message}`); }
        });
        const rows = r.sessions.map((s) => {
            const rate = el('select', 'sel');
            for (const [v, label] of [['25', '25 fps'], ['29.97DF', '29.97 drop-frame']]) { const o = el('option', null, label); o.value = v; o.selected = (s.timecode_rate || '25') === v; rate.append(o); }
            rate.disabled = Number(s.observationCount) > 0;
            rate.title = rate.disabled ? 'Set only while the session has no records, as before' : 'How the timecode burned into the video counts frames';
            rate.setAttribute('aria-label', `Timecode rate of session ${s.session_id}`);
            rate.addEventListener('change', async () => {
                try { await api('/session', { session: { session_id: s.session_id, timecode_rate: rate.value } }, 'PUT'); s.timecode_rate = rate.value; warn('pageError', ''); }
                catch (error) { warn('pageError', `The timecode rate was not changed: ${error.message}`); }
            });
            const asked = state.confirmDelete === s.session_id;
            const del = el('button', `btn sm${asked ? ' danger' : ''}`, [icon('trash'), asked ? ` Delete session ${s.session_id} and its ${fmt(s.observationCount)} records?` : ' Delete']);
            del.type = 'button';
            del.addEventListener('click', async () => {
                if (!asked) { state.confirmDelete = s.session_id; drawMine(); return; }
                state.confirmDelete = null;
                try { await fetch(`/api/v2/session/${s.session_id}`, { method: 'DELETE', credentials: 'same-origin' }).then((x) => { if (!x.ok) throw new Error(`the server answered ${x.status}`); }); warn('pageError', ''); }
                catch (error) { warn('pageError', `Session ${s.session_id} was not deleted: ${error.message}`); }
                await useProject(state.project, { fromMine: true });
            });
            return el('div', 'upkeep-session', [el('b', null, A.typeName(s.type)), el('span', 'muted', `Session ${s.session_id} · ${fmt(s.observationCount)} records`), rate, del]);
        });
        const td = el('td', 'upkeep', [
            el('div', 'upkeep-line', [el('span', 'lab', 'Dive'), dive, el('span', 'lab', 'Line'), line, saveLine]),
            ...rows,
        ]);
        td.colSpan = 6;
        return el('tr', 'upkeep-row', [td]);
    }

    /* Open a line of the person's: its sessions, on the video they used most, at the line's start
       when the position data knows it. With no video recorded yet, New session takes it from there. */
    // From All projects the line's project is read first: opening needs its dives and video folder.
    async function openYours(row, mine) {
        const project = state.projects.find((p) => p.project_id === row.projectId) || null;
        if (project && project !== state.project) await useProject(project);
        openLine({ ...row, sessions: mine });
    }

    async function openLine(row) {
        setDive(row.dive);
        setLine(row.line);
        state.types = new Set(row.sessions.map((s) => s.type));
        const name = A.videosOf(row.sessions)[0];
        if (!name) { state.video = null; setMode('new'); findLineVideo(); return; }
        let moment = 0;
        const t = transect();
        if (t) {
            const found = await videoAt(t).catch(() => null);
            if (found && found.videoSource === name) moment = found.momentS;
        }
        const d = state.dives.find((x) => String(x.diveNumber).trim() === row.dive);
        state.opened = { videoSource: name, sessionIds: row.sessions.map((s) => s.session_id), moment, diveId: d ? d.id : null, projectId: state.project.project_id };
        openVideo();
    }

    /* ---------------------------------------------------------------- new session: the line */

    function fillProjects() {
        $('projectList').replaceChildren(...state.projects.map((p) => { const o = document.createElement('option'); o.value = String(p.name).trim(); return o; }));
    }

    /*
     * Dive and line are lists (Isaac, 2026-12-30): what the position data and the project's
     * sessions already name, then "New dive" / "New line", which opens a box to type one. The
     * box underneath holds the value either way, so everything else reads it as before.
     */
    const NEW = '\u0000new';
    function fillChooser(select, box, first, choices, addLabel) {
        const value = box.value.trim();
        const known = choices.some((c) => c.value === value);
        const typing = !box.hidden || (value && !known);
        const opts = [el('option', null, first), ...choices.map((c) => { const o = el('option', null, c.label); o.value = c.value; return o; }), el('option', null, addLabel)];
        opts[0].value = '';
        opts[opts.length - 1].value = NEW;
        select.replaceChildren(...opts);
        select.value = typing && !known ? NEW : value;
        box.hidden = !(typing && !known);
    }
    function fillDives() {
        fillChooser($('diveSel'), $('dive'), state.project || state.typedNew ? 'Choose a dive' : 'Choose a project first', A.diveChoices(state.dives, state.sessions), '+ New dive');
    }
    function fillLines() {
        fillChooser($('lineSel'), $('line'), dive() ? 'Choose a line' : 'Choose a dive first', dive() ? A.lineChoices(positionDive(), state.sessions, dive()) : [], '+ New line');
        $('lineSel').disabled = !dive();
    }
    function setDive(value) { $('dive').value = value; $('dive').hidden = true; fillDives(); }
    function setLine(value) { $('line').value = value; $('line').hidden = true; fillLines(); }
    // A list choice writes into the box and lets the box's own handlers do the rest.
    function chosen(select, box) {
        if (select.value === NEW) { box.value = ''; box.hidden = false; box.focus(); }
        else { box.value = select.value; box.hidden = true; }
        box.dispatchEvent(new Event('change'));
    }

    /*
     * Sessions already on the line chosen, whoever made them: the line may be partly done. Each is
     * ticked to be shown in the video and on the dive map while working (Isaac, 2026-12-30) --
     * shown, never written to. One being resumed is always shown, so its box is ticked and fixed.
     */
    function drawLineSessions() {
        const on = state.project && dive() && line() ? A.sessionsOnLine(state.sessions, dive(), line()) : [];
        for (const id of state.shown) if (!on.some((s) => s.session_id === id)) state.shown.delete(id);
        const resumed = new Set(plan().filter((p) => p.resume).map((p) => p.resume.session_id));
        $('lineSessions').hidden = !on.length;
        const title = el('h3', null, `Already on this line (${on.length})`);
        title.title = 'Tick the sessions to show alongside yours in the video and on the dive map. They are shown, not changed.';
        $('lineSessions').replaceChildren(title, ...on.map((s) => {
            const fixed = resumed.has(s.session_id);
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'checkbox';
            box.checked = fixed || state.shown.has(s.session_id);
            box.disabled = fixed;
            box.dataset.session = String(s.session_id);
            box.addEventListener('change', () => { if (box.checked) state.shown.add(s.session_id); else state.shown.delete(s.session_id); });
            const row = el('label', `row${fixed ? ' locked' : ''}`, [box, el('b', null, typed(s.type)),
                el('span', null, s.user_id === state.me.user_id ? `${A.personOf(s)} (you)` : A.personOf(s)),
                el('small', null, [`${fmt(s.observationCount)} records`, `last worked ${A.lastWorked(s)}`, fixed ? 'resumed when you start' : ''].filter(Boolean).join(' · '))]);
            row.title = fixed ? 'You are resuming this session, so it is always shown'
                : 'Tick to show this session\'s records in the video and on the dive map while you work';
            return row;
        }));
    }

    function drawFacts() {
        const d = positionDive();
        const t = transect();
        const facts = [];
        if (state.typedNew && projectName()) facts.push(pill('A new project, made when you start', 'issues', 'plus-circle'));
        if (t) {
            facts.push(el('span', 'tag', t.siteName || 'Line'));
            if (t.designation) facts.push(el('span', 'tag', t.designation));
            facts.push(el('span', 'tag', `Starts ${String(t.startUtc).slice(11, 19)} UTC`));
        } else if (d && dive() && line()) {
            facts.push(el('span', 'tag', 'Not a line in the position data'));
        }
        $('lineFacts').replaceChildren(...facts);
        $('projectNew').hidden = !(state.typedNew && projectName());
        drawLineSessions();
    }

    /* A project typed or picked: both tabs follow it, and its sessions, dives and video folder load. */
    async function useProject(project, { fromMine = false } = {}) {
        if (project === state.project && !fromMine) return;
        if (fromMine) forgetAll();
        if (project !== state.project) state.managing = null;
        state.project = project;
        state.sessions = [];
        state.dives = [];
        if (project) {
            $('project').value = String(project.name).trim();
        }
        remember();
        draw();
        if (!project) return;
        try {
            const [sessions, dives] = await Promise.all([
                api(`/sessions/project/${project.project_id}`),
                api(`/position/projects/${project.project_id}/dives`).catch(() => []),
            ]);
            if (state.project !== project) return;
            state.sessions = Array.isArray(sessions) ? sessions : [];
            state.dives = Array.isArray(dives) ? dives : [];
            warn('pageError', '');
        } catch (error) {
            warn('pageError', `This project's sessions could not be read: ${error.message}`);
        }
        fillDives();
        fillLines();
        if (state.mode === 'new') browseToLine();
        draw();
    }

    function projectTyped() {
        const found = A.projectByName(state.projects, projectName());
        state.typedNew = Boolean(projectName()) && !found;
        if (found) { if (found !== state.project) state.video = null; useProject(found); return; }
        // A project MARP does not have yet: nothing of the last one's carries over, and the video
        // browser goes back to the libraries to pick from.
        const had = state.project;
        state.project = null; state.sessions = []; state.dives = [];
        if (had) { state.video = null; browse([]); }
        fillDives(); fillLines(); draw();
    }

    /* ---------------------------------------------------------------- new session: the video */

    async function videoAt(t) {
        const d = positionDive();
        const second = A.secondOf(t.startUtc);
        if (!d || second == null) return null;
        const answer = await api(`/positional/dives/${d.id}/video?second=${second}`);
        return (answer && answer.videos && answer.videos[0]) || null;
    }

    /* The line's recording, found from the position data when it can be: the file covering the
       line's first second, opened at that second. */
    let finding = 0;
    async function findLineVideo() {
        const mine = ++finding;
        const t = transect();
        if (!t) return;
        try {
            const v = await videoAt(t);
            if (mine !== finding || !v) return;
            state.video = { name: v.videoSource, itemId: v.jellyfinItemId, moment: v.momentS, length: v.lengthS, why: `Line ${line()} starts ${A.lengthOf(v.momentS * 1e7)} in` };
            draw();
        } catch { /* The browser is still there to pick it in. */ }
    }

    async function children(id) {
        const answer = await api(`/jellyfin/items/${encodeURIComponent(id)}/children`);
        return (answer && answer.items) || [];
    }

    /* Go somewhere in the video server and show it. */
    async function browse(trail) {
        const mine = ++state.browsing;
        state.trail = trail;
        state.items = null;
        drawBrowser();
        try {
            if (!trail.length) {
                if (!state.libraries) state.libraries = ((await api('/jellyfin/libraries')) || {}).items || [];
                state.items = state.libraries.map((l) => ({ ...l, isFolder: true }));
            } else {
                state.items = await children(trail[trail.length - 1].id);
            }
        } catch (error) {
            state.items = [];
            warn('error', `The video server could not be read: ${error.message}`);
        }
        if (mine === state.browsing) drawBrowser();
    }

    /* Open the browser at the project's dive folder, or as near to it as the names allow. */
    async function browseToLine() {
        try {
            if (!state.libraries) state.libraries = ((await api('/jellyfin/libraries')) || {}).items || [];
        } catch { browse([]); return; }
        const library = A.libraryFor(state.libraries, projectName());
        if (!library) { browse([]); return; }
        const trail = [{ id: library.id, name: library.name }];
        if (dive()) {
            const folders = await children(library.id).catch(() => []);
            const folder = A.diveFolderFor(folders, dive());
            if (folder) trail.push({ id: folder.id, name: folder.name });
        }
        const same = trail.length === state.trail.length && trail.every((t, i) => t.id === state.trail[i].id);
        if (!same) browse(trail);
    }

    function drawBrowser() {
        const crumbs = [{ id: null, name: 'Video server' }, ...state.trail];
        $('crumbs').replaceChildren(...crumbs.flatMap((c, i) => {
            const b = el('button', null, c.name);
            b.type = 'button';
            if (i === crumbs.length - 1) { b.setAttribute('aria-current', 'location'); b.title = 'The folder shown below'; }
            else { b.addEventListener('click', () => browse(state.trail.slice(0, i))); b.title = `Go back to ${c.name}`; }
            return i ? [icon('chevron-right'), b] : [icon('hdd-network'), b];
        }));
        if (state.items === null) { $('browse').replaceChildren(el('p', 'browse-note', 'Reading…')); return; }
        const folders = state.items.filter((i) => i.isFolder);
        const videos = state.items.filter(A.isVideo);
        const out = [
            ...folders.map((f) => {
                const b = el('button', 'folder', [icon('folder2'), el('b', null, f.name), f.childCount != null ? el('small', null, String(f.childCount)) : null]);
                b.type = 'button';
                b.title = `Open the folder ${f.name}`;
                b.addEventListener('click', () => browse([...state.trail, { id: f.id, name: f.name }]));
                return b;
            }),
            ...videos.map((v) => {
                const name = A.recordingName(v);
                const chosen = state.video && state.video.name === name;
                const card = el('button', 'vcard', [thumb(v.id), el('b', null, name), el('div', 'facts', [
                    A.recordedAt(name) ? el('span', 'tag', A.recordedAt(name)) : null,
                    v.runtimeTicks ? el('span', 'tag', A.lengthOf(v.runtimeTicks)) : null,
                    chosen ? pill('Chosen', 'ready', 'check2') : null,
                ])]);
                card.type = 'button';
                card.dataset.name = name;
                card.title = `Use ${name} as this line's recording`;
                card.setAttribute('aria-pressed', String(Boolean(chosen)));
                card.addEventListener('click', () => {
                    const auto = state.video && state.video.name === name && state.video.moment;
                    state.video = { name, itemId: v.id, moment: auto ? state.video.moment : 0, length: v.runtimeTicks / 1e7, why: auto ? state.video.why : 'Chosen in the video server' };
                    draw();
                });
                return card;
            }),
        ];
        $('browse').replaceChildren(...(out.length ? out : [el('p', 'browse-note', 'Nothing here')]));
    }

    /* ---------------------------------------------------------------- new session: types and review */

    function listNote(t) {
        if (!t.list) return el('small', 'none', 'No species list');
        if (t.part) return el('small', null, 'Part of the Habitat list');
        const count = state.lists.get(t.list);
        return el('small', null, count == null ? `${t.list} list` : `${fmt(count)} species`);
    }

    function toggleType(type) {
        if (state.types.has(type)) state.types.delete(type); else state.types.add(type);
        remember();
        draw();
    }

    /* Built once and updated in place: rebuilt on every change, a tile pressed just after typing
       a line was replaced under the pointer by the redraw the typing caused, and the press lost. */
    function drawTypes() {
        $('typeCount').textContent = state.types.size ? `(${state.types.size})` : '';
        // Retired types are not offered for new sessions; their old sessions still open.
        const offered = A.SESSION_TYPES.filter((t) => !t.retired);
        const rest = offered.filter((t) => t.group !== 'Survey');
        if (!$('survey').children.length) {
            $('survey').append(...offered.filter((t) => t.group === 'Survey').map((t) => {
                const tile = el('button', 'type-tile', [typeIco(t.type, 'big'), el('b', null, t.label), listNote(t)]);
                tile.type = 'button';
                tile.dataset.type = t.type;
                tile.title = `Tick to make a ${t.label} session on this line, or untick to leave it out`;
                tile.addEventListener('click', () => toggleType(t.type));
                return tile;
            }));
            $('moreGrid').append(...A.TYPE_GROUPS.filter((g) => g !== 'Survey' && rest.some((t) => t.group === g)).flatMap((g) => [el('h3', null, g), ...rest.filter((t) => t.group === g).map((t) => {
                const row = el('label', 'check');
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.dataset.type = t.type;
                row.title = `Tick to make a ${t.label} session on this line`;
                box.addEventListener('change', () => toggleType(t.type));
                row.append(box, typeIco(t.type), el('span', null, t.label), listNote(t));
                return row;
            })]));
        }
        for (const tile of $('survey').children) tile.setAttribute('aria-pressed', String(state.types.has(tile.dataset.type)));
        for (const box of $('moreGrid').querySelectorAll('input')) box.checked = state.types.has(box.dataset.type);
        const on = rest.filter((t) => state.types.has(t.type)).length;
        $('moreCount').textContent = on ? `(${on} chosen)` : `(${rest.length})`;
        if (on) $('moreTypes').open = true;
    }

    /* The species counts arrive after the tiles are built: write them in. */
    function relabelTypes() {
        const notes = new Map(A.SESSION_TYPES.map((t) => [t.type, listNote(t)]));
        for (const node of document.querySelectorAll('#survey [data-type], #moreGrid input[data-type]')) {
            const holder = node.tagName === 'INPUT' ? node.parentElement : node;
            holder.querySelector('small').replaceWith(notes.get(node.dataset.type));
        }
    }

    function drawReview(steps) {
        const set = (id, value, empty) => { $(id).textContent = value || empty; $(id).classList.toggle('empty', !value); };
        set('revProject', projectName() && (state.typedNew ? `${projectName()} (new)` : projectName()), 'Not chosen');
        set('revDive', dive(), '—');
        set('revLine', line(), '—');
        $('reviewSub').textContent = myName();
        const v = state.video;
        $('revVideo').hidden = !v;
        if (v) {
            $('revVideo').replaceChildren(thumb(v.itemId), el('div', null, [el('b', null, v.name),
                el('span', null, [v.why, lengthOf(v.length)].filter(Boolean).join(' · '))]));
        }
        $('revSessions').replaceChildren(...(steps.length ? steps.map(({ type, resume }, i) => el('div', 'review-row', [
            el('span', 'group-number', String(i + 1)),
            el('span', null, [el('b', null, typed(type)),
                el('small', null, resume ? `Session ${resume.session_id} · ${fmt(resume.observationCount)} observations` : 'A new session')]),
            pill(resume ? 'Resume' : 'New', resume ? 'done' : 'queued'),
        ])) : [el('p', 'review-empty', ready() ? 'Choose at least one session type' : 'Choose a project, dive and line')]));
        $('start').disabled = !(steps.length && v);
        $('start').replaceChildren(icon('play-fill'), document.createTextNode(steps.length ? ` Start ${steps.length} session${steps.length === 1 ? '' : 's'}` : ' Start'));
        $('videoSub').textContent = v && v.moment ? 'Found from the position data' : 'The recording of this line';
    }

    function draw() {
        drawMine();
        drawFacts();
        drawTypes();
        markVideos();
        drawReview(plan());
    }

    /* Which card is the chosen recording, without redrawing the cards (and reloading their pictures). */
    function markVideos() {
        for (const card of $('browse').querySelectorAll('.vcard')) {
            const chosen = Boolean(state.video && state.video.name === card.dataset.name);
            card.setAttribute('aria-pressed', String(chosen));
            const facts = card.querySelector('.facts');
            const had = facts.querySelector('.pill');
            if (chosen && !had) facts.append(pill('Chosen', 'ready', 'check2'));
            if (!chosen && had) had.remove();
        }
    }

    /* ---------------------------------------------------------------- start */

    /* The four windows -- video, species picker, data screen and, where the position data has the
       dive, the Dive map -- each opened where the person last left it (#418). What they are opened
       on is kept so the rail's links and the picker can find it again. Chrome may ask once to allow
       MARP to open several windows, and once to place them on other screens. */
    const W = window.AnnotateWindows;
    const places = {};
    async function readPlaces() {
        await Promise.all(Object.entries(W.WINDOWS).map(async ([which, w]) => {
            const answer = await api(`/me/preferences/${w.key}`).catch(() => null);
            places[which] = answer ? answer.value : null;
        }));
    }
    // A window moved says where it went, so the next session opens there; and on coming back to
    // this page, read again, for a window moved on another computer.
    if (typeof BroadcastChannel !== 'undefined') {
        new BroadcastChannel('marp-work-places').addEventListener('message', (e) => {
            const m = e.data;
            if (m && m.type === 'place' && W.WINDOWS[m.which] && W.placeOf(m.place)) places[m.which] = m.place;
        });
    }
    window.addEventListener('focus', () => { if (state.me) readPlaces(); });

    /*
     * The screens there are, for checking a saved place still lands on one. Every screen once MARP
     * may place windows on them (Chrome asks once); only this one before that, which is also
     * where Chrome would keep the windows anyway.
     */
    let screenDetails = null;
    async function readScreens() {
        try {
            const p = navigator.permissions && await navigator.permissions.query({ name: 'window-management' });
            if (p && p.state === 'granted' && window.getScreenDetails) screenDetails = await window.getScreenDetails();
        } catch { /* Not offered: this screen only. */ }
    }
    const asRect = (sc) => ({ left: sc.availLeft ?? 0, top: sc.availTop ?? 0, width: sc.availWidth, height: sc.availHeight });
    function screens() {
        const all = screenDetails ? screenDetails.screens.map(asRect) : [asRect(window.screen)];
        const home = screenDetails ? asRect(screenDetails.currentScreen) : asRect(window.screen);
        return { all, home };
    }

    /*
     * Open the four windows, each where the person last had it if that is still on a screen, else
     * in its quarter of this one (Isaac, 2026-12-30). Chrome lets one click open one window and
     * blocks the rest until pop-ups are allowed for MARP -- so the ones blocked are named, with
     * how to allow them, rather than nothing happening.
     */
    const WINDOW_NAMES = { video: 'video', picker: 'species picker', data: 'data screen', map: 'dive map' };

    /*
     * The four windows close together (Isaac, 2026-12-30): closing any one of them closes the
     * rest, so ending a session is one click. This page opened them, so it can close them; it
     * looks twice a second. A reload or a video moving to another file is not a close.
     */
    let workWindows = [];
    let watching = 0;
    function watchWindows(wins) {
        clearInterval(watching);
        workWindows = wins;
        if (wins.length < 2) return;
        watching = setInterval(() => {
            if (!workWindows.some((w) => w.closed)) return;
            clearInterval(watching);
            for (const w of workWindows) if (!w.closed) w.close();
            workWindows = [];
        }, 500);
    }
    function openVideo() {
        if (!state.opened) return;
        try { localStorage.setItem('marp.annotate.opened', JSON.stringify(state.opened)); } catch { /* Not kept. */ }
        const { all, home } = screens();
        const blocked = [];
        const opened = [];
        const open = (which, url) => {
            const place = W.placeFor(which, places[which], all, home, { screensKnown: Boolean(screenDetails) });
            const win = window.open(url, W.WINDOWS[which].name, W.features(which, place));
            if (!win) { blocked.push(WINDOW_NAMES[which]); return; }
            opened.push(win);
            // A window already open from last time is moved there too.
            W.putAt(win, place);
            // Again once it has loaded: a window still opening can be resized back by the browser.
            setTimeout(() => { if (!win.closed) W.putAt(win, place); }, 1500);
        };
        open('video', A.videoAddress(state.opened));
        const sessions = encodeURIComponent(JSON.stringify({ sessionIds: state.opened.sessionIds }));
        open('picker', `/apps/dashboard/annotate-picker.html#${sessions}`);
        open('data', `/apps/dashboard/annotate-data.html#${sessions}`);
        const show = (state.opened.showIds || []).length ? `&show=${state.opened.showIds.join(',')}` : '';
        if (state.opened.diveId) open('map', `/apps/dashboard/dive-map.html?project=${state.opened.projectId}&dive=${state.opened.diveId}&sessions=${state.opened.sessionIds.join(',')}${show}`);
        watchWindows(opened);
        $('reopen').hidden = false;
        warn('pageError', blocked.length
            ? `Chrome blocked the ${blocked.join(', ').replace(/, ([^,]*)$/, ' and $1')} ${blocked.length === 1 ? 'window' : 'windows'}. Click the blocked-window icon at the right of the address bar, choose "Always allow pop-ups and redirects", then press Open the windows again.`
            : '');
        const again = $('pageError').querySelector('.btn');
        if (again) again.remove();
        if (blocked.length) $('pageError').append(button('primary', 'box-arrow-up-right', 'Open the windows again', openVideo, 'Open all four windows again, once pop-ups are allowed'));
        // Asked after opening, so the question cannot use up the click that opens them.
        if (!screenDetails) { W.askToPlace(); setTimeout(readScreens, 3000); }
    }

    async function start() {
        const steps = plan();
        if (!steps.length || !state.video) return;
        $('start').disabled = true;
        warn('error', '');
        const ids = [];
        try {
            let project = state.project;
            if (!project) {
                say(`Making the project ${projectName()}…`);
                project = await api('/project', { project: { name: projectName() } });
                if (!project || !Number.isInteger(project.project_id)) throw new Error('the project was not made');
                state.projects.push(project);
                state.projects.sort((a, b) => String(a.name).localeCompare(String(b.name)));
                fillProjects();
                state.typedNew = false;
                state.project = project;
            }
            for (const { type, resume } of steps) {
                if (resume) { ids.push(resume.session_id); continue; }
                say(`Making the ${A.typeName(type)} session…`);
                const made = await api('/session', { session: A.newSession({ projectId: project.project_id, userId: state.me.user_id, dive: dive(), line: line(), type }) });
                if (!made || !Number.isInteger(made.session_id)) throw new Error(`the ${A.typeName(type)} session was not made`);
                ids.push(made.session_id);
            }
        } catch (error) {
            say('');
            warn('error', `Could not start: ${error.message}`);
            draw();
            return;
        }
        const d = positionDive();
        const showIds = [...state.shown].filter((id) => !ids.includes(id));
        state.opened = { videoSource: state.video.name, sessionIds: ids, showIds, moment: state.video.moment || 0, diveId: d ? d.id : null, projectId: state.project.project_id };
        openVideo();
        $('reopen').hidden = false;
        await useProject(state.project, { fromMine: true });
        say(`Working in session${ids.length === 1 ? '' : 's'} ${ids.join(', ')}`);
    }

    /* ---------------------------------------------------------------- wiring */

    $('tabMine').addEventListener('click', () => setMode('mine'));
    $('tabNew').addEventListener('click', () => setMode('new'));
    $('clearFilters').addEventListener('click', () => { state.filters = { ...A.NO_FILTERS }; closeFilter(); drawMine(); record(); });
    $('diveSel').addEventListener('change', () => chosen($('diveSel'), $('dive')));
    $('lineSel').addEventListener('change', () => chosen($('lineSel'), $('line')));
    $('project').addEventListener('change', projectTyped);
    $('project').addEventListener('input', projectTyped);
    $('dive').addEventListener('change', () => { state.video = null; $('line').value = ''; $('line').hidden = true; fillLines(); browseToLine(); draw(); });
    $('dive').addEventListener('input', () => { fillLines(); draw(); });
    // A browser fires change again when the box loses focus, so typing a line and clicking
    // Start used to drop the video just found and Start did nothing. Only a new line resets it.
    let lineLooked = null;
    $('dive').addEventListener('change', () => { lineLooked = null; });
    $('line').addEventListener('change', () => {
        const key = `${dive()}\u0000${line()}`;
        if (key === lineLooked) return;
        lineLooked = key;
        state.video = null; draw(); findLineVideo();
    });
    $('line').addEventListener('input', () => draw());
    $('start').addEventListener('click', start);
    $('reopen').addEventListener('click', openVideo);

    (async function load() {
        draw();
        try {
            const answer = await api('/auth/me');
            state.me = answer && answer.user;
        } catch (error) {
            warn('pageError', `Sign in to MARP first: ${error.message}`);
            return;
        }
        if (!state.me) { warn('pageError', 'Sign in to MARP first'); return; }
        $('who').textContent = myName();
        readPlaces();
        readScreens();
        try {
            const [projects, lists] = await Promise.all([api('/projects'), api('/species/lists').catch(() => [])]);
            state.lists = new Map((Array.isArray(lists) ? lists : []).map((l) => [l.species_list, Number(l.entry_count)]));
            relabelTypes();
            state.projects = (Array.isArray(projects) ? projects : []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
            fillProjects();
        } catch (error) {
            warn('pageError', `The projects could not be read: ${error.message}`);
        }
        // New session keeps the last project. The Sessions list goes back to where this page was
        // (a reload), else to the filters last used.
        restoring = true;
        try {
            const saved = state.projects.find((p) => p.project_id === state.savedProject) || null;
            if (saved) await useProject(saved);
            if (history.state && history.state.filters) await restore(history.state);
            else if (state.savedFilters) state.filters = { ...A.NO_FILTERS, ...state.savedFilters };
            drawMine();
        } finally { restoring = false; }
        history.replaceState(viewState(), '');
    }());
}());
