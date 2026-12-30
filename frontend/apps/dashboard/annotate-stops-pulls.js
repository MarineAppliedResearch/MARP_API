/**
 * The old program's stops-and-pulls import (#418), ported from VIDEO_PROCESSING_GUI's
 * StopPullImport.cs and the parts of FishWindow.importStopPulls that are rules rather than UI.
 *
 * Reads the field log of stops, pulls and off-transect segments, exported from Access as a
 * CSV, and works out which habitat records it should become in the open session. No UI and
 * no network: given the file, the session and the video, it returns a plan the screen shows
 * and saves. Faithful on purpose; stops and pulls will be done differently in MARP later.
 *
 * Loaded by pages as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    const DAY_MS = 86400000;
    /* Columns the import cannot work without. Note is optional. */
    const REQUIRED_COLUMNS = ['Dive', 'Line', 'BTC', 'ETC', 'Type'];
    /* The first part of Type -> the Habitat list item. "Off" and "Off transect" are one thing. */
    const TYPE_TO_ITEM = { pull: 'Pull', stop: 'Stop', off: 'Off Transect', 'off transect': 'Off Transect' };
    /* The caller's refusals, in the old program's words, so the screen says the same. */
    const HABITAT_ONLY = 'Stops and pulls can only be imported into a habitat session.';
    const NEEDS_SYNC = 'Sync the video time to the clock burnt into the video first, then drop the file again.';

    const s = (v) => (v == null ? '' : String(v));

    /*
     * RFC 4180, which is what Access writes: quoted fields may hold commas and line breaks,
     * and a quote inside one is doubled (Thruster ""lock out""). Char for char as splitCsv.
     */
    function splitCsv(text) {
        const records = [];
        let current = [];
        let value = '';
        let quoted = false;
        for (let i = 0; i < text.length; i += 1) {
            const c = text[i];
            if (quoted) {
                if (c === '"') {
                    if (text[i + 1] === '"') { value += '"'; i += 1; } else quoted = false;
                } else value += c;
                continue;
            }
            if (c === '"') quoted = true;
            else if (c === ',') { current.push(value); value = ''; }
            else if (c === '\r' || c === '\n') {
                // \r\n is one break, not a blank record between two.
                if (c === '\r' && text[i + 1] === '\n') i += 1;
                current.push(value); value = '';
                records.push(current); current = [];
            } else value += c;
        }
        // The last record, when the file does not end with a newline.
        if (value.length > 0 || current.length > 0) { current.push(value); records.push(current); }
        return records;
    }

    /*
     * The export's rows, by header name, so column order and extra columns do not matter.
     * Throws when the file is not the export: an import that matches nothing looks like it worked.
     */
    function parse(csvText) {
        const records = splitCsv(s(csvText));
        if (records.length === 0) throw new Error('The file is empty.');
        // Access writes no BOM, Excel does; either way it is not part of the name.
        const column = new Map();
        records[0].forEach((h, i) => {
            const name = h.trim().replace(/^\uFEFF+/, '').toLowerCase();
            if (!column.has(name)) column.set(name, i);
        });
        const missing = REQUIRED_COLUMNS.filter((c) => !column.has(c.toLowerCase()));
        if (missing.length) throw new Error(`This does not look like the stops/pulls export. Missing column(s): ${missing.join(', ')}.`);
        const field = (fields, name) => { const i = column.get(name); return i == null || i >= fields.length ? '' : s(fields[i]); };
        const rows = [];
        for (let r = 1; r < records.length; r += 1) {
            const fields = records[r];
            // A trailing newline gives one empty field; that is not a row.
            if (fields.every((f) => !f.trim())) continue;
            rows.push({
                fileLine: r + 1,
                dive: field(fields, 'dive'), line: field(fields, 'line'),
                btc: field(fields, 'btc'), etc: field(fields, 'etc'),
                type: field(fields, 'type'), note: field(fields, 'note'),
            });
        }
        return rows;
    }

    /*
     * The file's bytes as text. Access writes the system code page unless told otherwise, so a
     * note with an accent arrives in Windows-1252: UTF-8 strictly first, as readTextFile does.
     */
    function decode(bytes) {
        try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { return new TextDecoder('windows-1252').decode(bytes); }
    }

    /* The Habitat item a Type is recorded as: its first part only, so "Pull/stop" is a Pull. */
    function itemForType(type) {
        const first = s(type).split('/')[0].trim().toLowerCase();
        return Object.prototype.hasOwnProperty.call(TYPE_TO_ITEM, first) ? TYPE_TO_ITEM[first] : null;
    }

    const hms = (h, m, sec) => (h > 23 || m > 59 || sec >= 60 ? null : Math.floor(((h * 60 + m) * 60 + sec) * 1000));

    /*
     * A time of day as milliseconds, or null. Access attaches its zero date to a time-only
     * field, so BTC arrives as "12/30/1899 19:38:20"; only the time is real. A plain time and
     * the 12-hour form are accepted too, as DateTime.TryParse does.
     */
    function timeOfDay(text) {
        const t = s(text).trim();
        if (!t) return null;
        const m = /^(?:(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})[ T]+)?(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?\s*([AaPp][Mm])?$/.exec(t);
        if (!m) return null;
        let h = Number(m[1]);
        if (m[4]) {
            if (h < 1 || h > 12) return null;
            h = (h % 12) + (/p/i.test(m[4]) ? 12 : 0);
        }
        return hms(h, Number(m[2]), Number(m[3] || 0));
    }

    /* A stored tc as milliseconds: "hh:mm[:ss[.f]]" or "d.hh:mm:ss"; never a bare number. */
    function timeCode(text) {
        const m = /^(?:(\d+)\.)?(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(s(text).trim());
        if (!m) return null;
        const ms = hms(Number(m[2]), Number(m[3]), Number(m[4] || 0));
        return ms == null ? null : Number(m[1] || 0) * DAY_MS + ms;
    }

    /* tc/etc the way the buttons write them: "hh:mm:ss", or "d.hh:mm:ss" past a day. Whole seconds. */
    function formatTimeCode(ms) {
        const total = Math.floor(ms / 1000);
        const two = (n) => String(n).padStart(2, '0');
        const d = Math.floor(total / 86400);
        const body = `${two(Math.floor(total / 3600) % 24)}:${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
        return d > 0 ? `${d}.${body}` : body;
    }

    /* .NET's Math.Round: a half goes to the even number. */
    function roundHalfEven(x) {
        const r = Math.round(x);
        return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
    }

    /* The time of day on the day nearest the reference, never before day zero. */
    function placeNear(tod, reference) {
        return tod + Math.max(0, roundHalfEven((reference - tod) / DAY_MS)) * DAY_MS;
    }

    /* Lines are names as well as numbers (MiddleRun, EXP_1); "02" is still dive 2. */
    function sameIdentifier(a, b) {
        const x = s(a).trim();
        const y = s(b).trim();
        if (x.toLowerCase() === y.toLowerCase()) return true;
        return /^[+-]?\d+$/.test(x) && /^[+-]?\d+$/.test(y) && Number(x) === Number(y);
    }

    /*
     * The clock at the video's first frame, as milliseconds into the day it starts on. The old
     * program had a hand-set sync; MARP knows the recording's start, in UTC.
     */
    function clockOrigin({ videoStartUtc, clockStart }) {
        if (videoStartUtc != null && videoStartUtc !== '') {
            // A string with no zone would be read as local time; the recording's start is UTC.
            const text = typeof videoStartUtc === 'string' && !/(Z|[+-]\d{2}:?\d{2})$/i.test(videoStartUtc.trim()) ? `${videoStartUtc.trim()}Z` : videoStartUtc;
            const ms = new Date(text).getTime();
            if (Number.isFinite(ms)) return ((ms % DAY_MS) + DAY_MS) % DAY_MS;
        }
        if (typeof clockStart === 'number' && Number.isFinite(clockStart)) return Math.round(clockStart * 1000);
        if (typeof clockStart === 'string') return timeCode(clockStart);
        return null;
    }

    /* Habitat list names, from an array of names or a name -> taxserial object; lower-cased keys. */
    function habitatIndex(habitatNames) {
        const index = new Map();
        if (Array.isArray(habitatNames)) habitatNames.forEach((n) => index.set(s(n).trim().toLowerCase(), null));
        else if (habitatNames && typeof habitatNames === 'object') Object.entries(habitatNames).forEach(([n, tax]) => index.set(n.trim().toLowerCase(), tax ?? null));
        return index;
    }

    /*
     * Which rows become records in this session, and what each one is.
     *   habitatNames  the Habitat list: names, or name -> taxserial
     *   existing      [{ comname, tc }] of every record already in the session
     *   videoStartUtc the recording's first frame (ISO, Date or epoch ms), or
     *   clockStart    the clock at the first frame ("hh:mm:ss" or seconds)
     *   videoLengthS  the video's length; 0 or missing when unknown
     *   dive, line    the session's; rows for other dives and lines are counted, not judged
     */
    function plan(rows, { habitatNames, existing = [], videoStartUtc, clockStart, videoLengthS, dive, line } = {}) {
        const origin = clockOrigin({ videoStartUtc, clockStart });
        // Every time in the file is on the burnt-in clock; without it nothing can be placed.
        if (origin == null) throw new Error(NEEDS_SYNC);
        const lengthMs = Number(videoLengthS) > 0 ? Math.round(Number(videoLengthS) * 1000) : 0;
        const items = habitatIndex(habitatNames);
        const out = { add: [], skipped: [], duplicates: [], otherLines: 0 };
        // Rows planned from this file count as existing too: the same row twice is one record.
        const taken = [];
        for (const e of existing || []) {
            const tc = timeCode(e && e.tc);
            if (tc != null) taken.push({ comname: s(e.comname).trim().toLowerCase(), tc });
        }
        // The middle of the video on the clock. Each time of day goes on the day nearest it,
        // which carries a segment after midnight UTC onto the next day rather than 24 hours early.
        const reference = origin + Math.floor(lengthMs / 2);
        const skip = (list, row, reason) => list.push({ row, reason });
        for (const row of rows || []) {
            // The brief's callers may not pass a dive or line; only filter on what was given.
            if ((dive != null && !sameIdentifier(row.dive, dive)) || (line != null && !sameIdentifier(row.line, line))) { out.otherLines += 1; continue; }
            const comname = itemForType(row.type);
            if (comname == null) { skip(out.skipped, row, `type '${s(row.type)}' is not Pull, Stop or Off`); continue; }
            if (!items.has(comname.toLowerCase())) { skip(out.skipped, row, `'${comname}' is not on the Habitat list`); continue; }
            const startOfDay = timeOfDay(row.btc);
            if (startOfDay == null) { skip(out.skipped, row, `BTC '${s(row.btc)}' is not a time`); continue; }
            const endOfDay = timeOfDay(row.etc);
            if (endOfDay == null) { skip(out.skipped, row, `ETC '${s(row.etc)}' is not a time`); continue; }
            const start = placeNear(startOfDay, reference);
            // ETC belongs to the same segment, so it is the first time after BTC.
            let end = start - startOfDay + endOfDay;
            if (end < start) end += DAY_MS;
            const mediaStart = start - origin;
            const mediaEnd = end - origin;
            // Unknown length: only the start of the video can be checked.
            if (mediaStart < 0 || (lengthMs > 0 && mediaEnd > lengthMs)) {
                skip(out.skipped, row, `${formatTimeCode(start)}-${formatTimeCode(end)} is not inside this video`);
                continue;
            }
            // On time of day: an earlier tc may lack the day the clock has since gained.
            const key = comname.toLowerCase();
            if (taken.some((t) => t.comname === key && t.tc % DAY_MS === start % DAY_MS)) {
                skip(out.duplicates, row, `${comname} at ${formatTimeCode(start)} is already in the session`);
                continue;
            }
            out.add.push({
                row, comname, taxserial: items.get(key),
                startS: mediaStart / 1000, endS: mediaEnd / 1000,
                tc: formatTimeCode(start), etc: formatTimeCode(end),
                // Trimmed when planned, commas to semicolons when saved (cleanNote, #244).
                note: s(row.note).trim().replace(/,/g, ';'),
            });
            taken.push({ comname: key, tc: start });
        }
        // In video order, so the session's obsIDs run the way the video does. Stable, as LINQ's is.
        out.add.sort((a, b) => a.startS - b.startS);
        return out;
    }

    /* What the confirmation shows, as describePlan counts it: per item, duplicates, problems, others. */
    function summary(planned) {
        const byComname = [];
        for (const a of planned.add) {
            const group = byComname.find((g) => g.comname === a.comname);
            if (group) group.count += 1; else byComname.push({ comname: a.comname, count: 1 });
        }
        return {
            add: planned.add.length,
            byComname,
            duplicates: planned.duplicates.length,
            skipped: planned.skipped.length,
            problems: planned.skipped.map((p) => ({ fileLine: p.row.fileLine, reason: p.reason })),
            otherLines: planned.otherLines,
        };
    }

    const api = { parse, decode, plan, summary, itemForType, timeOfDay, formatTimeCode, REQUIRED_COLUMNS, HABITAT_ONLY, NEEDS_SYNC };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateStopsPulls = api;
}(typeof self !== 'undefined' ? self : this));
