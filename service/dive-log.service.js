/**
 * A dive's log: what the crew wrote during it, and what people make of it in MARP (MarineAppliedResearch/MARP#39).
 *
 * An entry from MARE Bridge is never changed. Correcting, moving or removing one in MARP adds to
 * `dive_event_edits`, and the newest edit is what everybody sees; the crew's own words, and who
 * changed what, stay. So a later copy of the Bridge file can refresh the original underneath without
 * undoing anybody's work. Entries can also be written in MARP, and any entry can be linked to the
 * observations it is about.
 *
 * @fileoverview The dive log: entries, edits and links to observations.
 * @module service/dive-log.service
 */

'use strict';

const db = require('../model');

const { sequelize } = db;
const SELECT = { type: db.Sequelize.QueryTypes.SELECT };
const q = (sql, replacements, t) => sequelize.query(sql, { replacements, transaction: t, ...SELECT });

const EPOCH_2000_MS = 946684800000;
const secondOf = (d) => Math.floor((new Date(d).getTime() - EPOCH_2000_MS) / 1000);

/** Entries that record what the system did rather than what somebody noticed: shown, never edited here. */
const SYSTEM_KINDS = ['dive_start', 'dive_end', 'line_start', 'line_end', 'on_transect', 'off_transect', 'submerged', 'surfaced', 'video_lost', 'video_restored', 'confirm_gap', 'cancel'];
/** What can be written in MARP. */
const KINDS = ['crew_note', 'highlight'];
/** How far either side of an entry its observations are looked for. */
const NEARBY_S = 30;

class LogError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

/** The entries as they stand, with the crew's original beside each one that was changed. */
async function entriesOf(where, replacements) {
    const rows = await q(
        `SELECT e.id, e.dive_id AS "diveId", e.uid, e.recorded_at, e.kind, e.note, e.camera, e.actor, e.cancelled_by_uid IS NOT NULL AS cancelled, x.label AS line,
                cu.name AS "writtenBy", d.action, d.recorded_at AS new_at, d.kind AS new_kind, d.note AS new_note, d.edited_at, eu.name AS edited_by,
                COALESCE((SELECT json_agg(json_build_object('id', o.observation_id, 'obsId', o."obsID", 'name', o.comname, 'at', o.observed_at) ORDER BY o.observed_at, o.observation_id)
                            FROM dive_event_observations l JOIN observations o ON o.observation_id = l.observation_id WHERE l.event_id = e.id), '[]') AS observations
           FROM dive_events e LEFT JOIN transects x ON x.id = e.transect_id LEFT JOIN users cu ON cu.user_id = e.created_by_user_id
           LEFT JOIN LATERAL (SELECT * FROM dive_event_edits WHERE event_id = e.id ORDER BY id DESC LIMIT 1) d ON true
           LEFT JOIN users eu ON eu.user_id = d.edited_by_user_id
          WHERE ${where}`, replacements);
    return rows.map((r) => {
        const changed = r.action === 'edit';
        const at = changed ? r.new_at : r.recorded_at;
        const before = { at: r.recorded_at, second: secondOf(r.recorded_at), kind: r.kind, note: r.note };
        return { id: r.id, diveId: r.diveId, at, second: secondOf(at), kind: changed ? r.new_kind : r.kind, note: changed ? r.new_note : r.note, camera: r.camera, line: r.line, actor: r.actor,
            cancelled: r.cancelled, removed: r.action === 'remove', fromBridge: r.uid !== null, writtenBy: r.writtenBy, system: SYSTEM_KINDS.includes(r.kind),
            changedBy: changed || r.action === 'remove' ? r.edited_by : null, changedAt: changed || r.action === 'remove' ? r.edited_at : null, original: changed ? before : null, observations: r.observations };
    }).sort((a, b) => a.at - b.at || a.id - b.id);
}

const logOfDive = (diveId) => entriesOf('e.dive_id = :diveId', { diveId });

async function entry(diveId, id) {
    const [e] = await entriesOf('e.dive_id = :diveId AND e.id = :id', { diveId, id });
    if (!e) throw new LogError('There is no such entry in this dive\'s log.', 404);
    return e;
}

/** What was typed, checked: its words, its kind, and a second inside the dive. */
async function checked(diveId, { note, kind, second }) {
    const text = String(note ?? '').trim();
    if (!text) throw new LogError('Write the note.');
    if (!KINDS.includes(kind)) throw new LogError('A note is a crew note or a highlight.');
    if (!Number.isInteger(second)) throw new LogError('Say which second of the dive the note is for.');
    const [d] = await q('SELECT start_utc, end_utc FROM dives WHERE id = :diveId', { diveId });
    if (!d) throw new LogError('There is no such dive.', 404);
    if (d.start_utc && d.end_utc && (second < secondOf(d.start_utc) || second > secondOf(d.end_utc))) throw new LogError('That time is outside the dive.');
    return { text, at: new Date(EPOCH_2000_MS + second * 1000) };
}

/** Write a note in MARP. */
async function add(diveId, { note, kind = 'crew_note', second }, userId) {
    const { text, at } = await checked(diveId, { note, kind, second });
    const [row] = await q(`INSERT INTO dive_events (dive_id, recorded_at, kind, note, transect_id, created_by_user_id)
                           VALUES (:diveId, :at, :kind, :text, (SELECT id FROM transects WHERE dive_id = :diveId AND kind = 'survey' AND start_utc <= :at AND end_utc >= :at ORDER BY start_utc LIMIT 1), :userId)
                           RETURNING id`, { diveId, at, kind, text, userId });
    return entry(diveId, row.id);
}

/** Correct a note: its words, its kind or its time. The entry as the crew logged it is kept. */
async function edit(diveId, id, change, userId) {
    const now = await entry(diveId, id);
    if (now.system) throw new LogError('That entry records what Bridge did; change the line or the stop instead.');
    const want = { note: change.note ?? now.note, kind: change.kind ?? now.kind, second: change.second ?? now.second };
    // A kind Bridge has and MARP does not write (marine debris) can stay as it is.
    const { text, at } = await checked(diveId, { ...want, kind: want.kind === now.kind ? 'crew_note' : want.kind });
    // A time that was not moved keeps its fraction of a second.
    await q(`INSERT INTO dive_event_edits (event_id, action, recorded_at, kind, note, edited_by_user_id) VALUES (:id, 'edit', :at, :kind, :text, :userId) RETURNING id`,
        { id, at: want.second === now.second ? now.at : at, kind: want.kind, text, userId });
    return entry(diveId, id);
}

/** Take a note out of the log, or put it back as it was first logged. Either is one more edit. */
async function mark(diveId, id, action, userId) {
    const now = await entry(diveId, id);
    if (now.system) throw new LogError('That entry records what Bridge did and stays in the log.');
    await q('INSERT INTO dive_event_edits (event_id, action, edited_by_user_id) VALUES (:id, :action, :userId) RETURNING id', { id, action, userId });
    return entry(diveId, id);
}

/** Every change to an entry, oldest first, for the record. */
async function history(diveId, id) {
    await entry(diveId, id);
    return q(`SELECT d.action, d.recorded_at AS at, d.kind, d.note, d.edited_at AS "editedAt", u.name AS "editedBy" FROM dive_event_edits d
                LEFT JOIN users u ON u.user_id = d.edited_by_user_id WHERE d.event_id = :id ORDER BY d.id`, { id });
}

/** The dive's observations around an entry's time, nearest first, and which of them it is linked to. */
async function nearby(diveId, id, within = NEARBY_S) {
    const e = await entry(diveId, id);
    const linked = new Set(e.observations.map((o) => o.id));
    return (await q(`SELECT o.observation_id AS id, o."obsID" AS "obsId", o.comname AS name, o.count, s.type, o.observed_at AS at, o.video_source AS video
                       FROM observations o JOIN sessions s ON s.session_id = o.session_id JOIN transects x ON x.id = s.transect_id
                      WHERE x.dive_id = :diveId AND o.observed_at BETWEEN :from AND :to ORDER BY abs(extract(epoch FROM o.observed_at - :at)), o.observation_id LIMIT 50`,
    { diveId, at: e.at, from: new Date(e.at.getTime() - within * 1000), to: new Date(e.at.getTime() + within * 1000) }))
        .map((o) => ({ ...o, offsetS: Math.round((o.at - e.at) / 100) / 10, linked: linked.has(o.id) }));
}

/** Link an entry to one of its dive's observations, or take the link away. */
async function link(diveId, id, observationId, userId) {
    await entry(diveId, id);
    const [o] = await q(`SELECT x.dive_id FROM observations o JOIN sessions s ON s.session_id = o.session_id LEFT JOIN transects x ON x.id = s.transect_id WHERE o.observation_id = :observationId`, { observationId });
    if (!o) throw new LogError('There is no such observation.', 404);
    if (o.dive_id !== diveId) throw new LogError('That observation is on another dive.');
    await q('INSERT INTO dive_event_observations (event_id, observation_id, linked_by_user_id) VALUES (:id, :observationId, :userId) ON CONFLICT DO NOTHING RETURNING event_id', { id, observationId, userId });
    return entry(diveId, id);
}
async function unlink(diveId, id, observationId) {
    await entry(diveId, id);
    await q('DELETE FROM dive_event_observations WHERE event_id = :id AND observation_id = :observationId RETURNING event_id', { id, observationId });
    return entry(diveId, id);
}

/** The notes linked to an observation. */
const notesOf = async (observationId) => (await entriesOf('e.id IN (SELECT event_id FROM dive_event_observations WHERE observation_id = :observationId)', { observationId })).filter((e) => !e.removed);

module.exports = { LogError, SYSTEM_KINDS, KINDS, logOfDive, add, edit, mark, history, nearby, link, unlink, notesOf };
