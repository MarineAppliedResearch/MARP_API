/**
 * The Start work screen's rules (#418): the session types, how a line is named, and which
 * sessions a start resumes or makes.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /* Every session type in use (Isaac, 2026-12-29), the old program's nine first. */
    const SESSION_TYPES = Object.freeze([
        { type: 'Fish', label: 'Fish' },
        { type: 'Invert', label: 'Inverts' },
        { type: 'Habitat', label: 'Habitat' },
        { type: 'Substrate60Second', label: '60s Substrate' },
        { type: 'GULF_Inverts', label: 'Inverts Gulf' },
        { type: 'GULF_Fish', label: 'Fish Gulf' },
        { type: 'MarineDebris', label: 'Marine Debris' },
        { type: 'PatchCover', label: 'Patch Cover' },
        { type: 'VideoQuality', label: 'Video Quality' },
        { type: 'Rugosity', label: 'Rugosity' },
        { type: 'HAWAII_Fish', label: 'Hawaii Fish' },
        { type: 'HAWAII_Inverts', label: 'Hawaii Inverts' },
        { type: 'HAWAII_Habitat', label: 'Hawaii Habitat' },
        { type: 'BVI_Inverts', label: 'BVI Inverts' },
        { type: 'BVI_Habitat', label: 'BVI Habitat' },
        { type: 'Other', label: 'Other' },
        { type: 'InvertGULF', label: 'InvertGULF' },
    ]);

    function typeLabel(type) {
        const found = SESSION_TYPES.find((t) => t.type === type);
        return found ? found.label : String(type || '');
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

    /* The videos the resumed sessions were working in, most used first, without repeats. */
    function videosOf(sessions) {
        const counts = new Map();
        for (const s of sessions || []) {
            for (const v of s.video_sources || []) counts.set(v, (counts.get(v) || 0) + 1);
        }
        return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
    }

    /* The video page's address: the recording at its start, with the sessions, in the hash. */
    function videoAddress({ videoSource, sessionIds }) {
        const request = { type: 'show', videoSource, moment: 0, sessionIds: [...sessionIds], filters: {} };
        return `/apps/marp-mosaic-review/inspect.html#${encodeURIComponent(JSON.stringify(request))}`;
    }

    const api = {
        SESSION_TYPES, typeLabel, lineIdOf, sessionsOnLine, startPlan, newSession, recordingName, lengthOf, videosOf, videoAddress,
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateStart = api;
}(typeof self !== 'undefined' ? self : this));
