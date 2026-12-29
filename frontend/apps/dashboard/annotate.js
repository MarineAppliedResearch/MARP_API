/**
 * Start work (#418): pick a project, dive, line and session types, resume or make the person's
 * sessions, pick the recording, and open the video page on it with them.
 */
(function () {
    'use strict';
    const A = window.AnnotateStart;
    const $ = (id) => document.getElementById(id);
    const VIDEO_WINDOW = 'marp-work-video';
    const REMEMBER = 'marp.annotate.start';

    const state = {
        me: null, projects: [], project: null, sessions: [], types: new Set(['Fish']),
        lists: new Map(), found: [], items: new Map(), video: null, opened: null,
    };

    async function api(path, body) {
        const init = { credentials: 'same-origin' };
        if (body !== undefined) Object.assign(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const r = await fetch(`/api/v2${path}`, init);
        const json = await r.json().catch(() => null);
        if (!r.ok) throw new Error((json && json.error && json.error.message) || `the server answered ${r.status}`);
        return json;
    }

    try {
        const saved = JSON.parse(localStorage.getItem(REMEMBER) || 'null');
        if (saved && Array.isArray(saved.types)) state.types = new Set(saved.types);
        if (saved && saved.projectId) state.savedProject = saved.projectId;
    } catch { /* No storage: the defaults. */ }

    function remember() {
        try { localStorage.setItem(REMEMBER, JSON.stringify({ projectId: state.project && state.project.project_id, types: [...state.types] })); } catch { /* Not kept. */ }
    }

    function say(text) { $('status').textContent = text || ''; }
    function fail(text) {
        $('error').hidden = !text;
        $('error').querySelector('span').textContent = text || '';
    }

    /* A small element builder: tag, class, text or children. */
    function el(tag, cls, content) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (Array.isArray(content)) node.append(...content.filter(Boolean));
        else if (content != null) node.textContent = content;
        return node;
    }
    const icon = (name) => el('i', `bi bi-${name}`);
    const fmt = (n) => Number(n || 0).toLocaleString();

    const dive = () => $('dive').value.trim();
    const line = () => $('line').value.trim();
    const ready = () => Boolean(state.me && state.project && dive() && line());
    const myName = () => (state.me && (state.me.name || state.me.username)) || '';

    function plan() {
        return ready() ? A.startPlan({ sessions: state.sessions, dive: dive(), line: line(), userId: state.me.user_id, types: [...state.types] }) : [];
    }

    function lineRows() {
        return ready() ? A.sessionsOnLine(state.sessions, dive(), line()) : [];
    }

    /* ---------------------------------------------------------------- the cards across the top */

    function drawStats(rows, steps) {
        const sum = A.lineSummary(rows, state.me && state.me.user_id);
        const chosen = ready();
        $('statLine').textContent = chosen ? `${dive()} · ${line()}` : '—';
        $('statLineSub').textContent = chosen ? state.project.name.trim() : '';
        $('statSessions').textContent = chosen ? fmt(sum.sessions) : '—';
        $('statSessionsSub').replaceChildren(...(chosen && sum.sessions ? [el('span', null, [el('b', null, fmt(sum.people)), ` ${sum.people === 1 ? 'person' : 'people'}`]),
            el('span', null, [el('b', null, fmt(sum.mine)), ' yours'])] : []));
        $('statObs').textContent = chosen ? fmt(sum.observations) : '—';
        $('statObsSub').textContent = chosen && sum.sessions ? 'recorded on this line' : '';
        const resumed = steps.filter((s) => s.resume).length;
        $('statStart').textContent = steps.length ? fmt(steps.length) : '—';
        $('statStartSub').replaceChildren(...(steps.length ? [el('span', null, [el('b', null, fmt(steps.length - resumed)), ' new']),
            el('span', null, [el('b', null, fmt(resumed)), ' resumed'])] : []));
    }

    /* ---------------------------------------------------------------- 1. the line */

    function drawLine(rows) {
        $('lineTable').hidden = !ready();
        $('lineSessions').replaceChildren(...(rows.length ? rows.map((s) => {
            const tr = el('tr', state.me && s.user_id === state.me.user_id ? 'mine' : null);
            const by = s.user ? (s.user.name || s.user.username) : '';
            tr.append(el('td', null, String(s.session_id)), el('td', null, A.typeName(s.type)), el('td', 'who', by),
                el('td', 'added', String(s.createdAt || '').slice(0, 10)), el('td', 'num', fmt(s.observationCount)));
            return tr;
        }) : [(() => { const tr = el('tr'); const td = el('td', 'empty', 'No sessions on this line yet'); td.colSpan = 5; tr.append(td); return tr; })()]));
    }

    /* ---------------------------------------------------------------- 2. the session types */

    function listNote(t) {
        if (!t.list) return el('small', 'none', 'No species list');
        const count = state.lists.get(t.list);
        if (t.part) return el('small', null, 'Part of the Habitat list');
        return el('small', null, count == null ? `${t.list} list` : `${fmt(count)} species`);
    }

    function drawTypes() {
        $('typeCount').textContent = state.types.size ? `(${state.types.size})` : '';
        $('types').replaceChildren(...A.TYPE_GROUPS.map((group) => el('div', 'type-group', [
            el('h3', null, group),
            el('div', 'type-tiles', A.SESSION_TYPES.filter((t) => t.group === group).map((t) => {
                const tile = el('button', 'type-tile', [el('b', null, t.label), listNote(t)]);
                tile.type = 'button';
                tile.setAttribute('aria-pressed', String(state.types.has(t.type)));
                tile.title = A.typeName(t.type);
                tile.addEventListener('click', () => {
                    if (state.types.has(t.type)) state.types.delete(t.type); else state.types.add(t.type);
                    remember();
                    draw();
                });
                return tile;
            })),
        ])));
    }

    /* ---------------------------------------------------------------- 3. the video */

    function thumb(item) {
        if (!item || !item.id) return el('div', 'video-thumb none', [icon('camera-video')]);
        const box = el('div', 'video-thumb');
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = `/api/v2/jellyfin/items/${encodeURIComponent(item.id)}/images/Primary`;
        img.addEventListener('error', () => box.replaceWith(el('div', 'video-thumb none', [icon('camera-video')])));
        box.append(img);
        return box;
    }

    function videoCard(name, { last, onLine }) {
        const item = state.items.get(name);
        const when = A.recordedAt(name);
        const length = item ? A.lengthOf(item.runtimeTicks) : '';
        const card = el('article', `video-choice${name === state.video ? ' is-selected' : ''}`, [
            thumb(item),
            el('div', 'video-meta', [
                el('b', null, name),
                when ? el('span', 'when', `Recorded ${when}`) : null,
                item && item.path ? el('span', 'faint', item.path) : null,
                el('div', 'facts', [
                    length ? el('span', 'tag', length) : null,
                    last ? el('span', 'tag', 'Last worked') : null,
                    onLine ? el('span', 'tag', 'Used on this line') : null,
                    name === state.video ? (() => { const p = el('span', 'pill', [icon('check2'), ' Chosen']); p.dataset.state = 'ready'; return p; })() : null,
                ]),
            ]),
        ]);
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-pressed', String(name === state.video));
        const choose = () => { state.video = name; draw(); };
        card.addEventListener('click', choose);
        card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } });
        return card;
    }

    function drawVideos(steps, rows) {
        // The resumed sessions' videos first, then what anyone recorded this line from, then the search.
        const last = A.videosOf(steps.map((s) => s.resume).filter(Boolean));
        const onLine = A.videosOf(rows).filter((name) => !last.includes(name));
        if (!state.video && (last.length || onLine.length)) state.video = last[0] || onLine[0];
        for (const name of [...last, ...onLine]) if (!state.items.has(name)) lookUp(name);
        const names = [...last, ...onLine];
        for (const item of state.found) {
            const name = A.recordingName(item);
            if (name && !names.includes(name)) names.push(name);
        }
        $('videos').replaceChildren(...(names.length
            ? names.map((name) => videoCard(name, { last: last.includes(name), onLine: onLine.includes(name) }))
            : [el('p', 'review-empty', 'Search the video server for this line\'s recording')]));
    }

    /* A remembered video's picture and length, found by its name once. */
    const looking = new Set();
    async function lookUp(name) {
        if (looking.has(name)) return;
        looking.add(name);
        try {
            const answer = await api(`/jellyfin/items/search?q=${encodeURIComponent(name.replace(/\.[^.]+$/, ''))}&limit=5`);
            const item = ((answer && answer.items) || []).find((i) => A.recordingName(i) === name);
            if (item) { state.items.set(name, item); draw(); }
        } catch { /* Drawn without its picture. */ }
    }

    /* ---------------------------------------------------------------- 4. review */

    function drawReview(steps) {
        const set = (id, value) => { $(id).textContent = value || (id === 'revProject' ? 'Not chosen' : '—'); $(id).classList.toggle('empty', !value); };
        set('revProject', state.project && state.project.name.trim());
        set('revDive', dive());
        set('revLine', line());
        $('reviewSub').textContent = myName();

        const video = $('revVideo');
        video.hidden = !state.video;
        if (state.video) {
            const item = state.items.get(state.video);
            video.replaceChildren(thumb(item), el('div', null, [el('b', null, state.video),
                el('span', null, [A.recordedAt(state.video), item ? A.lengthOf(item.runtimeTicks) : ''].filter(Boolean).join(' · '))]));
        }

        $('revSessions').replaceChildren(...(steps.length ? steps.map(({ type, resume }, i) => el('div', 'review-row', [
            el('span', 'group-number', String(i + 1)),
            el('span', null, [el('b', null, A.typeName(type)),
                el('small', null, resume ? `Session ${resume.session_id} · ${fmt(resume.observationCount)} observations` : 'A new session')]),
            // Resuming carries on (done, green); a new session is waiting to be made (queued, violet).
            (() => { const p = el('span', 'pill', [el('i', 'dot'), resume ? 'Resume' : 'New']); p.dataset.state = resume ? 'done' : 'queued'; return p; })(),
        ])) : [el('p', 'review-empty', ready() ? 'Choose at least one session type' : 'Choose a project, dive and line')]));

        $('start').disabled = !(steps.length && state.video);
        $('start').replaceChildren(icon('play-fill'), document.createTextNode(steps.length
            ? ` Start ${steps.length} session${steps.length === 1 ? '' : 's'}` : ' Start'));
    }

    function draw() {
        const steps = plan();
        const rows = lineRows();
        drawStats(rows, steps);
        drawLine(rows);
        drawTypes();
        drawVideos(steps, rows);
        drawReview(steps);
    }

    /* ---------------------------------------------------------------- actions */

    async function chooseProject() {
        const id = Number($('project').value);
        const project = state.projects.find((p) => p.project_id === id) || null;
        state.project = project;
        state.sessions = [];
        state.video = null;
        remember();
        draw();
        if (!project) return;
        say('Reading the sessions…');
        try {
            const sessions = await api(`/sessions/project/${project.project_id}`);
            if (state.project !== project) return;
            state.sessions = Array.isArray(sessions) ? sessions : [];
            say('');
            fail('');
        } catch (error) {
            say('');
            fail(`The sessions could not be read: ${error.message}`);
        }
        draw();
    }

    async function search(event) {
        event.preventDefault();
        const text = $('videoText').value.trim();
        if (!text) return;
        say('Searching the video server…');
        try {
            const answer = await api(`/jellyfin/items/search?q=${encodeURIComponent(text)}&limit=30`);
            state.found = (answer && answer.items) || [];
            for (const item of state.found) state.items.set(A.recordingName(item), item);
            say(state.found.length ? '' : 'No recording matches');
            fail('');
        } catch (error) {
            say('');
            fail(`The video server could not be searched: ${error.message}`);
        }
        draw();
    }

    function openVideo() {
        if (state.opened) window.open(A.videoAddress(state.opened), VIDEO_WINDOW);
    }

    async function start() {
        const steps = plan();
        if (!steps.length || !state.video) return;
        $('start').disabled = true;
        fail('');
        const ids = [];
        try {
            for (const { type, resume } of steps) {
                if (resume) { ids.push(resume.session_id); continue; }
                say(`Making the ${A.typeName(type)} session…`);
                const made = await api('/session', { session: A.newSession({ projectId: state.project.project_id, userId: state.me.user_id, dive: dive(), line: line(), type }) });
                if (!made || !Number.isInteger(made.session_id)) throw new Error(`the ${A.typeName(type)} session was not made`);
                ids.push(made.session_id);
            }
        } catch (error) {
            say('');
            fail(`Could not start: ${error.message}`);
            draw();
            return;
        }
        state.opened = { videoSource: state.video, sessionIds: ids };
        openVideo();
        $('reopen').hidden = false;
        try { state.sessions = await api(`/sessions/project/${state.project.project_id}`); } catch { /* Shown as before. */ }
        draw();
        say(`Working in session${ids.length === 1 ? '' : 's'} ${ids.join(', ')}`);
    }

    function rail(open) { document.body.dataset.rail = open ? 'open' : 'closed'; $('scrim').hidden = !open; }
    $('railBtn').addEventListener('click', () => rail(document.body.dataset.rail !== 'open'));
    $('scrim').addEventListener('click', () => rail(false));

    $('project').addEventListener('change', chooseProject);
    for (const id of ['dive', 'line']) $(id).addEventListener('input', () => { state.video = null; draw(); });
    $('videoSearch').addEventListener('submit', search);
    $('start').addEventListener('click', start);
    $('reopen').addEventListener('click', openVideo);

    (async function load() {
        draw();
        try {
            const answer = await api('/auth/me');
            state.me = answer && answer.user;
        } catch (error) {
            fail(`Sign in to MARP first: ${error.message}`);
            return;
        }
        if (!state.me) { fail('Sign in to MARP first'); return; }
        $('who').textContent = myName();
        try {
            const [projects, lists] = await Promise.all([api('/projects'), api('/species/lists').catch(() => [])]);
            state.lists = new Map((Array.isArray(lists) ? lists : []).map((l) => [l.species_list, Number(l.entry_count)]));
            state.projects = (Array.isArray(projects) ? projects : []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
            $('project').append(...state.projects.map((p) => { const o = el('option', null, String(p.name).trim()); o.value = String(p.project_id); return o; }));
            if (state.savedProject && state.projects.some((p) => p.project_id === state.savedProject)) $('project').value = String(state.savedProject);
        } catch (error) {
            fail(`The projects could not be read: ${error.message}`);
        }
        await chooseProject();
    }());
}());
