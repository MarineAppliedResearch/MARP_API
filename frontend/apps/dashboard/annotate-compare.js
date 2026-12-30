/**
 * Compare processors (#418): the old program's two Compare With Other Processors windows on one
 * page. Every processor's session on the line, side by side on the clock:
 *
 * - habitat: each session's habitat as a strip, a strip of where they disagree (darker for less
 *   overlap), the Overlap and Identical figures, and agreement per habitat;
 * - fish and inverts: each session's marks, the five-second stretches shaded by disagreement,
 *   the agreement figure, and every pair of processors.
 *
 * The arithmetic is annotate-outputs.js, a port of the old classes; this page only draws it.
 * A click on any strip sends the video there, as the old windows did.
 */
(function () {
    'use strict';
    const O = window.AnnotateOutputs;
    const $ = (id) => document.getElementById(id);
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('marp-work') : null;
    const PALETTE = ['--cyan-400', '--green-400', '--amber-300', '--violet-400', '--orange-400', '--blue-400', '--mint-300', '--violet-300', '--cyan-500', '--green-300', '--grey-400'];

    const state = { line: [], mine: [], kind: null, ticked: null, items: null, window: O.WINDOW.default };

    async function api(path) {
        const r = await fetch(`/api/v2${path}`, { credentials: 'same-origin' });
        const json = await r.json().catch(() => null);
        if (!r.ok) throw new Error((json && json.error && json.error.message) || `the server answered ${r.status}`);
        return json;
    }
    function el(tag, cls, content) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (Array.isArray(content)) node.append(...content.filter(Boolean));
        else if (content != null) node.textContent = content;
        return node;
    }
    const svgEl = (tag, attrs) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); return n; };
    const colourOf = (i) => `var(${PALETTE[i % PALETTE.length]})`;
    const pct = (x) => `${Math.round((x || 0) * 100)}%`;

    /* ---------------------------------------------------------------- the video */

    // A clock time to a moment in a video: from the nearest record whose clock and video time are both known.
    function videoAt(clockS) {
        let best = null;
        for (const s of state.line) {
            for (const r of s.observations || []) {
                const tc = O.clockOf(r.tc);
                const t = Number(r.mediaPosition) / 1000;
                if (tc == null || !Number.isFinite(t) || !r.video_source) continue;
                const d = Math.abs(tc - clockS);
                if (!best || d < best.d) best = { d, t: t + (clockS - tc), video: r.video_source };
            }
        }
        return best;
    }
    function seekClock(clockS) {
        const at = videoAt(clockS);
        if (at) channel?.postMessage({ type: 'seek', videoSource: at.video, t: Math.max(0, at.t) });
    }

    /* ---------------------------------------------------------------- drawing */

    // One strip on the clock; `marks` are {start, end, colour} in clock seconds.
    function strip(range, marks, cls) {
        const width = Math.max(1, range.end - range.start);
        const svg = svgEl('svg', { viewBox: `0 0 1000 20`, preserveAspectRatio: 'none', class: cls || '' });
        for (const m of marks) {
            const x = ((m.start - range.start) / width) * 1000;
            const w = Math.max(1.5, ((Math.max(m.end, m.start + 1) - m.start) / width) * 1000);
            const r = svgEl('rect', { x, y: m.y ?? 2, width: w, height: m.h ?? 16, fill: m.colour, opacity: m.opacity ?? 0.9 });
            if (m.title) { const t = svgEl('title'); t.textContent = m.title; r.append(t); }
            svg.append(r);
        }
        svg.addEventListener('click', (e) => {
            const box = svg.getBoundingClientRect();
            seekClock(range.start + ((e.clientX - box.left) / box.width) * width);
        });
        return svg;
    }
    function axis(range) {
        const svg = svgEl('svg', { viewBox: '0 0 1000 18', preserveAspectRatio: 'none', class: 'axis' });
        const n = 6;
        for (let i = 0; i <= n; i += 1) {
            const t = svgEl('text', { x: (i / n) * 1000, y: 13, 'text-anchor': i === 0 ? 'start' : i === n ? 'end' : 'middle' });
            t.textContent = O.clock(range.start + (i / n) * (range.end - range.start));
            svg.append(t);
        }
        return svg;
    }

    function whoList(strips) {
        return el('div', 'who-list', strips.map((s) => {
            const l = el('label', 'check');
            const b = document.createElement('input');
            b.type = 'checkbox';
            b.checked = !state.ticked || state.ticked.includes(s.session_id);
            b.addEventListener('change', () => {
                const now = new Set(state.ticked || strips.map((x) => x.session_id));
                if (b.checked) now.add(s.session_id); else now.delete(s.session_id);
                state.ticked = [...now];
                draw();
            });
            const session = state.line.find((x) => x.session_id === s.session_id);
            l.append(b, el('span', null, [document.createTextNode(s.label), el('small', null, `${(session && session.observations || []).length} records`)]));
            return l;
        }));
    }

    const stat = (label, value, sub) => el('div', 'stat', [el('div', 'stat-lab', label), el('div', 'stat-num', value), sub ? el('div', 'stat-sub', sub) : null]);

    function drawHabitat(sessions) {
        const r = O.compareHabitat(sessions, { items: state.items, ticked: state.ticked });
        const colourByItem = new Map(r.items.map((item, i) => [item.toLowerCase(), colourOf(i)]));
        const on = new Set(r.selected.map((x) => x.toLowerCase()));
        const range = r.range.end > r.range.start ? r.range : { start: 0, end: 1 };
        const items = el('div', 'items', r.items.map((item) => {
            const b = el('button', null, [el('span', 'sw'), document.createTextNode(item)]);
            b.type = 'button';
            b.querySelector('.sw').style.background = colourByItem.get(item.toLowerCase());
            b.setAttribute('aria-pressed', String(on.has(item.toLowerCase())));
            b.addEventListener('click', () => {
                const now = new Set((state.items || r.items).map((x) => x.toLowerCase()));
                if (now.has(item.toLowerCase())) now.delete(item.toLowerCase()); else now.add(item.toLowerCase());
                state.items = r.items.filter((x) => now.has(x.toLowerCase()));
                draw();
            });
            return b;
        }));
        const lanes = el('div', 'lanes');
        lanes.append(el('div'), axis(range));
        const ticked = new Set(state.ticked || r.strips.map((s) => s.session_id));
        for (const s of r.strips) {
            lanes.append(el('div', `lab${ticked.has(s.session_id) ? '' : ' dim'}`, s.label));
            // Each habitat in its own band of the strip, so two at once both show.
            const shown = s.spans.filter((sp) => on.has(sp.name.toLowerCase()));
            const bands = [...new Set(shown.map((sp) => sp.name.toLowerCase()))];
            const h = 16 / Math.max(1, bands.length);
            lanes.append(strip(range, shown.map((sp) => ({
                start: sp.start, end: sp.end, colour: colourByItem.get(sp.name.toLowerCase()),
                y: 2 + bands.indexOf(sp.name.toLowerCase()) * h, h, opacity: ticked.has(s.session_id) ? 0.9 : 0.3,
                title: `${sp.name}  ${O.clock(sp.start)} to ${O.clock(sp.end)}`,
            }))));
        }
        lanes.append(el('div', 'lab', 'Disagree'), strip(range, r.disagreements.map((d) => ({
            start: d.start, end: d.end, colour: 'var(--red-400)', opacity: 0.25 + 0.7 * (1 - d.overlap), y: 0, h: 20,
            title: `${O.clock(d.start)} to ${O.clock(d.end)}: ${pct(d.overlap)} overlap`,
        })), 'dis'));
        const byItem = el('table', 'tbl', [
            el('thead', null, [el('tr', null, [el('th', null, 'Habitat'), el('th', null, 'Everyone agreed')])]),
            el('tbody', null, r.agreementByItem.map((a) => {
                const m = el('span', 'meter', [el('i')]);
                m.firstChild.style.width = pct(a.agreement);
                return el('tr', null, [el('td', null, a.item), el('td', null, [document.createTextNode(pct(a.agreement)), m])]);
            })),
        ]);
        return [
            panel('Sessions on this line', whoList(r.strips)),
            r.notice ? el('div', 'warn', r.notice) : el('div', 'stats cmp-stats', [
                stat('Overlap', pct(r.overlap), 'shared habitats, on average'),
                stat('Identical', pct(r.identical), 'seconds everyone marked the same'),
                stat('Disagreements', String(r.disagreements.length), 'stretches; click one to go there'),
                stat('Clock', `${O.clock(range.start)}`, `to ${O.clock(range.end)}`),
            ]),
            panel('Habitats', items),
            panel('On the clock', lanes),
            r.agreementByItem.length ? panel('Agreement by habitat', byItem) : null,
        ];
    }

    function drawObservations(sessions) {
        const r = O.compareObservations(sessions, { window: state.window, ticked: state.ticked });
        const range = r.range.end > r.range.start ? r.range : { start: 0, end: 1 };
        const ticked = new Set(state.ticked || r.strips.map((s) => s.session_id));
        const lanes = el('div', 'lanes');
        lanes.append(el('div'), axis(range));
        r.strips.forEach((s, i) => {
            lanes.append(el('div', `lab${ticked.has(s.session_id) ? '' : ' dim'}`, s.label));
            lanes.append(strip(range, s.observations.map((o) => ({
                start: o.time, end: o.time + 1, colour: colourOf(i), opacity: ticked.has(s.session_id) ? 0.95 : 0.3,
                title: `${o.comname || o.name || ''} ${O.clock(o.time)}${o.count > 1 ? ` ×${o.count}` : ''}`,
            }))));
        });
        lanes.append(el('div', 'lab', 'Disagree'), strip(range, (r.bins || []).filter((b) => b.severity > 0).map((b) => ({
            start: b.start, end: b.end, colour: 'var(--red-400)', opacity: 0.2 + 0.75 * b.severity, y: 0, h: 20,
            title: `${O.clock(b.start)} to ${O.clock(b.end)}: ${b.misses} missed of ${b.animals}`,
        })), 'dis'));
        const pairs = el('table', 'tbl', [
            el('thead', null, [el('tr', null, ['Processor', 'Compared with', 'Matched', 'Missed', 'Agreement'].map((h, i) => el('th', i > 1 ? 'num' : null, h)))]),
            el('tbody', null, (r.pairings || []).map((p) => el('tr', null, [
                el('td', null, p.labelA), el('td', null, p.labelB),
                el('td', 'num', String(p.matches.length)), el('td', 'num', String(p.misses.length)), el('td', 'num', pct(p.agreement)),
            ]))),
        ]);
        return [
            panel('Sessions on this line', whoList(r.strips)),
            r.notice ? el('div', 'warn', r.notice) : el('div', 'stats cmp-stats', [
                stat('Agreement', pct(r.agreement), r.approximate ? 'a dense stretch matched approximately' : 'over every pair of processors'),
                stat('Matched', String(r.matched), 'animals both saw'),
                stat('Missed', String(r.missed), 'animals only one saw'),
                stat('Clock', `${O.clock(range.start)}`, `to ${O.clock(range.end)}`),
            ]),
            panel('On the clock', lanes),
            (r.pairings || []).length ? panel('Each pair of processors', pairs) : null,
        ];
    }

    function panel(title, body) {
        return el('section', 'panel', [el('div', 'panel-hd', [el('h2', null, title)]), el('div', 'panel-bd cmp-bd', [body])]);
    }

    /* The kinds the line has something to compare in, as tabs. */
    function kindsOnLine() {
        const types = [...new Set(state.line.map((s) => s.type))].filter((t) => O.comparisonKind(t));
        // One tab per comparison: Invert and Inverts are the same one.
        const out = [];
        for (const t of types) if (!out.some((x) => O.comparedWith(x, t))) out.push(t);
        return out;
    }

    function draw() {
        const kinds = kindsOnLine();
        if (!state.kind || !kinds.includes(state.kind)) state.kind = kinds.find((k) => state.mine.some((m) => O.comparedWith(k, m.type))) || kinds[0] || null;
        $('kinds').replaceChildren(...kinds.map((k) => {
            const b = el('button', null, k.replace(/_/g, ' '));
            b.type = 'button'; b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', String(k === state.kind));
            if (k === state.kind) b.className = 'on';
            b.addEventListener('click', () => { state.kind = k; state.ticked = null; state.items = null; draw(); });
            return b;
        }));
        const body = $('body');
        if (!state.kind) { body.replaceChildren(el('div', 'empty-note', 'Nobody else has a habitat, fish or invert session on this line to compare with.')); $('winBox').hidden = true; return; }
        const sessions = state.line.filter((s) => O.comparedWith(state.kind, s.type));
        const habitat = O.comparisonKind(state.kind) === 'habitat';
        $('winBox').hidden = habitat;
        body.replaceChildren(...(habitat ? drawHabitat(sessions) : drawObservations(sessions)).filter(Boolean));
    }

    $('win').addEventListener('input', () => {
        state.window = O.snapWindow($('win').value);
        $('winVal').textContent = `${state.window} s`;
        draw();
    });

    $('summary').addEventListener('click', () => {
        const bytes = O.testLineWorkbook(O.testLineSummary(state.line));
        const first = state.mine[0] || {};
        const a = el('a');
        a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
        a.download = `Dive ${first.dive || '-'} Line ${first.line || '-'} Test Line Summary.xlsx`;
        document.body.append(a); a.click(); a.remove();
    });

    async function load() {
        const ids = (new URLSearchParams(location.search).get('sessions') || '').split(',').map(Number).filter(Boolean);
        try {
            state.mine = (await Promise.all(ids.map((id) => api(`/session/${id}`).catch(() => null)))).filter(Boolean);
            const first = state.mine[0];
            if (!first) throw new Error('no session was named');
            $('lineSub').textContent = `Dive ${first.dive || '-'} · Line ${first.line || '-'}`;
            const all = await api(`/sessions/project/${first.project_id}`);
            const same = (Array.isArray(all) ? all : []).filter((x) => O.sameTestLine(first.dive, first.line, x.dive, x.line));
            state.line = await Promise.all(same.map(async (x) => ({ ...x, observations: await api(`/observations/bySessionID/${x.session_id}`).catch(() => []) })));
            draw();
        } catch (error) {
            $('body').replaceChildren(el('div', 'warn', `This line could not be read: ${error.message}`));
        }
    }
    load();
})();
