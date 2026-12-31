/**
 * The Start work screen's rules (#418): the session types, how a line is named, and which
 * sessions a start resumes or makes.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /*
     * Every session type in use (Isaac, 2026-12-29), grouped as a biologist picks them. `list`
     * is the species list the type annotates from (db/species-lists.js); Patch Cover and Video
     * Quality are parts of the Habitat list.
     */
    const SESSION_TYPES = Object.freeze([
        { type: 'Fish', label: 'Fish', group: 'Survey', list: 'Fish', icon: 'fish', tone: 'fish' },
        { type: 'Invert', label: 'Inverts', group: 'Survey', list: 'Inverts', icon: 'invert', tone: 'invert' },
        { type: 'Habitat', label: 'Habitat', group: 'Survey', list: 'Habitat', icon: 'tree', tone: 'habitat' },
        { type: 'Substrate60Second', label: '60s Substrate', group: 'Habitat detail', list: 'Substrate_60Seconds', icon: 'substrate', tone: 'habitat' },
        { type: 'PatchCover', label: 'Patch Cover', group: 'Habitat detail', list: 'Habitat', part: true, icon: 'patchcover', tone: 'habitat' },
        { type: 'VideoQuality', label: 'Video Quality', group: 'Habitat detail', list: 'Habitat', part: true, icon: 'videoquality', tone: 'habitat' },
        // Retired (biologists' walkthrough, 2026-12-30): old sessions still open, new ones are not offered.
        { type: 'Rugosity', label: 'Rugosity', group: 'Habitat detail', list: 'Rugosity', icon: 'substrate', tone: 'habitat', retired: true },
        { type: 'GULF_Fish', label: 'Fish', group: 'Gulf', list: 'GULF_Fish', icon: 'dolphin', tone: 'gulf' },
        { type: 'GULF_Inverts', label: 'Inverts', group: 'Gulf', list: 'GULF_Inverts', icon: 'invert', tone: 'gulf' },
        // The old name for GULF_Inverts (VIDEO_PROCESSING_GUI 2ca5a7b, 2023); db/species-lists.js maps it.
        // Retired as a choice (2026-12-30): it was Gulf Inverts renamed, so it is not offered twice.
        { type: 'InvertGULF', label: 'InvertGULF', group: 'Gulf', list: 'GULF_Inverts', icon: 'invert', tone: 'gulf', retired: true },
        { type: 'HAWAII_Fish', label: 'Fish', group: 'Hawaii', list: 'HAWAII_Fish', icon: 'fish', tone: 'fish' },
        { type: 'HAWAII_Inverts', label: 'Inverts', group: 'Hawaii', list: 'HAWAII_Inverts', icon: 'invert', tone: 'invert' },
        { type: 'HAWAII_Habitat', label: 'Habitat', group: 'Hawaii', list: 'HAWAII_Habitat', icon: 'tree', tone: 'habitat' },
        { type: 'BVI_Inverts', label: 'Inverts', group: 'BVI', list: 'BVI_Inverts', icon: 'invert', tone: 'invert' },
        { type: 'BVI_Habitat', label: 'Habitat', group: 'BVI', list: 'BVI_Habitat', icon: 'tree', tone: 'habitat' },
        { type: 'MarineDebris', label: 'Marine Debris', group: 'Other', list: 'MarineDebris', icon: 'marinedebris', tone: 'debris' },
        // The old program opens Other with the Inverts list (SessionViewer.xaml.cs 256-259).
        { type: 'Other', label: 'Other', group: 'Other', list: 'Inverts', icon: 'invert', tone: 'other' },
    ]);

    /*
     * Each type's icon is the old program's (CreateSessionWindow.xaml), cut out so MARP can colour
     * it; `tone` is the old colour family: fish blue, inverts purple, habitat green, Gulf orange,
     * marine debris teal. The old program had none for Rugosity or Other: Rugosity takes the
     * substrate icon and Other the inverts one, whose list it opens.
     */
    function typeIcon(type) {
        const t = SESSION_TYPES.find((x) => x.type === type);
        return t ? { src: `/apps/dashboard/annotate-icons/types/${t.icon}.png`, tone: t.tone } : null;
    }

    /* The groups in the order they are drawn. */
    const TYPE_GROUPS = Object.freeze([...new Set(SESSION_TYPES.map((t) => t.group))]);

    /* A type as a person reads it out of its group: "Gulf Fish", not "Fish". */
    function typeName(type) {
        const found = SESSION_TYPES.find((t) => t.type === type);
        if (!found) return String(type || '');
        return ['Survey', 'Habitat detail', 'Other'].includes(found.group) ? found.label : `${found.group} ${found.label}`;
    }

    function typeLabel(type) {
        return typeName(type);
    }

    /* As the old program builds it: dive, underscore, line. */
    function lineIdOf(dive, line) {
        return `${String(dive).trim()}_${String(line).trim()}`;
    }

    const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

    /* A project's sessions on this dive and line, newest first. */
    function sessionsOnLine(sessions, dive, line) {
        return (sessions || [])
            .filter((s) => same(s.dive, dive) && same(s.line, line))
            .sort((a, b) => b.session_id - a.session_id);
    }

    /**
     * For each ticked type, the person's own newest session of that type on the line, or none
     * to make. Another processor's session is never joined: each person's line is their own.
     * Returns `[{ type, resume }]` in the ticked order.
     */
    function startPlan({ sessions, dive, line, userId, types }) {
        const mine = sessionsOnLine(sessions, dive, line).filter((s) => s.user_id === userId);
        return (types || []).map((type) => ({ type, resume: mine.find((s) => s.type === type) || null }));
    }

    /* The session record a new one is made from, for `POST /api/v2/session`. */
    function newSession({ projectId, userId, dive, line, type }) {
        return {
            project_id: projectId,
            user_id: userId,
            created_by: userId,
            dive: String(dive).trim(),
            line: String(line).trim(),
            lineId: lineIdOf(dive, line),
            type,
        };
    }

    /* A video server item's file name, which is what MARP records as video_source. */
    function recordingName(item) {
        const base = String((item && item.path) || '').split(/[\\/]/).pop();
        return base || String((item && item.name) || '');
    }

    /* A recording's length from the video server's ticks (ten million a second), as h:mm:ss. */
    function lengthOf(ticks) {
        if (!Number.isFinite(ticks) || ticks <= 0) return '';
        const s = Math.round(ticks / 1e7);
        const pad = (n) => String(n).padStart(2, '0');
        return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
    }

    /* When a recording started, from a MARE file name like 20210624_231401_Fwd.mp4. */
    function recordedAt(name) {
        const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(String(name || ''));
        return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : '';
    }

    /* The line at a glance: its sessions, the people who made them, what they recorded, and mine. */
    function lineSummary(rows, userId) {
        const list = rows || [];
        return {
            sessions: list.length,
            people: new Set(list.map((s) => s.user_id).filter((id) => id != null)).size,
            observations: list.reduce((sum, s) => sum + (Number(s.observationCount) || 0), 0),
            mine: list.filter((s) => s.user_id === userId).length,
        };
    }

    /* The videos the resumed sessions were working in, most used first, without repeats. */
    function videosOf(sessions) {
        const counts = new Map();
        for (const s of sessions || []) {
            for (const v of s.video_sources || []) counts.set(v, (counts.get(v) || 0) + 1);
        }
        return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
    }

    const squash = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const numeric = (a, b) => (Number(a) - Number(b)) || String(a).localeCompare(String(b), undefined, { numeric: true });

    /* A project by the name typed, ignoring case and spaces: none means a new project. */
    function projectByName(projects, name) {
        const want = squash(name);
        return want ? (projects || []).find((p) => squash(p.name) === want) || null : null;
    }

    /*
     * The dives to choose from: the project's dives in the position data (with their date and
     * site), and any dive a session already names, each saying how many sessions it has by
     * anybody. A new dive is added from the list's own "New dive" choice.
     */
    function diveChoices(positionDives, sessions) {
        const out = new Map();
        for (const d of positionDives || []) {
            const value = String(d.diveNumber ?? '').trim();
            if (!value) continue;
            const site = [...new Set((d.transects || []).map((t) => t.siteName).filter(Boolean))][0] || d.siteName || '';
            out.set(value, { value, label: [value, String(d.startUtc || '').slice(0, 10), site].filter(Boolean).join(' · '), dive: d, sessions: 0 });
        }
        for (const s of sessions || []) {
            const value = String(s.dive ?? '').trim();
            if (!value) continue;
            if (!out.has(value)) out.set(value, { value, label: value, dive: null, sessions: 0 });
            out.get(value).sessions += 1;
        }
        return [...out.values()].map(withCount).sort((a, b) => numeric(a.value, b.value));
    }

    /* The lines of a dive: its lines in the position data, and any a session names on it. */
    function lineChoices(positionDive, sessions, dive) {
        const out = new Map();
        for (const t of (positionDive && positionDive.transects) || []) {
            const value = String(t.label ?? '').trim();
            if (!value) continue;
            const at = String(t.startUtc || '').slice(11, 19);
            out.set(value, { value, label: [value, t.siteName, at && `${at} UTC`].filter(Boolean).join(' · '), transect: t, sessions: 0 });
        }
        for (const s of sessions || []) {
            if (!same(s.dive, dive)) continue;
            const value = String(s.line ?? '').trim();
            if (!value) continue;
            if (!out.has(value)) out.set(value, { value, label: value, transect: null, sessions: 0 });
            out.get(value).sessions += 1;
        }
        return [...out.values()].map(withCount).sort((a, b) => numeric(a.value, b.value));
    }

    const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
    const withCount = (c) => (c.sessions ? { ...c, label: `${c.label} · ${plural(c.sessions, 'session')}` } : c);

    /* Who a session belongs to, as a person reads it. */
    function personOf(session) {
        const u = session && session.user;
        if (u && (u.name || u.username)) return String(u.name || u.username).trim();
        return session && session.user_id != null ? `User ${session.user_id}` : 'No processor';
    }

    /*
     * Every session in a project, whoever made it, one row per line: the line, its sessions, the
     * people on it and when it was last added to. Narrowed to a dive, and to a line of it, when
     * those are chosen. In dive then line order, which is how a survey is worked through.
     */
    function projectLines(sessions, { dive = '', line = '' } = {}) {
        const lines = new Map();
        for (const s of sessions || []) {
            if (dive && !same(s.dive, dive)) continue;
            if (line && !same(s.line, line)) continue;
            const d = String(s.dive ?? '').trim();
            const l = String(s.line ?? '').trim();
            const key = `${d}\u0000${l}`;
            if (!lines.has(key)) lines.set(key, { dive: d, line: l, sessions: [], people: [], last: '' });
            const row = lines.get(key);
            row.sessions.push(s);
            if (!row.people.includes(personOf(s))) row.people.push(personOf(s));
            const when = String(s.updatedAt || s.createdAt || '');
            if (when > row.last) row.last = when;
        }
        for (const row of lines.values()) row.sessions.sort((a, b) => a.session_id - b.session_id);
        return [...lines.values()].sort((a, b) => numeric(a.dive, b.dive) || numeric(a.line, b.line));
    }

    /*
     * Every project's lines at once (Isaac, 2026-12-30: "All projects"): a project's dive 24 is
     * not another's, so the lines are grouped per project and each row says which. Sorted by
     * project name, then as projectLines sorts.
     */
    function allLines(sessions, projectName) {
        const groups = new Map();
        for (const s of sessions || []) {
            if (!groups.has(s.project_id)) groups.set(s.project_id, []);
            groups.get(s.project_id).push(s);
        }
        const out = [];
        for (const [projectId, group] of groups) {
            const name = String(projectName(projectId) || `Project ${projectId}`).trim();
            for (const row of projectLines(group)) out.push({ ...row, projectId, project: name });
        }
        return out.sort((a, b) => a.project.localeCompare(b.project, undefined, { numeric: true }));
    }

    /*
     * Filters in the table's column headers (Isaac, 2026-12-30): each column keeps the values
     * chosen -- null for all of them, a list for some, an empty list for none. Type, processor and
     * last worked narrow the sessions themselves, so a line shows only the matching ones; project,
     * dive, line and site narrow the lines.
     */
    const SESSION_COLUMNS = ['types', 'people', 'dates'];
    const LINE_COLUMNS = ['projects', 'dives', 'lines', 'sites'];
    const NO_FILTERS = Object.freeze({ projects: null, dives: null, lines: null, sites: null, types: null, people: null, dates: null });
    const lastWorked = (session) => String(session.updatedAt || session.createdAt || '').slice(0, 10);
    function sessionValue(key, s) {
        if (key === 'types') return typeName(s.type);
        if (key === 'people') return personOf(s);
        return lastWorked(s);
    }
    const lineValue = (key, r) => String({ projects: r.project, dives: r.dive, lines: r.line, sites: r.site }[key] ?? '');
    const valueOf = (key, r, s) => (SESSION_COLUMNS.includes(key) ? sessionValue(key, s) : lineValue(key, r));

    /* The lines left by every filter but `skip` -- each row carrying its site. */
    function applyFilters(sessions, filters, { projectName = () => '', siteOf = () => '', skip = null } = {}) {
        const keep = (key, v) => key === skip || filters[key] == null || filters[key].includes(v);
        const left = (sessions || []).filter((s) => SESSION_COLUMNS.every((k) => keep(k, sessionValue(k, s))));
        return allLines(left, projectName).map((r) => ({ ...r, site: siteOf(r) || '' }))
            .filter((r) => LINE_COLUMNS.every((k) => keep(k, lineValue(k, r))));
    }

    /* A column's values, with how many sessions each has, under every other column's filter. */
    function filterOptions(key, sessions, filters, options = {}) {
        const counts = new Map();
        for (const r of applyFilters(sessions, filters, { ...options, skip: key })) {
            for (const s of r.sessions) { const v = valueOf(key, r, s); counts.set(v, (counts.get(v) || 0) + 1); }
        }
        const out = [...counts].map(([value, count]) => ({ value, count }));
        if (key === 'dates') return out.sort((x, y) => y.value.localeCompare(x.value));
        if (key === 'dives' || key === 'lines') return out.sort((x, y) => numeric(x.value, y.value));
        return out.sort((x, y) => x.value.localeCompare(y.value, undefined, { numeric: true }));
    }

    /*
     * One value ticked or unticked in a column of `all` values. All of them ticked is no filter;
     * unticking one of "all" keeps every other.
     */
    function tickValue(chosen, value, on, all) {
        const set = new Set(chosen == null ? all : chosen);
        if (on) set.add(value); else set.delete(value);
        return all.every((v) => set.has(v)) ? null : [...set];
    }

    /* The dives of a project that have sessions, and the lines of a dive that do, with counts. */
    function countedChoices(values) {
        const out = new Map();
        for (const v of values) { const value = String(v ?? '').trim(); if (value) out.set(value, (out.get(value) || 0) + 1); }
        return [...out].map(([value, n]) => ({ value, label: `${value} · ${plural(n, 'session')}` })).sort((a, b) => numeric(a.value, b.value));
    }
    const sessionDives = (sessions) => countedChoices((sessions || []).map((s) => s.dive));
    const sessionLines = (sessions, dive) => countedChoices((sessions || []).filter((s) => same(s.dive, dive)).map((s) => s.line));

    /* A moment as the position data counts it: seconds since 2000-01-01 UTC. */
    function secondOf(utc) {
        const ms = Date.parse(utc);
        return Number.isFinite(ms) ? Math.round((ms - Date.UTC(2000, 0, 1)) / 1000) : null;
    }

    /*
     * The person's own sessions, one row per line: the line, its sessions by type, and when it
     * was last added to. Newest first, which is what a biologist comes back to.
     */
    function myLines(sessions, userId) {
        const lines = new Map();
        for (const s of sessions || []) {
            if (s.user_id !== userId) continue;
            const key = `${String(s.dive).trim()}\u0000${String(s.line).trim()}`;
            if (!lines.has(key)) lines.set(key, { dive: String(s.dive).trim(), line: String(s.line).trim(), sessions: [], last: '' });
            const row = lines.get(key);
            row.sessions.push(s);
            const when = String(s.updatedAt || s.createdAt || '');
            if (when > row.last) row.last = when;
        }
        for (const row of lines.values()) row.sessions.sort((a, b) => a.session_id - b.session_id);
        return [...lines.values()].sort((a, b) => b.last.localeCompare(a.last));
    }

    /* The video library for a project: the library whose name is the project's, spaces aside. */
    function libraryFor(libraries, projectName) {
        const want = squash(projectName);
        if (!want) return null;
        const list = libraries || [];
        return list.find((l) => squash(l.name) === want) || list.find((l) => squash(l.name).startsWith(want) || want.startsWith(squash(l.name))) || null;
    }

    /* A dive's folder in a library: "Dive 130", or "Dive 130 CLUMP RECOVERY". */
    function diveFolderFor(folders, dive) {
        const n = String(dive ?? '').trim();
        if (!n) return null;
        const pattern = new RegExp(`^dive\\s*0*${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\b|$)`, 'i');
        return (folders || []).find((f) => f.isFolder && pattern.test(String(f.name).trim())) || null;
    }

    /* A recording, not a folder or a subtitle file. */
    function isVideo(item) {
        if (!item || item.isFolder) return false;
        return item.mediaType === 'Video' || /\.(mp4|mov|m4v|mkv|avi|mts)$/i.test(String(item.path || item.name || ''));
    }

    /* The video page's address: the recording at a moment, with the sessions, in the hash. */
    function videoAddress({ videoSource, sessionIds, moment = 0, diveId = null, showIds = [] }) {
        const request = { type: 'show', videoSource, moment: Number(moment) || 0, sessionIds: [...sessionIds], filters: {} };
        // Other sessions on the line ticked to be shown alongside (Isaac, 2026-12-30).
        if (showIds.length) request.showIds = [...showIds];
        // The dive in the position data: the video tells the Dive map where it is (#418).
        if (Number.isInteger(diveId)) request.sync = { diveId };
        return `/apps/marp-mosaic-review/inspect.html#${encodeURIComponent(JSON.stringify(request))}`;
    }

    const api = {
        SESSION_TYPES, TYPE_GROUPS, typeIcon, typeName, typeLabel, recordedAt, lineSummary, lineIdOf,
        projectByName, diveChoices, lineChoices, secondOf, myLines, personOf, projectLines, allLines, NO_FILTERS, applyFilters, filterOptions, tickValue, lastWorked, sessionDives, sessionLines, libraryFor, diveFolderFor, isVideo, sessionsOnLine, startPlan, newSession, recordingName, lengthOf, videosOf, videoAddress,
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateStart = api;
}(typeof self !== 'undefined' ? self : this));
