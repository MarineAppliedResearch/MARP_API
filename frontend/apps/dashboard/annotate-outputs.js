/**
 * The old program's outputs (#418), ported from VIDEO_PROCESSING_GUI: Export Data (Functions.toCsv),
 * Compare With Other Processors (HabitatComparison.cs, ObservationComparison.cs and their windows)
 * and the Test Line Summary (TestLineSummary.cs, TestLineSummaryWorkbook.cs).
 *
 * Pure: sessions in, numbers and files out. The screens draw them; this decides them, so the
 * unit tier holds the rules, as it did in the old program's tests.
 *
 * A session here is `{ session_id, type, user: { name }, observations: [...] }`, the observations
 * as GET /api/v2/observations/bySessionID/:id returns them. Times come back in seconds.
 *
 * Loaded by pages as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    const DAY = 86400;

    /* -------------------------------------------------------------------------------------------
     * Reading rows
     * ----------------------------------------------------------------------------------------- */

    const textOf = (value) => (value == null ? '' : String(value).trim());
    /* The old program compared names with OrdinalIgnoreCase; upper case is what that folds to. */
    const fold = (value) => textOf(value).toUpperCase();
    const ordinalIgnoreCase = (a, b) => { const x = fold(a); const y = fold(b); return x < y ? -1 : x > y ? 1 : 0; };
    const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const isHighlight = (comname) => fold(comname) === 'HIGHLIGHT';
    /* Loops rather than Math.min(...): machine output can be more rows than a call takes arguments. */
    const least = (values) => values.reduce((m, v) => (v < m ? v : m), Infinity);
    const most = (values) => values.reduce((m, v) => (v > m ? v : m), -Infinity);
    /* "-1" is the empty-session placeholder's taxserial, not a species. */
    const cleanTaxserial = (value) => { const text = textOf(value); return text === '-1' ? '' : text; };

    /*
     * .NET TimeSpan text as seconds: "hh:mm[:ss[.fffffff]]", optionally "d." in front and a sign.
     * No colon is never a time: a bare number is the damaged write of #185.
     */
    function clockOf(value) {
        const text = textOf(value);
        if (!text.includes(':')) return null;
        const m = /^(-)?(?:(\d+)\.)?(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,7}))?)?$/.exec(text);
        if (!m) return null;
        const hours = Number(m[3]);
        const minutes = Number(m[4]);
        const seconds = Number(m[5] || 0);
        // TimeSpan.TryParse refuses an out-of-range part rather than carrying it.
        if (hours > 23 || minutes > 59 || seconds > 59) return null;
        const total = Number(m[2] || 0) * DAY + hours * 3600 + minutes * 60 + seconds + Number(`0.${m[6] || 0}`);
        return m[1] ? -total : total;
    }

    /* Seconds as the old windows printed them: TimeSpan "c", whole seconds, "d." past a day. */
    function clock(seconds) {
        if (!Number.isFinite(seconds)) return '';
        const sign = seconds < 0 ? '-' : '';
        let whole = Math.trunc(Math.abs(seconds));
        const days = Math.floor(whole / DAY);
        whole -= days * DAY;
        const two = (n) => String(n).padStart(2, '0');
        const body = `${two(Math.floor(whole / 3600))}:${two(Math.floor((whole % 3600) / 60))}:${two(whole % 60)}`;
        return `${sign}${days ? `${days}.` : ''}${body}`;
    }

    /* As the old windows rounded a share: "0" format, so 0.875 reads 88%. */
    const percent = (share) => `${Math.round(share * 100)}%`;

    /* Double.TryParse with NumberStyles.Float: no hex, no thousands, blank fails. */
    function parseNumber(value) {
        const text = textOf(value);
        if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) return null;
        return Number(text);
    }

    /* How many animals a row stands for: blank, nonsense and below one all read as one. */
    function parseCount(value) {
        const n = parseNumber(value);
        return n == null || n < 1 ? 1 : Math.trunc(n);
    }

    /* Centimetres. -1, 0 and blank all mean the processor did not size it. */
    function parseSize(value) {
        const n = parseNumber(value);
        return n == null || n <= 0 ? -1 : n;
    }

    const processorOf = (session) => {
        const name = session && session.user && session.user.name;
        return name == null ? '(unknown)' : String(name);
    };
    /* The label the old windows put against each session. */
    const labelOf = (session) => `${processorOf(session)} (session ${session.session_id})`;
    const observationsOf = (session) => (session && Array.isArray(session.observations) ? session.observations : []);

    /* -------------------------------------------------------------------------------------------
     * Which sessions are compared
     * ----------------------------------------------------------------------------------------- */

    const same = (a, b) => fold(a) === fold(b);

    /*
     * Which comparison a session type has, and which other types it is compared with. A small
     * table, as ObservationComparison.sessionTypeMatches: invert sessions were made under two words.
     */
    function comparisonKind(type) {
        if (same(type, 'Habitat')) return 'habitat';
        if (['Fish', 'GULF_Fish', 'Invert', 'GULF_Inverts'].some((t) => same(type, t))) return 'observations';
        return null;
    }

    function comparedWith(type, otherType) {
        if (same(type, 'Habitat')) return same(otherType, 'Habitat');
        if (same(type, 'Fish')) return same(otherType, 'Fish');
        if (same(type, 'GULF_Fish')) return same(otherType, 'GULF_Fish');
        if (same(type, 'Invert')) return same(otherType, 'Invert') || same(otherType, 'Inverts');
        if (same(type, 'GULF_Inverts')) return same(otherType, 'GULF_Inverts');
        return false;
    }

    /* Every session on the project, dive and line, whatever its type; dive and line are typed by hand. */
    const sameTestLine = (dive, line, otherDive, otherLine) => same(dive, otherDive) && same(line, otherLine);

    /* -------------------------------------------------------------------------------------------
     * Export Data
     * ----------------------------------------------------------------------------------------- */

    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const blank = (value) => value == null || String(value).trim() === '';

    /*
     * The rows as CSV, every field quoted, as the old export did, and CRLF as Windows wrote it.
     * `columns` is a list of keys, or of { key, label }. Rows with nothing in any column, and the
     * empty-session placeholder (observation_id -1), are left out: they were filler in the old file.
     */
    function toCsv(rows, columns) {
        const cols = (columns || []).map((c) => (typeof c === 'string' ? { key: c, label: c } : { key: c.key, label: c.label ?? c.key }));
        if (cols.length === 0) return '';
        const lines = [cols.map((c) => quote(c.label)).join(',')];
        for (const row of rows || []) {
            if (!row || String(row.observation_id) === '-1') continue;
            const values = cols.map((c) => row[c.key]);
            if (values.every(blank)) continue;
            lines.push(values.map((v) => (v == null ? '' : quote(v))).join(','));
        }
        return `${lines.join('\r\n')}\r\n`;
    }

    /* -------------------------------------------------------------------------------------------
     * Compare With Other Processors: habitat
     * ----------------------------------------------------------------------------------------- */

    /* Top to bottom, as the old strip draws them; the fixed lanes come first wherever items are listed. */
    const FIXED_LANES = Object.freeze([['Cobble'], ['Boulder'], ['Sand', 'Mud'], ['Rock'], ['Stop', 'Pull', 'Off Transect']]);
    const FIXED_ITEMS = FIXED_LANES.flat();

    /* The finished habitat records among a session's rows; the placeholder and highlights drop out. */
    function habitatSpans(rows) {
        const spans = [];
        for (const row of rows || []) {
            const start = clockOf(row && row.tc);
            const end = clockOf(row && row.etc);
            if (start == null || end == null || isHighlight(row.comname)) continue;
            spans.push({ observation_id: row.observation_id, obsID: textOf(row.obsID), name: textOf(row.comname), start, end });
        }
        return spans;
    }

    /*
     * Whole seconds, end exclusive. An end hours before its start crossed midnight; one only
     * seconds before is an entry slip and stays before its start, covering nothing.
     */
    const endSeconds = (span) => Math.trunc(span.end < span.start - 12 * 3600 ? span.end + DAY : span.end);

    /* Shared items over the items either marked, averaged over every pair of sessions. */
    function meanPairwiseOverlap(sets) {
        if (sets.length < 2) return 1;
        let total = 0;
        let pairs = 0;
        for (let i = 0; i < sets.length; i += 1) {
            for (let j = i + 1; j < sets.length; j += 1) {
                let shared = 0;
                let either = sets[j].size;
                for (const key of sets[i].keys()) {
                    either += 1;
                    if (sets[j].has(key)) { shared += 1; either -= 1; }
                }
                // Neither marked anything here, which is not a disagreement.
                total += either === 0 ? 1 : shared / either;
                pairs += 1;
            }
        }
        return total / pairs;
    }

    /* HabitatComparison.compare: each second judged on the set of items each session has running. */
    function compareSpans(entries) {
        const result = { rangeStart: 0, rangeEnd: 0, disagreements: [], agreementByItem: [], identical: 0, overlap: 0 };
        const named = entries.map((e) => e.spans.filter((s) => textOf(s.name) !== ''));
        const all = named.flat();
        if (all.length === 0) return result;

        const first = least(all.map((s) => Math.trunc(s.start)));
        const last = most(all.map(endSeconds));
        result.rangeStart = first;
        result.rangeEnd = last;

        const anyone = new Map();
        const everyone = new Map();
        let agreeing = 0;
        let recorded = 0;
        let runStart = -1;
        let runOverlap = 0;
        let overlapTotal = 0;

        for (let second = first; second < last; second += 1) {
            const sets = named.map((spans) => {
                const running = new Map();
                for (const span of spans) {
                    if (second >= Math.trunc(span.start) && second < endSeconds(span)) {
                        const key = fold(span.name);
                        if (!running.has(key)) running.set(key, textOf(span.name));
                    }
                }
                return running;
            });
            const union = new Map();
            for (const set of sets) for (const [key, name] of set) if (!union.has(key)) union.set(key, name);
            const sameSet = sets.every((s) => s.size === sets[0].size && [...s.keys()].every((k) => sets[0].has(k)));

            for (const [key, name] of union) {
                if (!anyone.has(key)) anyone.set(key, { name, seconds: 0 });
                anyone.get(key).seconds += 1;
                if (sets.every((s) => s.has(key))) everyone.set(key, (everyone.get(key) || 0) + 1);
            }

            const overlap = meanPairwiseOverlap(sets);
            if (union.size > 0) {
                recorded += 1;
                overlapTotal += overlap;
                if (sameSet) agreeing += 1;
            }

            // A second nobody recorded anything in is not a disagreement. A run is also cut where
            // its degree changes, so a stretch is never shaded by an average of two disagreements.
            const disagrees = union.size > 0 && !sameSet;
            if (runStart >= 0 && (!disagrees || Math.abs(overlap - runOverlap) > 1e-9)) {
                result.disagreements.push({ start: runStart, end: second, overlap: runOverlap });
                runStart = -1;
            }
            if (disagrees && runStart < 0) { runStart = second; runOverlap = overlap; }
        }
        if (runStart >= 0) result.disagreements.push({ start: runStart, end: last, overlap: runOverlap });

        // The fixed lanes first, in their own spelling, then the rest as they were first met.
        const order = FIXED_ITEMS.filter((item) => anyone.has(fold(item)))
            .concat([...anyone.keys()].filter((key) => !FIXED_ITEMS.some((f) => fold(f) === key)).map((key) => anyone.get(key).name));
        result.agreementByItem = order.map((item) => {
            const key = fold(item);
            return { item, agreement: (everyone.get(key) || 0) / anyone.get(key).seconds };
        });
        result.identical = recorded === 0 ? 1 : agreeing / recorded;
        result.overlap = recorded === 0 ? 1 : overlapTotal / recorded;
        return result;
    }

    /* The items the sessions recorded: the fixed lanes first, in their spelling, then the rest sorted. */
    function habitatItems(entries) {
        const present = new Map();
        for (const e of entries) for (const s of e.spans) if (textOf(s.name) && !present.has(fold(s.name))) present.set(fold(s.name), textOf(s.name));
        const ordered = [];
        for (const item of FIXED_ITEMS) if (present.delete(fold(item))) ordered.push(item);
        return ordered.concat([...present.values()].sort(ordinalIgnoreCase));
    }

    /*
     * The habitat comparison as the old window showed it. `items` narrows it to some habitats and
     * `ticked` to some session ids; both default to everything. The strips keep the clock range of
     * every session, ticked or not, so they do not jump about as boxes are ticked.
     *
     * Returns { strips, items, selected, range, comparing, of, notice, rangeStart, rangeEnd,
     * disagreements: [{ start, end, overlap }], agreementByItem: [{ item, agreement }],
     * overlap (the header's Overlap), identical (its Identical), summary }.
     */
    function compareHabitat(sessions, { items = null, ticked = null } = {}) {
        const strips = (sessions || []).map((s) => ({ session_id: s.session_id, label: labelOf(s), spans: habitatSpans(observationsOf(s)) }));
        const whole = compareSpans(strips);
        const listed = habitatItems(strips);
        const wanted = items == null ? null : new Set(items.map(fold));
        const selected = wanted == null ? listed : listed.filter((i) => wanted.has(fold(i)));
        const on = ticked == null ? strips : strips.filter((s) => ticked.includes(s.session_id));
        const out = {
            strips, items: listed, selected, range: { start: whole.rangeStart, end: whole.rangeEnd },
            comparing: on.length, of: strips.length, notice: null,
            rangeStart: 0, rangeEnd: 0, disagreements: [], agreementByItem: [], overlap: 0, identical: 0, summary: '',
        };
        if (selected.length === 0) { out.notice = 'Tick at least one habitat to compare.'; return out; }
        if (on.length < 2) { out.notice = 'Tick at least two sessions to compare.'; return out; }

        // Narrowed by taking the other habitats' records away, so the figures are about the ticked ones.
        const keep = new Set(selected.map(fold));
        const result = compareSpans(on.map((s) => ({ ...s, spans: s.spans.filter((sp) => keep.has(fold(sp.name))) })));
        Object.assign(out, result);
        out.summary = `Clock ${clock(out.range.start)} to ${clock(out.range.end)}    Comparing ${on.length} of ${strips.length}    `
            + `${selected.length === listed.length ? 'All habitats' : selected.join(', ')}    Overlap ${percent(result.overlap)}    Identical ${percent(result.identical)}`;
        return out;
    }

    /* -------------------------------------------------------------------------------------------
     * Compare With Other Processors: fish and inverts
     * ----------------------------------------------------------------------------------------- */

    /* The weights, as the old program set them pending tuning. */
    const WEIGHTS = Object.freeze({ miss: 1.0, species: 0.5, time: 0.15, size: 0.2, oneSized: 0.1, count: 0.3 });
    /* The matching window's slider. */
    const WINDOW = Object.freeze({ min: 0.5, max: 10, step: 0.5, default: 2 });
    const BIN_SECONDS = 5;
    /* Animals in one run the exact matching takes on; denser runs (machine output) go greedy. */
    const EXACT_LIMIT = 400;

    /* A value for the slider: clamped, and snapped to its half-second ticks. */
    function snapWindow(seconds) {
        const n = Number(seconds);
        if (!Number.isFinite(n)) return WINDOW.default;
        return Math.min(WINDOW.max, Math.max(WINDOW.min, Math.round(n / WINDOW.step) * WINDOW.step));
    }

    /*
     * One row as a mark on the clock, or null with no usable time. actualPosition carries the
     * fraction of a second, so it is preferred; tc is the fallback.
     */
    function readObservation(row) {
        if (!row) return null;
        let time = clockOf(row.actualPosition);
        if (time == null) time = clockOf(row.tc);
        if (time == null) return null;
        const size = parseSize(row.coarsesize);
        return {
            observation_id: row.observation_id, obsID: textOf(row.obsID), name: textOf(row.comname),
            taxserial: cleanTaxserial(row.taxserial), time, count: parseCount(row.count), size, sized: size > 0,
        };
    }

    /* Taxserials settle it when both carry one; otherwise the common name is all there is. */
    function sameSpecies(a, b) {
        if (a.taxserial !== '' && b.taxserial !== '') return fold(a.taxserial) === fold(b.taxserial);
        return a.name !== '' && fold(a.name) === fold(b.name);
    }

    /* What a matched pair disagrees about, in the weights above. */
    function penaltyOf(a, b, windowSeconds) {
        let penalty = 0;
        if (!sameSpecies(a, b)) penalty += WEIGHTS.species;
        penalty += WEIGHTS.time * Math.min(1, Math.abs(a.time - b.time) / windowSeconds);
        if (a.sized && b.sized) {
            const larger = Math.max(a.size, b.size);
            penalty += Math.min(WEIGHTS.size, (WEIGHTS.size * Math.abs(a.size - b.size)) / larger);
        } else if (a.sized !== b.sized) {
            // One judged the footage sizeable and the other did not.
            penalty += WEIGHTS.oneSized;
        }
        // Charged for chunking the same animals differently, on top of any left unmatched.
        if (a.count !== b.count) penalty += (WEIGHTS.count * Math.abs(a.count - b.count)) / Math.max(a.count, b.count);
        return penalty;
    }

    const reachable = (a, b, windowSeconds) => Math.abs(a.time - b.time) <= windowSeconds;

    /* Every row as the animals it stands for, in time order: the unit everything else uses. */
    function expand(rows) {
        const animals = [];
        const ordered = rows.map((row, i) => ({ row, i })).sort((x, y) => x.row.time - y.row.time || x.i - y.i);
        for (const { row } of ordered) for (let k = 0; k < Math.max(1, row.count); k += 1) animals.push(row);
        return animals;
    }

    function lowerBound(sorted, value) {
        let low = 0;
        let high = sorted.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (sorted[mid] < value) low = mid + 1; else high = mid;
        }
        return low;
    }

    function find(parent, item) {
        while (parent[item] !== item) { parent[item] = parent[parent[item]]; item = parent[item]; }
        return item;
    }

    /*
     * The marks that can reach each other, grouped: runs are independent, so matching each alone
     * gives the same answer as the whole line at once. Each run is [indices into a, into b].
     */
    function runs(a, b, windowSeconds) {
        const parent = Array.from({ length: a.length + b.length }, (_, i) => i);
        const orderB = b.map((_, i) => i).sort((x, y) => b[x].time - b[y].time || x - y);
        const timesB = orderB.map((i) => b[i].time);
        for (let i = 0; i < a.length; i += 1) {
            for (let j = lowerBound(timesB, a[i].time - windowSeconds); j < timesB.length && timesB[j] <= a[i].time + windowSeconds; j += 1) {
                const x = find(parent, i);
                const y = find(parent, a.length + orderB[j]);
                if (x !== y) parent[y] = x;
            }
        }
        const groupsA = new Map();
        const groupsB = new Map();
        const add = (groups, key, value) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(value); };
        for (let i = 0; i < a.length; i += 1) add(groupsA, find(parent, i), i);
        for (let j = 0; j < b.length; j += 1) add(groupsB, find(parent, a.length + j), j);
        // A run with nothing on the other side is all misses, worked out from what was matched.
        return [...groupsA.keys()].filter((r) => groupsB.has(r)).map((r) => [groupsA.get(r), groupsB.get(r)]);
    }

    /* The assignment problem on a square matrix, by shortest augmenting paths with potentials. */
    function hungarian(cost, n) {
        const INF = Number.MAX_VALUE / 4;
        // One-based, with slot 0 as the way in, which makes the augmenting path easy to walk back.
        const rowPotential = new Array(n + 1).fill(0);
        const columnPotential = new Array(n + 1).fill(0);
        const rowOf = new Array(n + 1).fill(0);
        const cameFrom = new Array(n + 1).fill(0);
        for (let row = 1; row <= n; row += 1) {
            rowOf[0] = row;
            let column = 0;
            const cheapest = new Array(n + 1).fill(INF);
            const used = new Array(n + 1).fill(false);
            do {
                used[column] = true;
                const from = rowOf[column];
                let next = 0;
                let delta = INF;
                for (let j = 1; j <= n; j += 1) {
                    if (used[j]) continue;
                    const reduced = cost[from - 1][j - 1] - rowPotential[from] - columnPotential[j];
                    if (reduced < cheapest[j]) { cheapest[j] = reduced; cameFrom[j] = column; }
                    if (cheapest[j] < delta) { delta = cheapest[j]; next = j; }
                }
                for (let j = 0; j <= n; j += 1) {
                    if (used[j]) { rowPotential[rowOf[j]] += delta; columnPotential[j] -= delta; } else cheapest[j] -= delta;
                }
                column = next;
            } while (rowOf[column] !== 0);
            // Walk the path back, moving every assignment on it along one.
            do { const previous = cameFrom[column]; rowOf[column] = rowOf[previous]; column = previous; } while (column !== 0);
        }
        const assignment = new Array(n);
        for (let j = 1; j <= n; j += 1) assignment[rowOf[j] - 1] = j - 1;
        return assignment;
    }

    /*
     * The lowest total penalty over one run. The square matrix carries the misses too: a real
     * animal against padding costs one miss, and an unreachable pair two, which is what leaving
     * both unmatched costs, so those pairs are simply read back out as misses.
     */
    function exactMatching(a, b, rowsA, rowsB, windowSeconds) {
        const n = rowsA.length + rowsB.length;
        const cost = [];
        for (let i = 0; i < n; i += 1) {
            cost.push(new Array(n));
            for (let j = 0; j < n; j += 1) {
                const realRow = i < rowsA.length;
                const realColumn = j < rowsB.length;
                if (realRow && realColumn) {
                    const x = a[rowsA[i]];
                    const y = b[rowsB[j]];
                    cost[i][j] = reachable(x, y, windowSeconds) ? penaltyOf(x, y, windowSeconds) : 2 * WEIGHTS.miss;
                } else cost[i][j] = realRow || realColumn ? WEIGHTS.miss : 0;
            }
        }
        const assignment = hungarian(cost, n);
        return rowsA.map((ia, i) => {
            const j = assignment[i];
            return j < rowsB.length && reachable(a[ia], b[rowsB[j]], windowSeconds) ? j : -1;
        });
    }

    /* Too dense to match exactly: cheapest pair first, then the cheapest of what is left. */
    function greedyMatching(a, b, rowsA, rowsB, windowSeconds) {
        const edges = [];
        rowsA.forEach((ia, i) => rowsB.forEach((ib, j) => {
            if (reachable(a[ia], b[ib], windowSeconds)) edges.push({ penalty: penaltyOf(a[ia], b[ib], windowSeconds), i, j, order: edges.length });
        }));
        edges.sort((x, y) => x.penalty - y.penalty || x.order - y.order);
        const chosen = rowsA.map(() => -1);
        const takenB = rowsB.map(() => false);
        for (const { i, j } of edges) if (chosen[i] < 0 && !takenB[j]) { chosen[i] = j; takenB[j] = true; }
        return chosen;
    }

    /* Two sessions' animals matched so the total penalty over the whole line is as low as it can be. */
    function comparePair(left, right, a, b, windowSeconds, result) {
        const pairing = {
            labelA: left.label, labelB: right.label, sessionA: left.session_id, sessionB: right.session_id,
            matches: [], misses: [], animals: a.length + b.length, penalty: 0, agreement: 1,
        };
        const matchedA = a.map(() => false);
        const matchedB = b.map(() => false);
        for (const [rowsA, rowsB] of runs(a, b, windowSeconds)) {
            const dense = rowsA.length + rowsB.length > EXACT_LIMIT;
            const chosen = dense ? greedyMatching(a, b, rowsA, rowsB, windowSeconds) : exactMatching(a, b, rowsA, rowsB, windowSeconds);
            if (dense) result.approximate = true;
            rowsA.forEach((ia, i) => {
                if (chosen[i] < 0) return;
                const ib = rowsB[chosen[i]];
                matchedA[ia] = true;
                matchedB[ib] = true;
                pairing.matches.push({ a: a[ia], b: b[ib], penalty: penaltyOf(a[ia], b[ib], windowSeconds), at: (a[ia].time + b[ib].time) / 2 });
            });
        }
        a.forEach((row, i) => { if (!matchedA[i]) pairing.misses.push({ row, label: left.label, session_id: left.session_id, at: row.time }); });
        b.forEach((row, i) => { if (!matchedB[i]) pairing.misses.push({ row, label: right.label, session_id: right.session_id, at: row.time }); });
        pairing.penalty = pairing.matches.reduce((sum, m) => sum + m.penalty, 0) + WEIGHTS.miss * pairing.misses.length;
        pairing.agreement = pairing.animals === 0 ? 1 : 1 - pairing.penalty / (WEIGHTS.miss * pairing.animals);
        return pairing;
    }

    /*
     * The disagreement timeline: the line in five-second slices, each shaded on the share of what
     * fell in it that was disagreed about, so a patch one processor stopped recording reads bright.
     */
    function bins(result) {
        const start = result.rangeStart;
        const end = result.rangeEnd;
        const count = Math.max(1, Math.ceil((end - start) / BIN_SECONDS));
        const out = [];
        for (let i = 0; i < count; i += 1) {
            out.push({ start: start + i * BIN_SECONDS, end: Math.min(end, start + (i + 1) * BIN_SECONDS), penalty: 0, animals: 0, misses: 0, severity: 0 });
        }
        const slot = (at) => out[Math.max(0, Math.min(count - 1, Math.floor((at - start) / BIN_SECONDS)))];
        for (const pairing of result.pairings) {
            // Both animals of a match, so a bin's animals add up to what agreement is read against.
            for (const m of pairing.matches) { const s = slot(m.at); s.penalty += m.penalty; s.animals += 2; }
            for (const m of pairing.misses) { const s = slot(m.at); s.penalty += WEIGHTS.miss; s.animals += 1; s.misses += 1; }
        }
        for (const s of out) s.severity = s.animals === 0 ? 0 : Math.min(1, s.penalty / (WEIGHTS.miss * s.animals));
        return out;
    }

    /* ObservationComparison.compare: every pair of sessions, then the figures over all the pairs. */
    function compareMarks(entries, windowSeconds) {
        const result = { rangeStart: 0, rangeEnd: 0, pairings: [], bins: [], matched: 0, missed: 0, animals: 0, penalty: 0, agreement: 0, approximate: false };
        if (entries.length < 2 || !(windowSeconds > 0)) return result;
        // Expanded once per session: the same five animals are compared against every other processor.
        const animals = entries.map((e) => expand(e.observations));
        const times = animals.flat().map((o) => o.time);
        if (times.length === 0) return result;
        result.rangeStart = Math.floor(least(times));
        result.rangeEnd = Math.ceil(most(times));
        for (let i = 0; i < entries.length; i += 1) {
            for (let j = i + 1; j < entries.length; j += 1) {
                const pairing = comparePair(entries[i], entries[j], animals[i], animals[j], windowSeconds, result);
                result.pairings.push(pairing);
                result.matched += pairing.matches.length;
                result.missed += pairing.misses.length;
                result.animals += pairing.animals;
                result.penalty += pairing.penalty;
            }
        }
        result.agreement = result.animals === 0 ? 1 : 1 - result.penalty / (WEIGHTS.miss * result.animals);
        result.bins = bins(result);
        return result;
    }

    /*
     * The fish and invert comparison as the old window showed it, at a matching window in seconds
     * (default 2). `ticked` narrows it to some session ids.
     *
     * Returns { strips: [{ session_id, label, observations }], range, comparing, of, notice, window,
     * rangeStart, rangeEnd, pairings: [{ labelA, labelB, sessionA, sessionB, matches, misses,
     * animals, penalty, agreement }], bins: [{ start, end, penalty, animals, misses, severity }],
     * matched, missed, animals, penalty, agreement, approximate, summary }.
     */
    function compareObservations(sessions, { window = WINDOW.default, ticked = null } = {}) {
        const strips = (sessions || []).map((s) => ({
            session_id: s.session_id, label: labelOf(s),
            observations: observationsOf(s).map(readObservation).filter(Boolean),
        }));
        const times = strips.flatMap((s) => s.observations.map((o) => o.time));
        const range = times.length === 0 ? { start: 0, end: 0 } : { start: Math.floor(least(times)), end: Math.ceil(most(times)) };
        const on = ticked == null ? strips : strips.filter((s) => ticked.includes(s.session_id));
        const out = { strips, range, comparing: on.length, of: strips.length, notice: null, window, summary: '' };
        if (on.length < 2) {
            out.notice = 'Tick at least two sessions to compare.';
            return Object.assign(out, compareMarks([], window));
        }
        const result = compareMarks(on, window);
        Object.assign(out, result);
        out.summary = `Clock ${clock(range.start)} to ${clock(range.end)}    Comparing ${on.length} of ${strips.length}    `
            + `${result.matched} animals matched, ${result.missed} missed    Agreement ${percent(result.agreement)}`
            + `${result.approximate ? '    (a stretch was too dense to match exactly)' : ''}`;
        return out;
    }

    /* -------------------------------------------------------------------------------------------
     * Test Line Summary
     * ----------------------------------------------------------------------------------------- */

    const TEST_LINE_COLUMNS = Object.freeze(['Processor Name', 'Session Type', 'taxserial', 'comname', 'SumOfcount', 'AvgOfcoarsesize']);
    const TEST_LINE_SHEET = 'Test Line Summary';

    /*
     * One row per processor, session type, taxserial and name: a taxserial under two names is two
     * rows, which is the point. Counts add; sizes average over the sized records only, each record
     * once whatever its count, and null when none was sized. Species first, then processor.
     */
    function testLineSummary(sessions) {
        const groups = new Map();
        for (const session of sessions || []) {
            const processor = textOf(processorOf(session));
            const type = textOf(session && session.type);
            for (const row of observationsOf(session)) {
                // An empty session loads as one placeholder, observation_id -1.
                if (!row || textOf(row.observation_id) === '-1') continue;
                const taxserial = cleanTaxserial(row.taxserial);
                const comname = textOf(row.comname);
                const key = JSON.stringify([processor, type, taxserial, comname]);
                if (!groups.has(key)) groups.set(key, { processor, type, taxserial, comname, count: 0, sizes: [] });
                const g = groups.get(key);
                g.count += parseCount(row.count);
                const size = parseSize(row.coarsesize);
                if (size > 0) g.sizes.push(size);
            }
        }
        return [...groups.values()]
            .sort((x, y) => ordinalIgnoreCase(x.comname, y.comname) || ordinal(x.taxserial, y.taxserial)
                || ordinalIgnoreCase(x.processor, y.processor) || ordinalIgnoreCase(x.type, y.type))
            .map((g) => ({
                'Processor Name': g.processor,
                'Session Type': g.type,
                taxserial: g.taxserial,
                comname: g.comname,
                SumOfcount: g.count,
                AvgOfcoarsesize: g.sizes.length === 0 ? null : g.sizes.reduce((s, v) => s + v, 0) / g.sizes.length,
            }));
    }

    /* The summary as the old workbook: whole-number taxserials as numbers so Excel sorts them. */
    function testLineWorkbook(summaryRows) {
        const rows = (summaryRows || []).map((r) => TEST_LINE_COLUMNS.map((c) => {
            const v = r[c];
            if (c === 'taxserial' && /^[+-]?\d+$/.test(String(v)) && Number.isSafeInteger(Number(v))) return Number(v);
            return v;
        }));
        return xlsx(TEST_LINE_SHEET, TEST_LINE_COLUMNS, rows, { frozenHeader: true, boldHeader: true, widths: [30, 14, 12, 34, 13, 17] });
    }

    /* -------------------------------------------------------------------------------------------
     * A minimal .xlsx: Office Open XML parts in a store-only ZIP. MARP has no spreadsheet library,
     * and one sheet of plain cells is a few XML parts.
     * ----------------------------------------------------------------------------------------- */

    const CRC_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n += 1) {
            let c = n;
            for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c >>> 0;
        }
        return table;
    })();

    function crc32(bytes) {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    /* Files stored, not compressed. A fixed 1980-01-01 date so the same sheet gives the same bytes. */
    function zip(files) {
        const encoder = new TextEncoder();
        const DOS_DATE = (0 << 9) | (1 << 5) | 1;
        const locals = [];
        const centrals = [];
        let offset = 0;
        for (const file of files) {
            const name = encoder.encode(file.name);
            const data = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
            const crc = crc32(data);
            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true); // names are UTF-8
            local.setUint16(8, 0, true);
            local.setUint16(10, 0, true);
            local.setUint16(12, DOS_DATE, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, data.length, true);
            local.setUint32(22, data.length, true);
            local.setUint16(26, name.length, true);
            local.setUint16(28, 0, true);
            locals.push(new Uint8Array(local.buffer), name, data);

            const central = new DataView(new ArrayBuffer(46));
            central.setUint32(0, 0x02014b50, true);
            central.setUint16(4, 20, true);
            central.setUint16(6, 20, true);
            central.setUint16(8, 0x0800, true);
            central.setUint16(10, 0, true);
            central.setUint16(12, 0, true);
            central.setUint16(14, DOS_DATE, true);
            central.setUint32(16, crc, true);
            central.setUint32(20, data.length, true);
            central.setUint32(24, data.length, true);
            central.setUint16(28, name.length, true);
            central.setUint32(42, offset, true);
            centrals.push(new Uint8Array(central.buffer), name);
            offset += 30 + name.length + data.length;
        }
        const centralSize = centrals.reduce((s, part) => s + part.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true);
        end.setUint16(10, files.length, true);
        end.setUint32(12, centralSize, true);
        end.setUint32(16, offset, true);
        const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
        const out = new Uint8Array(parts.reduce((s, part) => s + part.length, 0));
        let at = 0;
        for (const part of parts) { out.set(part, at); at += part.length; }
        return out;
    }

    /* Escaped for XML, with the control characters XML 1.0 cannot carry dropped. */
    const xml = (value) => String(value)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    /* 0 -> A, 25 -> Z, 26 -> AA. */
    function columnName(index) {
        let name = '';
        for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
        return name;
    }

    /* Numbers as numbers so Excel can sort and sum them; null leaves the cell out, which is blank. */
    function cell(value, ref, style) {
        if (value == null) return '';
        const s = style ? ` s="${style}"` : '';
        if (typeof value === 'number') return Number.isFinite(value) ? `<c r="${ref}"${s}><v>${value}</v></c>` : '';
        const text = String(value);
        const keep = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
        return `<c r="${ref}"${s} t="inlineStr"><is><t${keep}>${xml(text)}</t></is></c>`;
    }

    /* Excel's limits on a sheet name: 31 characters, none of []:*?/\ . */
    const sheetNameOf = (name) => (String(name || 'Sheet1').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet1');

    /*
     * One sheet as a Uint8Array .xlsx. `rows` are arrays in header order, or objects keyed by the
     * header. `widths` optionally sets column widths in characters.
     */
    function xlsx(sheetName, header, rows, { frozenHeader = true, boldHeader = true, widths = null } = {}) {
        const cols = header || [];
        const lines = [];
        const rowXml = (values, r, style) => `<row r="${r}">${values.map((v, i) => cell(v, `${columnName(i)}${r}`, style)).join('')}</row>`;
        if (cols.length) lines.push(rowXml(cols, 1, boldHeader ? 1 : 0));
        (rows || []).forEach((row, i) => {
            const values = Array.isArray(row) ? row : cols.map((c) => (row ? row[c] : null));
            lines.push(rowXml(values, i + (cols.length ? 2 : 1), 0));
        });
        const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
        const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
        const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
        const pane = frozenHeader && cols.length
            ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
                + '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>'
            : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
        const colXml = widths && widths.length
            ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
            : '';
        const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
        const font = (bold) => `<font>${bold ? '<b/>' : ''}<sz val="11"/><name val="Calibri"/><family val="2"/></font>`;
        return zip([
            { name: '[Content_Types].xml', data: `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
                + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                + '<Default Extension="xml" ContentType="application/xml"/>'
                + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                + '</Types>' },
            { name: '_rels/.rels', data: `${head}<Relationships xmlns="${PKG}">`
                + `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
            { name: 'xl/workbook.xml', data: `${head}<workbook xmlns="${MAIN}" xmlns:r="${REL}">`
                + `<sheets><sheet name="${xml(sheetNameOf(sheetName))}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
            { name: 'xl/_rels/workbook.xml.rels', data: `${head}<Relationships xmlns="${PKG}">`
                + `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>`
                + `<Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>` },
            { name: 'xl/worksheets/sheet1.xml', data: `${head}<worksheet xmlns="${MAIN}" xmlns:r="${REL}">${pane}${colXml}`
                + `<sheetData>${lines.join('')}</sheetData></worksheet>` },
            // Style 0 is plain, style 1 bold, for the header.
            { name: 'xl/styles.xml', data: `${head}<styleSheet xmlns="${MAIN}">`
                + `<fonts count="2">${font(false)}${font(true)}</fonts>`
                + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
                + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
                + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
                + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
                + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
                + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
                + '</styleSheet>' },
        ]);
    }

    const api = {
        toCsv, compareHabitat, compareObservations, testLineSummary, testLineWorkbook, xlsx,
        comparisonKind, comparedWith, sameTestLine, snapWindow, penaltyOf, sameSpecies, readObservation, habitatSpans,
        parseCount, parseSize, clockOf, clock, percent, crc32,
        WEIGHTS, WINDOW, BIN_SECONDS, FIXED_LANES, TEST_LINE_COLUMNS, TEST_LINE_SHEET,
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotateOutputs = api;
}(typeof self !== 'undefined' ? self : this));
