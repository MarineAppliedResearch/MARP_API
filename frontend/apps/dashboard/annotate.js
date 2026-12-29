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

    const state = { me: null, projects: [], project: null, sessions: [], types: new Set(['Fish']), found: [], video: null, opened: null };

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

    const td = (text, cls) => { const c = document.createElement('td'); c.textContent = text ?? ''; if (cls) c.className = cls; return c; };
    const dive = () => $('dive').value.trim();
    const line = () => $('line').value.trim();
    const ready = () => Boolean(state.me && state.project && dive() && line());

    function plan() {
        return ready() ? A.startPlan({ sessions: state.sessions, dive: dive(), line: line(), userId: state.me.user_id, types: [...state.types] }) : [];
    }

    function drawTypes() {
        $('types').replaceChildren(...A.SESSION_TYPES.map(({ type, label }) => {
            const row = document.createElement('label');
            row.className = 'check';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = state.types.has(type);
            box.addEventListener('change', () => {
                if (box.checked) state.types.add(type); else state.types.delete(type);
                remember();
                draw();
            });
            row.append(box, document.createTextNode(label));
            return row;
        }));
        $('typeCount').textContent = state.types.size ? `(${state.types.size})` : '';
    }

    function drawLine(steps) {
        const rows = ready() ? A.sessionsOnLine(state.sessions, dive(), line()) : [];
        const resumed = new Set(steps.filter((s) => s.resume).map((s) => s.resume.session_id));
        const made = steps.filter((s) => !s.resume);
        $('lineCount').textContent = rows.length ? `(${rows.length})` : '';
        const body = $('lineSessions');
        const out = [];
        // What this start will make comes first, then the line as it stands.
        for (const { type } of made) {
            const tr = document.createElement('tr');
            tr.append(td('New'), td(A.typeLabel(type)), td(state.me.name || state.me.username), td('', 'added'), td('', 'num'), td('Make'));
            out.push(tr);
        }
        for (const s of rows) {
            const tr = document.createElement('tr');
            if (resumed.has(s.session_id)) tr.className = 'sel';
            const by = s.user ? (s.user.name || s.user.username) : '';
            tr.append(td(String(s.session_id)), td(A.typeLabel(s.type)), td(by), td(String(s.createdAt || '').slice(0, 10), 'added'),
                td((s.observationCount ?? 0).toLocaleString(), 'num'), td(resumed.has(s.session_id) ? 'Resume' : ''));
            out.push(tr);
        }
        if (!out.length) {
            const tr = document.createElement('tr');
            const c = td(ready() ? 'No sessions on this line' : 'Choose a project, dive and line', 'empty');
            c.colSpan = 6;
            tr.append(c);
            out.push(tr);
        }
        body.replaceChildren(...out);
    }

    function drawVideos(steps) {
        // The videos the resumed sessions were in come first, then what the search found.
        const last = A.videosOf(steps.map((s) => s.resume).filter(Boolean));
        if (!state.video && last.length) state.video = last[0];
        const seen = new Set();
        const rows = [];
        for (const name of last) { seen.add(name); rows.push({ name, length: '', note: 'Last worked' }); }
        for (const item of state.found) {
            const name = A.recordingName(item);
            if (!name || seen.has(name)) continue;
            seen.add(name);
            rows.push({ name, length: A.lengthOf(item.runtimeTicks), note: '' });
        }
        const out = rows.map((v) => {
            const tr = document.createElement('tr');
            tr.className = `pick${v.name === state.video ? ' sel' : ''}`;
            tr.tabIndex = 0;
            tr.append(td(v.name), td(v.length, 'num'), td(v.note));
            const choose = () => { state.video = v.name; draw(); };
            tr.addEventListener('click', choose);
            tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } });
            return tr;
        });
        if (!out.length) {
            const tr = document.createElement('tr');
            const c = td('Search the video server by file name', 'empty');
            c.colSpan = 3;
            tr.append(c);
            out.push(tr);
        }
        $('videos').replaceChildren(...out);
    }

    function drawPlan(steps) {
        $('plan').replaceChildren(...steps.map(({ type, resume }) => {
            const tag = document.createElement('span');
            tag.className = 'tag';
            tag.textContent = resume ? `${A.typeLabel(type)} ${resume.session_id}` : `${A.typeLabel(type)} new`;
            return tag;
        }));
        $('start').disabled = !(steps.length && state.video);
    }

    function draw() {
        const steps = plan();
        drawTypes();
        drawLine(steps);
        drawVideos(steps);
        drawPlan(steps);
    }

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
        say('Searching…');
        try {
            const answer = await api(`/jellyfin/items/search?q=${encodeURIComponent(text)}&limit=30`);
            state.found = (answer && answer.items) || [];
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
                say(`Making the ${A.typeLabel(type)} session…`);
                const made = await api('/session', { session: A.newSession({ projectId: state.project.project_id, userId: state.me.user_id, dive: dive(), line: line(), type }) });
                if (!made || !Number.isInteger(made.session_id)) throw new Error(`the ${A.typeLabel(type)} session was not made`);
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
        say(`Sessions ${ids.join(', ')}`);
        try { state.sessions = await api(`/sessions/project/${state.project.project_id}`); } catch { /* Shown as before. */ }
        draw();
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
        $('who').textContent = state.me.name || state.me.username || '';
        try {
            const projects = await api('/projects');
            state.projects = (Array.isArray(projects) ? projects : []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
            $('project').append(...state.projects.map((p) => { const o = document.createElement('option'); o.value = String(p.project_id); o.textContent = String(p.name).trim(); return o; }));
            if (state.savedProject && state.projects.some((p) => p.project_id === state.savedProject)) $('project').value = String(state.savedProject);
        } catch (error) {
            fail(`The projects could not be read: ${error.message}`);
        }
        await chooseProject();
    }());
}());
