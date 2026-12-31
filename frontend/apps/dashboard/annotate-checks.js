/**
 * The old program's checks (#418), ported from VIDEO_PROCESSING_GUI's ObservationQa.cs and the
 * data screen's ShortCountRowConverter, word for word where a processor reads them.
 *
 * Every rule warns; none blocks a save (Isaac, 2026-12-29: do what the old program does).
 * Pure, so the data screen and the species picker ask the same thing and the unit tier holds it.
 *
 * The old program named its session types one by one; the types added since (Hawaii, BVI) are
 * judged by their kind, as fish, inverts or habitat.
 *
 * Loaded by pages as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    const YOY = 999996;
    const SMALL_SCHOOLING_ROCKFISH = 32;
    const UI_ROCKFISH = 166705;
    const MINIMUM_FISH_SIZE = 5;
    /* California Sheephead, Kelp Greenling, Rock Wrasse (#235). */
    const SEX_REQUIRED = [170744, 167110, 170511];
    const NOT_SIZEABLE = 'Not Sizeable';
    const NO_ETC_NEEDED = 'No ETC Needed';
    const ETC_BEFORE_TC = 'ETC is earlier than TC';
    const OVERLAPPING = 'This substrate overlaps another record of the same substrate';
    // Video quality may not overlap at all, whatever the type (biologists' walkthrough, 2026-12-30).
    const QUALITY_OVERLAP = 'This video quality overlaps another video quality record';
    const isQuality = (type) => /videoquality/i.test(String(type || ''));
    const COMMA = 'Note has a comma; it becomes a semicolon when the row is next saved';

    const t = (type) => String(type || '');
    const isHabitatFamily = (type) => /habitat|patchcover|videoquality|rugosity/i.test(t(type));
    const isFish = (type) => /fish/i.test(t(type)) && !isHabitatFamily(type);
    const isInvert = (type) => /invert/i.test(t(type));
    const checksCounts = (type) => isFish(type) || isInvert(type);
    const checksTimes = (type) => checksCounts(type) || isHabitatFamily(type);
    const isHighlight = (comname) => String(comname ?? '').trim().toLowerCase() === 'highlight';

    /* "hh:mm:ss" or "d.hh:mm:ss" as seconds; never a bare number, which the day-rollover bug stored. */
    function timeOf(value) {
        const text = String(value ?? '').trim();
        if (!text.includes(':')) return null;
        const m = /^(?:(\d+)\.)?(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(text);
        if (!m) return null;
        return Number(m[1] || 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] || 0);
    }
    /* Something in it but no colon: the "1" the day-rollover bug wrote (#185). Blank is missing. */
    const isDamaged = (value) => { const text = String(value ?? '').trim(); return text.length > 0 && !text.includes(':'); };
    const noteSays = (note, ...phrases) => phrases.some((p) => String(note ?? '').toLowerCase().includes(p.toLowerCase()));
    const sizeOf = (value) => { const n = Number(String(value ?? '').trim()); return Number.isInteger(n) && n > 0 ? n : null; };
    const taxOf = (value) => { const n = parseInt(String(value ?? '').trim(), 10); return Number.isFinite(n) ? n : 0; };

    /* At most one size warning, most specific first (#236-#240). Fish sessions only. */
    function sizeWarning(type, taxserial, coarsesize, recordMax) {
        if (!isFish(type)) return null;
        const size = sizeOf(coarsesize);
        if (size == null) return null;
        const tax = taxOf(taxserial);
        if (tax === YOY && (size < 5 || size > 9)) return `YOY should be 5-9 cm, not ${size}`;
        if (tax === SMALL_SCHOOLING_ROCKFISH && (size < 10 || size > 15)) return `Small schooling rockfish should be 10-15 cm, not ${size}`;
        if (tax === UI_ROCKFISH && size < 10) return `UI rockfish should be at least 10 cm, not ${size}`;
        if (size < MINIMUM_FISH_SIZE) return `Fish should be at least ${MINIMUM_FISH_SIZE} cm, not ${size}`;
        if (Number.isFinite(recordMax) && recordMax > 0 && size > recordMax) return `${size} cm is bigger than this species' record of ${recordMax} cm`;
        return null;
    }

    function damagedWords(row) {
        const out = [];
        if (isDamaged(row.tc)) out.push(`TC '${String(row.tc).trim()}' lost its time (saved after midnight); re-enter it`);
        if (isDamaged(row.etc)) out.push(`ETC '${String(row.etc).trim()}' lost its time (saved after midnight); re-enter it`);
        return out;
    }

    /*
     * Everything wrong with one row, in words a processor can act on; empty when it passes.
     * `duplicate` and `overlaps` are worked out across the session (duplicateIds, overlappingIds).
     */
    function problems(row, type, { recordMax = null, duplicate = false, overlaps = false } = {}) {
        const start = timeOf(row.tc);
        const end = timeOf(row.etc);
        const comma = String(row.note ?? '').includes(',');
        // #298. A highlight is a stretch of video: only its times and its note are judged.
        if (isHighlight(row.comname)) {
            const out = damagedWords(row);
            if (end == null && !isDamaged(row.etc)) out.push('A highlight needs an end: press Stop HL');
            if (start != null && end != null && end <= start) out.push(ETC_BEFORE_TC);
            if (comma) out.push(COMMA);
            return out;
        }
        const out = damagedWords(row);
        if (isHabitatFamily(type)) {
            if (start == null && !isDamaged(row.tc)) out.push('Missing TC');
            if (end == null && !isDamaged(row.etc)) out.push('Missing ETC');
        }
        if (isFish(type) && SEX_REQUIRED.includes(taxOf(row.taxserial)) && !String(row.sex ?? '').trim()) out.push('Sex is required for this species');
        if (checksTimes(type) && start != null && end != null && start === end) out.push('TC and ETC are the same time');
        // #264. Compared as times: a span across midnight reads 23:50:00 to 1.00:05:00 and is greater.
        if (checksTimes(type) && start != null && end != null && end < start) out.push(ETC_BEFORE_TC);
        if (comma) out.push(COMMA);
        const size = sizeWarning(type, row.taxserial, row.coarsesize, recordMax);
        if (size) out.push(size);
        if (isFish(type) && sizeOf(row.coarsesize) == null && !noteSays(row.note, NOT_SIZEABLE, 'Not Sizable')) out.push(`Needs a size, or the note ${NOT_SIZEABLE}`);
        if (checksCounts(type) && end == null && !isDamaged(row.etc) && Number(row.count) > 10 && !noteSays(row.note, NO_ETC_NEEDED)) {
            out.push(`A count over 10 needs an ETC, or the note ${NO_ETC_NEEDED}`);
        }
        if (duplicate) out.push('The same species is recorded again in this second');
        if (overlaps) out.push(isQuality(type) ? QUALITY_OVERLAP : OVERLAPPING);
        return out;
    }

    /* The size a duplicate is matched on: the number, Not Sizeable, or none (#232). */
    const sizeGroup = (row) => { const n = sizeOf(row.coarsesize); return n != null ? String(n) : noteSays(row.note, NOT_SIZEABLE, 'Not Sizable') ? 'not sizeable' : ''; };

    /* The same species with its TC in the same whole second, of the same size group (#232). */
    function duplicateIds(rows, type) {
        const out = new Set();
        if (!checksCounts(type)) return out;
        const groups = new Map();
        for (const row of rows || []) {
            const tax = taxOf(row.taxserial);
            const tc = timeOf(row.tc);
            if (!tax || tc == null) continue;
            const key = `${tax}@${Math.floor(tc)}@${sizeGroup(row)}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(row.observation_id);
        }
        for (const ids of groups.values()) if (ids.length > 1) ids.forEach((id) => out.add(id));
        return out;
    }

    /* Habitat records of the same substrate sharing any time; touching ends do not count (#268). */
    function overlappingIds(rows, type) {
        const out = new Set();
        if (!isHabitatFamily(type)) return out;
        const groups = new Map();
        for (const row of rows || []) {
            const name = String(row.comname ?? '').trim().toLowerCase();
            const start = timeOf(row.tc);
            const end = timeOf(row.etc);
            if (!name || isHighlight(name) || start == null || end == null || end <= start) continue;
            // Habitat may overlap another habitat; video quality may overlap nothing.
            const key = isQuality(type) ? 'video quality' : name;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push({ id: row.observation_id, start, end });
        }
        for (const group of groups.values()) {
            for (let i = 0; i < group.length; i += 1) {
                for (let j = i + 1; j < group.length; j += 1) {
                    if (group[i].id !== group[j].id && group[i].start < group[j].end && group[j].start < group[i].end) { out.add(group[i].id); out.add(group[j].id); }
                }
            }
        }
        return out;
    }

    /* The orange row: counted fewer than the whole seconds it spans, inclusively (#234). */
    function shortCount(row, type) {
        if (isHabitatFamily(type) || isHighlight(row.comname)) return false;
        const start = timeOf(row.tc);
        const end = timeOf(row.etc);
        const count = Number(row.count);
        if (start == null || end == null || !Number.isFinite(count) || count === 0) return false;
        let span = Math.floor(end) - Math.floor(start);
        if (span < 0) span += 86400;
        return count < span + 1;
    }

    /*
     * Where a video quality session leaves its line uncovered (walkthrough, 2026-12-30): every
     * stretch of at least a second between `from` and `to` that no record spans. Times are seconds
     * of the day, as TC and ETC are; a line running past midnight is counted on from its start.
     *
     * @returns {Array<[number, number]>} The gaps, earliest first, as seconds of the day.
     */
    function qualityGaps(rows, from, to) {
        const f = Number(from);
        const day = 86400;
        const on = (x) => ((x - f) % day + day) % day;
        const length = to == null || !Number.isFinite(Number(to)) ? null : on(Number(to)) || day;
        const spans = (rows || []).map((r) => [timeOf(r.tc), timeOf(r.etc)])
            .filter(([a, b]) => a != null && b != null)
            .map(([a, b]) => { const x = on(a); let y = on(b); if (y < x) y += day; return [x, y]; })
            .sort((a, b) => a[0] - b[0]);
        const gaps = [];
        let reached = 0;
        for (const [a, b] of spans) {
            if (length != null && a >= length) break;
            if (a - reached >= 1) gaps.push([reached, a]);
            reached = Math.max(reached, b);
        }
        if (length != null && length - reached >= 1) gaps.push([reached, length]);
        return gaps.map(([a, b]) => [(a + f) % day, (b + f) % day]);
    }

    /* A session's rows judged together: observation id -> { problems, short }. */
    function checkSession(rows, type, recordMaxFor) {
        const dup = duplicateIds(rows, type);
        const over = overlappingIds(rows, type);
        const out = new Map();
        for (const row of rows || []) {
            const recordMax = recordMaxFor ? recordMaxFor(row.taxserial) : null;
            out.set(row.observation_id, {
                problems: problems(row, type, { recordMax, duplicate: dup.has(row.observation_id), overlaps: over.has(row.observation_id) }),
                short: shortCount(row, type),
            });
        }
        return out;
    }

    const api = { problems, sizeWarning, duplicateIds, overlappingIds, shortCount, checkSession, qualityGaps, timeOf, NOT_SIZEABLE, NO_ETC_NEEDED };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateChecks = api;
}(typeof self !== 'undefined' ? self : this));
