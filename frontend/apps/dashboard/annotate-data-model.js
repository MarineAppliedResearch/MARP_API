/**
 * The data screen's rules (#418): which columns a session type shows, as the old program's data
 * screen chose them (FishWindow.setupColumnsBasedOnType), and where each row sits in its video so
 * the screen can follow the playhead.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /*
     * Patch cover is kept as a category, 1 to 4, not a percentage (biologists' walkthrough,
     * 2026-12-30), each a range of cover as they gave it.
     */
    const COVER_CATEGORIES = Object.freeze([
        { value: 1, range: '20–25 %', from: 20, to: 25 },
        { value: 2, range: '25–50 %', from: 25, to: 50 },
        { value: 3, range: '50–75 %', from: 50, to: 75 },
        { value: 4, range: '75–100 %', from: 75, to: 100 },
    ]);
    /* Video quality's four types, as the biologists name them (walkthrough, 2026-12-30). */
    const VIDEO_QUALITY = Object.freeze({
        'TYPE 1': 'Better than average', 'TYPE 2': 'Average', 'TYPE 3': 'Worse than average', 'TYPE 4': 'Largely unusable',
    });
    const coverOf = (v) => COVER_CATEGORIES.find((c) => c.value === Number(v)) || null;
    const qualityOf = (comname) => VIDEO_QUALITY[String(comname || '').trim().toUpperCase()] || null;

    const SUBSTRATES = Object.freeze([
        ['substrate_bedrock', 'Bedrock'], ['substrate_megaclast', 'Megaclast'], ['substrate_boulder', 'Boulder'],
        ['substrate_cobble', 'Cobble'], ['substrate_pebble', 'Pebble'], ['substrate_granule', 'Granule'],
        ['substrate_sand', 'Sand'], ['substrate_mud', 'Mud'], ['substrate_coral_reef', 'Coral reef'],
        ['substrate_coral_rubble', 'Coral rubble'], ['substrate_shell_hash', 'Shell hash'],
        ['substrate_shell_rubble', 'Shell rubble'], ['substrate_algal', 'Algal'],
    ]);

    /* The session type's kind, as the data screen treats it. */
    function kindOf(type) {
        const t = String(type || '');
        if (t === 'Substrate60Second') return 'substrate';
        if (/patch/i.test(t)) return 'patch';
        if (/videoquality/i.test(t)) return 'quality';
        if (/habitat/i.test(t)) return 'habitat';
        // Recorded as habitat is: a range, TC to ETC, no count or size.
        if (/rugosity/i.test(t)) return 'rugosity';
        if (/debris/i.test(t)) return 'debris';
        if (/fish/i.test(t)) return 'fish';
        if (/invert/i.test(t)) return 'invert';
        return 'other';
    }

    /*
     * The columns, in the old order: GoTo, Obs ID, Time Code, Frame, Tax Serial, Common Name,
     * Count, Sex, Coarse Size, ETC, Tax Review, Size Review, the substrates, Notes, Delete.
     * Each type hides what it hid there; habitat names its name column for what it holds.
     */
    function columnsFor(type) {
        const kind = kindOf(type);
        const hide = new Set({
            fish: ['substrates'],
            invert: ['sex', 'coarsesize', 'sizereview', 'substrates'],
            debris: ['sex', 'coarsesize', 'sizereview', 'substrates'],
            other: ['sex', 'coarsesize', 'sizereview', 'substrates'],
            habitat: ['sex', 'sizereview', 'frame', 'count', 'taxReview', 'taxserial', 'coarsesize', 'substrates'],
            quality: ['sex', 'sizereview', 'frame', 'count', 'taxReview', 'taxserial', 'coarsesize', 'substrates'],
            rugosity: ['sex', 'sizereview', 'frame', 'count', 'taxReview', 'taxserial', 'coarsesize', 'substrates'],
            patch: ['sex', 'sizereview', 'frame', 'count', 'taxReview', 'taxserial', 'substrates'],
            substrate: ['frame', 'sex', 'coarsesize', 'sizereview', 'count', 'etc'],
        }[kind]);
        const name = { habitat: 'Habitat', quality: 'Video quality', patch: 'Patch cover', rugosity: 'Rugosity' }[kind] || 'Common name';
        const all = [
            { key: 'goto', title: 'Go to' },
            { key: 'obsID', title: 'Obs ID' },
            { key: 'tc', title: 'Time code' },
            { key: 'frame', title: 'Frame' },
            { key: 'taxserial', title: 'Tax serial' },
            { key: 'comname', title: name },
            { key: 'count', title: 'Count' },
            { key: 'sex', title: 'Sex' },
            { key: 'coarsesize', title: kind === 'patch' ? 'Cover category' : 'Size' },
            { key: 'etc', title: 'ETC' },
            { key: 'taxReview', title: 'Tax review' },
            { key: 'sizereview', title: 'Size review' },
            ...(hide.has('substrates') ? [] : SUBSTRATES.map(([key, title]) => ({ key, title, substrate: true }))),
            { key: 'note', title: 'Notes' },
            { key: 'delete', title: '' },
        ];
        return all.filter((c) => !hide.has(c.key));
    }

    /*
     * The columns for what is on screen: every column any shown type has, in the old order, with
     * a Type column when more than one type is shown. Like the old screen, a habitat session that
     * already holds cover values shows them, whatever its type says.
     */
    function columnsShown(types, rows) {
        const shown = [...new Set((types || []).filter(Boolean))];
        if (!shown.length) return [];
        const keys = new Set();
        const titles = new Map();
        for (const type of shown) {
            for (const c of columnsFor(type)) {
                keys.add(c.key);
                // A shared name column is named for what it holds only when it holds one thing.
                if (!titles.has(c.key) || shown.length === 1) titles.set(c.key, c);
            }
            if (kindOf(type) === 'habitat' && (rows || []).some((r) => r.session_type === type && r.coarsesize != null)) {
                keys.add('coarsesize');
                titles.set('coarsesize', { key: 'coarsesize', title: '% Cover' });
            }
        }
        if (shown.length > 1) {
            titles.set('comname', { key: 'comname', title: 'Name' });
            if (titles.has('coarsesize') && shown.some((t) => kindOf(t) === 'fish')) titles.set('coarsesize', { key: 'coarsesize', title: 'Size' });
        }
        const order = columnsFor('Fish').map((c) => c.key);
        order.splice(order.indexOf('note'), 0, ...SUBSTRATES.map(([key]) => key));
        const out = order.filter((key) => keys.has(key)).map((key) => titles.get(key) || { key, title: key });
        if (shown.length > 1) out.splice(1, 0, { key: 'session_type', title: 'Type' });
        return out;
    }

    /*
     * A time code shows the time alone; its whole day and time is for hovering (biologists' walkthrough,
     * 2026-12-30). The day is the record's own, from when it was seen (UTC, as the clock is); an
     * ending time earlier in the day than its start ran past midnight, into the next day.
     */
    function dayAndTime(row, which) {
        const time = String((row && row[which]) || '').trim();
        if (!time || !row.observed_at) return time;
        const seen = new Date(row.observed_at);
        if (Number.isNaN(seen.getTime())) return time;
        let day = seen.toISOString().slice(0, 10);
        if (which === 'etc' && row.tc && time < String(row.tc).trim()) day = new Date(seen.getTime() + 86400000).toISOString().slice(0, 10);
        return `${day} ${time} UTC`;
    }

    /* "00:01:15.6000000" as seconds into the video. */
    function secondsOf(position) {
        const m = /^(?:(\d+)\.)?(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(position || '').trim());
        if (!m) return null;
        return Number(m[1] || 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
    }

    /* A clock reading, "23:15:16" or "1.00:00:04" past midnight, as seconds of the day. */
    function clockSeconds(text) {
        return secondsOf(text);
    }

    /*
     * Where a row is in its video: from its media position, for as long as its time code runs to
     * its ETC. A row with no ETC is a moment.
     */
    function spanOf(row) {
        const start = secondsOf(row.mediaPosition);
        if (start == null) return null;
        const tc = clockSeconds(row.tc);
        const etc = clockSeconds(row.etc);
        let length = tc != null && etc != null ? etc - tc : 0;
        if (length < 0) length += 86400;
        return { start, end: start + Math.max(0, length) };
    }

    /*
     * The rows the video is in at `t` seconds of `video`, and the one it last passed the start of
     * -- the old data screen's cyan rows and its current one.
     */
    function followed(rows, video, t) {
        const inside = new Set();
        let current = null;
        let best = -Infinity;
        if (!Number.isFinite(t)) return { inside, current };
        for (const row of rows || []) {
            if (row.video_source !== video) continue;
            const span = spanOf(row);
            if (!span) continue;
            if (span.start <= t + 0.04 && t <= span.end + 0.5) inside.add(row.observation_id);
            if (span.start <= t + 0.04 && span.start > best) { best = span.start; current = row.observation_id; }
        }
        return { inside, current };
    }

    /* The old order: by time code, then obs ID. */
    function byTime(a, b) {
        const ta = clockSeconds(a.tc);
        const tb = clockSeconds(b.tc);
        if (ta !== tb) return (ta ?? Infinity) - (tb ?? Infinity);
        return (a.obsID ?? 0) - (b.obsID ?? 0);
    }

    /* A typed ETC: hh:mm:ss, or blank for none. Anything else is refused. */
    function etcValue(text) {
        const t = String(text ?? '').trim();
        if (!t) return { ok: true, value: null };
        return /^\d{1,2}:\d{2}:\d{2}$/.test(t) ? { ok: true, value: t.padStart(8, '0') } : { ok: false };
    }

    const api = { COVER_CATEGORIES, VIDEO_QUALITY, coverOf, qualityOf, SUBSTRATES, kindOf, columnsFor, columnsShown, dayAndTime, secondsOf, spanOf, followed, byTime, etcValue };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateData = api;
}(typeof self !== 'undefined' ? self : this));
