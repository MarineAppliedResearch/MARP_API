/**
 * The start screen's rules (#418): which session types there are, how a line is named, and
 * which sessions a start resumes or makes. Pure, so the unit tier can hold them.
 */

/* Every session type in use (Isaac, 2026-12-29), in the old program's order first. */
export const SESSION_TYPES = Object.freeze([
  { type: 'Fish', label: 'Fish' },
  { type: 'Invert', label: 'Inverts' },
  { type: 'Habitat', label: 'Habitat' },
  { type: 'Substrate60Second', label: '60s Substrate' },
  { type: 'GULF_Inverts', label: 'Inv. Gulf' },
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
  { type: 'InvertGULF', label: 'InvertGULF' }
]);

/* As the old program builds it: dive, underscore, line. */
export function lineIdOf(dive, line) {
  return `${String(dive).trim()}_${String(line).trim()}`;
}

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/* A project's sessions on this dive and line, newest first. */
export function sessionsOnLine(sessions, dive, line) {
  return (sessions || [])
    .filter((s) => same(s.dive, dive) && same(s.line, line))
    .sort((a, b) => b.session_id - a.session_id);
}

/**
 * For each ticked type, the person's own newest session of that type on the line, or none to
 * make. Another processor's session is never joined: each person's line is their own.
 * Returns `[{ type, resume }]` in the ticked order.
 */
export function startPlan({ sessions, dive, line, userId, types }) {
  const mine = sessionsOnLine(sessions, dive, line).filter((s) => s.user_id === userId);
  return (types || []).map((type) => ({ type, resume: mine.find((s) => s.type === type) || null }));
}

/* The session record a new one is made from. */
export function newSession({ projectId, userId, dive, line, type }) {
  return {
    project_id: projectId,
    user_id: userId,
    created_by: userId,
    dive: String(dive).trim(),
    line: String(line).trim(),
    lineId: lineIdOf(dive, line),
    type
  };
}

/* A video server item's file name, which is what MARP records as video_source. */
export function recordingName(item) {
  const path = String(item?.path || '');
  const base = path.split(/[\\/]/).pop();
  return base || String(item?.name || '');
}

/* The videos the resumed sessions were working in, most used first, without repeats. */
export function videosOf(sessions) {
  const counts = new Map();
  for (const s of sessions || []) {
    for (const v of s.video_sources || []) counts.set(v, (counts.get(v) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
}

/* The video page's request, in its hash: the recording at its start, with the sessions. */
export function videoRequest({ videoSource, sessionIds }) {
  return { type: 'show', videoSource, moment: 0, sessionIds: [...sessionIds], filters: {} };
}
