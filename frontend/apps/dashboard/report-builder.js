/* #408: any report's rows as a plain table or figure for a written report.
 * The kinds of table and figure the MPA reports use -- a totals table, a cross-table, bars
 * (grouped, stacked, in panels), lines, bubbles, points with intervals, a dendrogram -- built
 * from whatever query is on the page, in black ink on white so it pastes into Word.
 * Every style is inline: Word keeps inline styles and drops classes.
 */
(function () {
  'use strict';
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FONT = 'Arial, Helvetica, sans-serif';
  const PALETTE = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E', '#636363', '#997300'];
  const TYPES = [['table', 'Table', 'bi-table'], ['pivot', 'Cross-table', 'bi-grid-3x3'], ['bar', 'Bars', 'bi-bar-chart'],
    ['line', 'Lines', 'bi-graph-up'], ['bubble', 'Bubbles', 'bi-circle'], ['interval', 'Points and intervals', 'bi-distribute-horizontal'], ['tree', 'Dendrogram', 'bi-diagram-2']];
  // Two ways to draw the same thing: black on white for a written report, and MARP's own colours
  // for a dashboard. The dark palette was checked for colour-blind separation between neighbours.
  const PAPER = { name: 'paper', font: 'Arial', ink: '#000', line: '#000', grid: '#d9d9d9', bg: '#fff', palette: PALETTE };
  const MARP = { name: 'marp', font: 'Inter, Aptos, Segoe UI, Arial, sans-serif', ink: '#c7d4dd', line: '#587181', grid: 'rgba(42,214,220,0.13)', bg: 'transparent',
    palette: ['#2d9cff', '#f6c453', '#9b7cf0', '#46d99a', '#e0616b', '#22d7dc', '#a7ec35', '#c3b2f2'] };
  let TH = PAPER;
  /** A hover note on a mark, on the dashboard only: paper has no hover. */
  const tip = (text) => (TH.name === 'marp' ? ` data-tip="${esc(text)}"` : '');
  const note = (text) => (TH.name === 'marp' ? `<p class="rc-note">${esc(text)}</p>` : `<p style="font-family:Arial;color:#555">${esc(text)}</p>`);
  const AGG = [['sum', 'Sum'], ['mean', 'Mean'], ['min', 'Min'], ['max', 'Max'], ['first', 'First']];

  // ============================================================ the data
  /** What can be drawn: the report's rows, and any second table it returns (comparability's bins, diversity's curves). */
  function datasets(out) {
    const sets = [{ title: 'Main table', columns: out.columns, rows: out.rows }];
    for (const ex of out.extra || []) {
      const keys = Object.keys(ex.rows[0] || {}).filter((k) => k !== 'sort');
      sets.push({ title: ex.title, rows: ex.rows, columns: keys.map((k) => ({ key: k, label: k === 'bin' ? 'Bin' : k, num: ex.rows.every((r) => r[k] === null || typeof r[k] === 'number') })) });
    }
    if (out.chart?.type === 'curves') {
      sets.push({ title: 'Rarefaction curves', columns: [{ key: 'curve', label: 'Group' }, { key: 'x', label: out.chart.xLabel, num: true, plain: true }, { key: 'y', label: out.chart.yLabel, num: true }],
        rows: out.chart.curves.flatMap((c) => c.points.map((p) => ({ curve: c.label, x: p.x, y: p.y }))) });
    }
    // Several groupings joined into one, for a category axis or a panel per group.
    for (const s of sets) {
      const g = s.columns.filter((c) => /^g\d$/.test(c.key));
      if (g.length > 1) {
        s.columns = [{ key: '__g', label: g.map((c) => c.label).join(' · '), virtual: true }, ...s.columns];
        s.rows = s.rows.map((r) => ({ ...r, __g: g.map((c) => r[c.key]).join(' · ') }));
      }
    }
    return sets;
  }
  const isNumCol = (set, k) => !!set.columns.find((c) => c.key === k)?.num;
  const colOf = (set, k) => set.columns.find((c) => c.key === k);
  const labelOf = (set, k) => colOf(set, k)?.label || k;

  /** Only, sort and first N: the same for every kind. */
  function pick(set, v) {
    let rows = set.rows.slice();
    if (v.onlyCol && v.only) {
      const want = v.only.split(',').map((s) => s.trim()).filter(Boolean);
      const inc = want.filter((s) => !s.startsWith('-')).map((s) => s.toLowerCase());
      const exc = want.filter((s) => s.startsWith('-')).map((s) => s.slice(1).trim().toLowerCase());
      rows = rows.filter((r) => { const x = String(r[v.onlyCol] ?? '').toLowerCase(); return (!inc.length || inc.includes(x)) && !exc.includes(x); });
    }
    // A number floor: depth bins with too little seabed surveyed to give a fair density, say.
    if (v.minCol && v.min !== '' && v.min !== undefined && v.min !== null) rows = rows.filter((r) => Number(r[v.minCol]) >= Number(v.min));
    if (v.sortCol) {
      const num = isNumCol(set, v.sortCol); const d = v.sortDir === 'desc' ? -1 : 1;
      rows.sort((a, b) => { const x = a[v.sortCol]; const y = b[v.sortCol]; if (x === y) return 0; if (x === null || x === undefined) return 1; if (y === null || y === undefined) return -1;
        return d * (num ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })); });
    }
    const n = Number(v.top); if (n > 0) rows = rows.slice(0, n);
    return rows;
  }
  function aggregate(xs, how) {
    const v = xs.filter((x) => x !== null && x !== undefined && x !== '' && !Number.isNaN(Number(x))).map(Number);
    if (!v.length) return null;
    if (how === 'mean') return v.reduce((a, b) => a + b, 0) / v.length;
    if (how === 'min') return Math.min(...v);
    if (how === 'max') return Math.max(...v);
    if (how === 'first') return v[0];
    return v.reduce((a, b) => a + b, 0);
  }
  /** Distinct values in order; bins and years ("10–20 m", 2008) in number order. */
  function levels(rows, k) {
    const seen = []; const s = new Set();
    for (const r of rows) { const x = r[k] ?? ''; const key = String(x); if (!s.has(key)) { s.add(key); seen.push(key); } }
    if (seen.length && seen.every((x) => /^-?\d/.test(x))) seen.sort((a, b) => parseFloat(a) - parseFloat(b));
    return seen;
  }
  function decimals(rows, k) {
    let d = 0;
    for (const r of rows) { const x = r[k]; if (typeof x === 'number' && !Number.isInteger(x)) d = Math.max(d, Math.min(2, (String(x).split('.')[1] || '').length)); }
    return d;
  }
  function fnum(v, dp, plain) {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v !== 'number') return String(v);
    return plain ? v.toFixed(dp) : v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }

  // ============================================================ what it starts as
  /** The kind the report's own chart suggests, with its fields filled in. */
  function defaultView(out, report) {
    const sets = datasets(out); const set = sets[0]; const ch = out.chart || {};
    const groups = set.columns.filter((c) => /^g\d$/.test(c.key)).map((c) => c.key);
    const groupKey = set.columns.some((c) => c.key === '__g') ? '__g' : groups[0] || '';
    const v = { report, type: 'table', data: 0 };
    if (ch.type === 'grouped') Object.assign(v, { type: 'bar', x: ch.x, values: [ch.value], series: ch.series === 'groups' ? groupKey : ch.series, panels: ch.series === 'groups' ? '' : groupKey, vline: ch.vline?.at ?? '' });
    else if (ch.type === 'trend') Object.assign(v, { type: 'bar', x: 'year', values: ['mean'], err: 'se', series: 'side', panels: groupKey || 'taxon',
      ...(groupKey && out.rows[0] ? { onlyCol: 'taxon', only: out.rows[0].taxon } : {}) });
    else if (ch.type === 'bubble') Object.assign(v, { type: 'bubble', x: ch.x, y: ch.y, size: ch.value, panels: groupKey });
    else if (ch.type === 'ratio') Object.assign(v, { type: 'interval', y: groupKey ? '__label' : ch.label, value: 'rr', lo: 'rr_lo', hi: 'rr_hi', top: ch.top || '' });
    else if (ch.type === 'cluster') Object.assign(v, { type: 'tree' });
    if (v.type !== 'table' && v.type !== 'tree' && !v.onlyCol && set.rows.some((r) => r.taxon === 'YOY')) Object.assign(v, { onlyCol: 'taxon', only: '-YOY' });
    return v;
  }
  /** Table columns: everything, with mean ± SE joined where both are there. */
  function tableCols(set, saved = [], totals = '') {
    const keep = new Map(saved.map((c) => [c.key, c]));
    // A list made on the page carries every column in its order; a preset's names only the ones it changes.
    const full = saved.some((c) => 'label' in c);
    // A preset's table lists exactly the columns it shows (`only`); anything else is hidden.
    const only = saved.some((c) => c.only);
    let cols = set.columns.filter((c) => !c.virtual && !c.link).map((c) => ({ key: c.key, show: !only || keep.has(c.key), label: c.label, total: c.num && totals ? totals : '', dp: '', pm: '', as: '', ...(keep.get(c.key) || {}) }));
    if (full) { const at = (k) => { const i = saved.findIndex((c) => c.key === k); return i < 0 ? 1e9 : i; }; cols = cols.sort((a, b) => at(a.key) - at(b.key)); }
    if (!full) {
      for (const c of cols) {
        if (keep.get(c.key)?.pm !== undefined) continue;
        const se = c.key === 'mean' ? 'se' : c.key.endsWith('_mean') ? c.key.replace(/_mean$/, '_se') : null;
        if (se && cols.some((x) => x.key === se)) { c.pm = se; cols.find((x) => x.key === se).show = false; }
      }
    }
    return cols;
  }

  // ============================================================ the controls
  function opt(set, k, blank = '—', filter = () => true) {
    return `<option value="">${blank}</option>${set.columns.filter(filter).map((c) => `<option value="${esc(c.key)}" ${c.key === k ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}`;
  }
  const field = (label, html, tip) => `<label class="rb-f"><span class="lab">${label}${tip ? ` <i class="bi bi-info-circle" title="${esc(tip)}"></i>` : ''}</span>${html}</label>`;
  const sel = (name, inner) => `<select class="sel" data-k="${name}">${inner}</select>`;
  const txt = (name, val, ph = '', type = 'text') => `<input class="inp" data-k="${name}" type="${type}" value="${esc(val ?? '')}" placeholder="${esc(ph)}">`;
  const chk = (name, on, label) => `<label class="rb-chk"><input type="checkbox" data-k="${name}" ${on ? 'checked' : ''}> ${label}</label>`;

  function controls(v, sets, out) {
    const set = sets[v.data] || sets[0];
    const num = (c) => c.num; const any = () => true;
    const types = TYPES.filter(([t]) => t !== 'tree' || out.chart?.type === 'cluster');
    let h = `<div class="rb-types seg">${types.map(([t, l, i]) => `<button type="button" data-type="${t}" class="${v.type === t ? 'on' : ''}"><i class="bi ${i}"></i> ${l}</button>`).join('')}</div>`;
    h += '<div class="rb-grid">';
    if (sets.length > 1 && v.type !== 'tree') h += field('Data', sel('data', sets.map((s, i) => `<option value="${i}" ${i === Number(v.data) ? 'selected' : ''}>${esc(s.title)}</option>`).join('')));
    if (v.type === 'pivot') {
      h += field('Rows', sel('rows', opt(set, v.rows))) + field('Then rows', sel('rows2', opt(set, v.rows2)))
        + field('Across', sel('across', opt(set, v.across))) + field('Values', `<select class="sel" data-k="values" multiple size="3">${set.columns.filter(num).map((c) => `<option value="${esc(c.key)}" ${(v.values || [v.value]).includes(c.key) ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>`, 'Ctrl-click for several: a column each under every heading')
        + field('Combine', sel('agg', AGG.map(([a, l]) => `<option value="${a}" ${a === (v.agg || 'sum') ? 'selected' : ''}>${l}</option>`).join('')), 'When several rows land in one cell')
        + field('Decimals', txt('dp', v.dp, 'auto', 'number'));
    }
    if (v.type === 'bar' || v.type === 'line') {
      h += field(v.horizontal ? 'Categories (down)' : 'Along the bottom', sel('x', opt(set, v.x).replace('</option>', `</option><option value="__cols" ${v.x === '__cols' ? 'selected' : ''}>The values' names</option>`)), 'The values\' names: each value column becomes a category (rock, boulder, sand…)')
        + field('Values', `<select class="sel" data-k="values" multiple size="3">${set.columns.filter(num).map((c) => `<option value="${esc(c.key)}" ${(v.values || []).includes(c.key) ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>`, 'Ctrl-click for several: a bar or line each')
        + field('Split by', sel('series', opt(set, v.series, 'Nothing')), 'A bar or line for each of its values')
        + field('Error bars', sel('err', opt(set, v.err, 'None', num)))
        + field('A panel per', sel('panels', opt(set, v.panels, 'One panel')))
        + field('Combine', sel('agg', AGG.map(([a, l]) => `<option value="${a}" ${a === (v.agg || 'sum') ? 'selected' : ''}>${l}</option>`).join('')), 'When several rows land on one bar');
    }
    if (v.type === 'bubble') {
      h += field('Across', sel('x', opt(set, v.x))) + field('Down', sel('y', opt(set, v.y)))
        + field('Bubble size', sel('size', opt(set, v.size, '—', num))) + field('A panel per', sel('panels', opt(set, v.panels, 'One panel')));
    }
    if (v.type === 'interval') {
      const withLabel = { ...set, columns: [...(set.columns.some((c) => c.key === '__g') || set.columns.some((c) => /^g\d$/.test(c.key)) ? [{ key: '__label', label: 'Groups and taxon' }] : []), ...set.columns] };
      h += field('Down the side', sel('y', opt(withLabel, v.y))) + field('Point', sel('value', opt(set, v.value, '—', num)))
        + field('Interval from', sel('lo', opt(set, v.lo, '—', num))) + field('to', sel('hi', opt(set, v.hi, '—', num)))
        + field('Colour by', sel('series', opt(set, v.series, 'One colour')));
    }
    if (['table', 'pivot', 'bar', 'line', 'bubble', 'interval'].includes(v.type)) {
      h += field('Only where', sel('onlyCol', opt(set, v.onlyCol, 'Every row', any)))
        + field('is', txt('only', v.only, 'a, b (-c leaves out)'))
        + field('And where', sel('minCol', opt(set, v.minCol, 'Any', num))) + field('is at least', txt('min', v.min, 'any', 'number'))
        + field('Sort by', sel('sortCol', opt(set, v.sortCol, 'As it came')))
        + field('Order', sel('sortDir', `<option value="asc" ${v.sortDir !== 'desc' ? 'selected' : ''}>Low to high</option><option value="desc" ${v.sortDir === 'desc' ? 'selected' : ''}>High to low</option>`))
        + field('First rows only', txt('top', v.top, 'all', 'number'));
    }
    if (v.type === 'table') h += `<div class="rb-checks">${chk('merge', v.merge !== false, 'Join repeated names')}</div>`
      + field('Subtotal at each', sel('sub', opt(set, v.sub, 'No subtotals', (c) => !c.num))) + field('Subtotal reads', txt('totalLabel', v.totalLabel, 'Total'))
      + `<div class="rb-checks">${chk('grand', v.grand, 'Grand total')}</div>` + field('Grand total reads', txt('grandLabel', v.grandLabel, 'Total'))
      + field('Decimals', txt('dp', v.dp, 'auto', 'number'), 'For every number column a column of its own does not set');
    if (v.type === 'pivot') h += `<div class="rb-checks">${chk('rowTotal', v.rowTotal, 'Total column')}${chk('colTotal', v.colTotal, 'Total row')}</div>`;
    if (['bar', 'line', 'bubble', 'interval', 'tree'].includes(v.type)) {
      h += field('Left axis title', txt('yTitle', v.yTitle, 'none')) + field('Bottom axis title', txt('xTitle', v.xTitle, 'none'))
        + field('Width (px)', txt('w', v.w, '640', 'number'));
      if (v.type === 'bar' || v.type === 'line') h += field('Panel height (px)', txt('h', v.h, '240', 'number')) + field('Panels per row', txt('perRow', v.perRow, 'auto', 'number')) + field('Line at', txt('vline', v.vline, 'none', 'number'), 'A dashed line at this value on the bottom axis (a length at maturity, say)');
      h += '<div class="rb-checks">';
      if (v.type === 'bar') h += chk('horizontal', v.horizontal, 'Sideways') + chk('stacked', v.stacked, 'Stacked') + chk('labels', v.labels, 'Numbers on bars');
      if (v.type === 'bar' || v.type === 'line') h += chk('shareY', v.shareY, 'Same scale in every panel');
      h += chk('grid', v.grid, 'Gridlines') + '</div>';
    }
    h += '</div>';
    if (v.type === 'table') h += columnEditor(v);
    if (['bar', 'line', 'interval', 'bubble', 'pivot'].includes(v.type)) h += `<div class="rb-series" data-series></div>`;
    return h;
  }
  function columnEditor(v) {
    const cols = v.cols || [];
    const others = (k) => `<option value="">—</option>${cols.filter((c) => c.key !== k).map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join('')}`;
    return `<details class="rb-cols"><summary>Columns: ${cols.filter((c) => c.show).length} of ${cols.length} shown</summary><table><thead><tr><th></th><th>Heading</th><th>In totals</th><th>Decimals</th><th>± with</th><th>Show as</th><th></th></tr></thead><tbody>${
      cols.map((c, i) => `<tr data-i="${i}"><td><input type="checkbox" data-c="show" ${c.show ? 'checked' : ''}></td>
        <td><input class="inp" data-c="label" value="${esc(c.label)}"></td>
        <td><select class="sel" data-c="total">${[['', '—'], ...AGG.slice(0, 4)].map(([a, l]) => `<option value="${a}" ${a === c.total ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
        <td><input class="inp" data-c="dp" type="number" min="0" max="6" placeholder="auto" value="${esc(c.dp)}"></td>
        <td><select class="sel" data-c="pm">${others(c.key).replace(`value="${esc(c.pm)}"`, `value="${esc(c.pm)}" selected`)}</select></td>
        <td><select class="sel" data-c="as"><option value="">The value</option><option value="pct" ${c.as === 'pct' ? 'selected' : ''}>% of the column</option></select></td>
        <td><button type="button" class="linkbtn" data-up="${i}" title="Move up"><i class="bi bi-arrow-up"></i></button></td></tr>`).join('')}</tbody></table></details>`;
  }

  // ============================================================ tables
  const TD = `padding:2px 8px;font-family:${FONT};font-size:10pt;color:#000;vertical-align:top;`;
  function htmlTable(head, body, opts = {}) {
    if (TH.name === 'marp') return darkTable(head, body);
    // head: rows of {text, colspan, rowspan, num}; body: rows of {cells:[{text, num, rowspan}], kind: ''|'sub'|'grand'}
    const th = (c, last) => `<th ${c.colspan > 1 ? `colspan="${c.colspan}"` : ''} ${c.rowspan > 1 ? `rowspan="${c.rowspan}"` : ''} style="${TD}font-weight:bold;text-align:${c.num ? 'right' : 'left'};${c.colspan > 1 ? 'text-align:center;border-bottom:1px solid #000;' : ''}${last || c.rowspan > 1 ? 'border-bottom:1px solid #000;' : ''}">${esc(c.text)}</th>`;
    const rows = body.map((r) => {
      const st = r.kind === 'sub' ? 'font-style:italic;background:#e7e6e6;' : r.kind === 'grand' ? 'font-weight:bold;border-top:1px solid #000;' : '';
      return `<tr>${r.cells.map((c) => (c === null ? '' : `<td ${c.rowspan > 1 ? `rowspan="${c.rowspan}"` : ''} style="${TD}white-space:nowrap;${st}text-align:${c.num ? 'right' : 'left'};${r.kind === 'grand' ? 'border-top:1px solid #000;' : ''}${c.rowspan > 1 ? 'background:#fff;font-style:normal;' : ''}">${esc(c.text)}</td>`)).join('')}</tr>`;
    });
    return `<table style="border-collapse:collapse;border-top:1.5px solid #000;border-bottom:1.5px solid #000;${opts.style || ''}"><thead>${
      head.map((hr, i) => `<tr>${hr.map((c) => th(c, i === head.length - 1)).join('')}</tr>`).join('')}</thead><tbody>${rows.join('')}</tbody></table>`;
  }
  /** The same table in MARP's table style: classes rather than inline ink. */
  function darkTable(head, body) {
    const span = (c) => `${c.colspan > 1 ? ` colspan="${c.colspan}"` : ''}${c.rowspan > 1 ? ` rowspan="${c.rowspan}"` : ''}`;
    const th = (c) => `<th${span(c)} class="${c.num ? 'num' : ''}${c.colspan > 1 ? ' grp' : ''}">${esc(c.text)}</th>`;
    const rows = body.map((r) => `<tr class="${r.kind || ''}">${r.cells.map((c) => (c === null ? '' : `<td${span(c)} class="${c.num ? 'num' : ''}${c.rowspan > 1 ? ' joined' : ''}">${esc(c.text)}</td>`)).join('')}</tr>`);
    return `<div class="rc-tblwrap"><table class="rc-tbl"><thead>${head.map((hr) => `<tr>${hr.map(th).join('')}</tr>`).join('')}</thead><tbody>${rows.join('')}</tbody></table></div>`;
  }
  function drawTable(set, v) {
    const rows = pick(set, v);
    const cols = (v.cols || []).filter((c) => c.show && colOf(set, c.key));
    const dp = (c) => (c.dp !== '' && c.dp !== undefined && c.dp !== null ? Number(c.dp) : v.dp !== '' && v.dp !== undefined && v.dp !== null ? Number(v.dp) : c.as === 'pct' ? 1 : decimals(rows, c.key));
    const pmDp = (c) => { const k = cols.find((x) => x.key === c.pm); return k ? dp(k) : decimals(rows, c.pm); };
    // A share is of the whole column as the query returned it, before rows are left out.
    const whole = (k) => set.rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const shareOf = Object.fromEntries(cols.filter((c) => c.as === 'pct').map((c) => [c.key, whole(c.key)]));
    const valOf = (c, r) => (c.as === 'pct' ? (r[c.key] === null || r[c.key] === undefined || !shareOf[c.key] ? null : (100 * r[c.key]) / shareOf[c.key]) : r[c.key]);
    const cell = (c, r) => {
      const col = colOf(set, c.key); const val = valOf(c, r);
      const t = col.num ? fnum(val, dp(c), col.plain) : String(val ?? '');
      return { text: c.pm && val !== null && val !== undefined && r[c.pm] !== null && r[c.pm] !== undefined ? `${t} ± ${fnum(r[c.pm], pmDp(c), false)}` : t, num: col.num };
    };
    const totalRow = (rs, label, kind) => {
      let placed = false;
      return { kind, cells: cols.map((c) => {
        const col = colOf(set, c.key);
        if (c.total && col.num) return { text: fnum(aggregate(rs.map((r) => valOf(c, r)), c.total), dp(c), col.plain), num: true };
        if (!col.num && !placed) { placed = true; return { text: label, num: false }; }
        return { text: '', num: col.num };
      }) };
    };
    const body = [];
    const tl = v.totalLabel || 'Total';
    let start = 0;
    rows.forEach((r, i) => {
      body.push({ kind: '', cells: cols.map((c) => cell(c, r)), r });
      const next = rows[i + 1];
      if (v.sub && (!next || String(next[v.sub]) !== String(r[v.sub]))) { body.push(totalRow(rows.slice(start, i + 1), tl, 'sub')); start = i + 1; }
    });
    if (v.grand) body.push(totalRow(rows, v.grandLabel || 'Total', 'grand'));
    // Repeated names in the leading text columns become one cell down the rows they cover.
    if (v.merge !== false) {
      const subIdx = cols.findIndex((c) => c.key === v.sub);
      const lead = []; for (const c of cols) { if (colOf(set, c.key).num) break; lead.push(cols.indexOf(c)); }
      for (const ci of lead) {
        let i = 0;
        while (i < body.length) {
          const b = body[i]; if (!b.r) { i++; continue; }
          let j = i + 1;
          const same = (x) => x.r && lead.slice(0, lead.indexOf(ci) + 1).every((k) => String(x.r[cols[k].key]) === String(b.r[cols[k].key]));
          // A subtotal of this name, or of a name inside it, stays inside the joined cell.
          while (j < body.length) {
            if (same(body[j])) { j++; continue; }
            if (body[j].kind === 'sub' && subIdx >= ci) { j++; if (subIdx === ci) break; continue; }
            break;
          }
          if (j - i > 1) {
            b.cells[ci] = { ...b.cells[ci], rowspan: j - i };
            for (let k = i + 1; k < j; k++) body[k].cells[ci] = null;
          }
          i = j;
        }
      }
      // A subtotal whose label cell was joined into the name above gets it in its first cell left.
      for (const b of body) if (b.kind === 'sub' && !b.cells.some((c) => c && (c.text === 'Total' || c.text === tl))) { const f = b.cells.findIndex((c) => c !== null); if (f >= 0 && !b.cells[f].num) b.cells[f] = { ...b.cells[f], text: tl }; }
    }
    return htmlTable([cols.map((c) => ({ text: c.label, num: colOf(set, c.key).num }))], body);
  }
  function drawPivot(set, v) {
    const rows = pick(set, v);
    const vals = (v.values && v.values.length ? v.values : [v.value]).filter((k) => k && colOf(set, k));
    if (!v.rows || !v.across || !vals.length) return note('Pick the rows, across and value.');
    const rk = [v.rows, v.rows2].filter(Boolean);
    const across = levels(rows, v.across);
    const keyOf = (r) => rk.map((k) => String(r[k] ?? '')).join('\u0001');
    const order = []; const seen = new Set();
    for (const r of rows) { const k = keyOf(r); if (!seen.has(k)) { seen.add(k); order.push(k); } }
    if (!v.sortCol) order.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const inRow = (rk2) => rows.filter((r) => rk2 === null || keyOf(r) === rk2);
    const cellVals = (rs, a, k) => rs.filter((r) => a === null || String(r[v.across] ?? '') === a).flatMap((r) => (k ? [r[k]] : vals.map((x) => r[x])));
    const dp = v.dp === '' || v.dp === undefined ? Math.max(...vals.map((k) => decimals(rows, k))) : Number(v.dp);
    const plain = colOf(set, vals[0])?.plain;
    const f = (x) => fnum(x, dp, plain);
    const line = (rs) => [...across.flatMap((a) => vals.map((k) => ({ text: f(aggregate(cellVals(rs, a, k), v.agg)), num: true }))),
      ...(v.rowTotal ? [{ text: f(aggregate(cellVals(rs, null, null), v.agg)), num: true }] : [])];
    const body = order.map((k) => ({ kind: '', r: Object.fromEntries(rk.map((c, i) => [c, k.split('\u0001')[i]])), cells: [
      ...k.split('\u0001').map((t) => ({ text: t })), ...line(inRow(k))] }));
    if (v.colTotal) body.push({ kind: 'grand', cells: [{ text: 'Total' }, ...rk.slice(1).map(() => ({ text: '' })), ...line(rows)] });
    // The first row column joins its repeats, as in the table.
    if (rk.length > 1) {
      let i = 0;
      while (i < body.length) { const b = body[i]; if (!b.r) { i++; continue; } let j = i + 1; while (j < body.length && body[j].r && body[j].r[rk[0]] === b.r[rk[0]]) j++;
        if (j - i > 1) { b.cells[0] = { ...b.cells[0], rowspan: j - i }; for (let k = i + 1; k < j; k++) body[k].cells[0] = null; } i = j; }
    }
    const tot = { text: nameOf(v, 'Total'), rowspan: vals.length > 1 ? 2 : 2, num: true };
    const head = vals.length > 1
      ? [[...rk.map((k) => ({ text: labelOf(set, k), rowspan: 2 })), ...across.map((a) => ({ text: a, colspan: vals.length })), ...(v.rowTotal ? [tot] : [])],
        across.flatMap(() => vals.map((k) => ({ text: nameOf(v, labelOf(set, k)), num: true })))]
      : [[...rk.map((k) => ({ text: labelOf(set, k), rowspan: 2 })), { text: labelOf(set, v.across), colspan: across.length }, ...(v.rowTotal ? [tot] : [])],
        across.map((a) => ({ text: a, num: true }))];
    return htmlTable(head, body);
  }

  // ============================================================ figures
  const meas = document.createElement('canvas').getContext('2d');
  const tw = (s, size = 12, bold = false) => { meas.font = `${bold ? 'bold ' : ''}${size}px Arial`; return meas.measureText(String(s)).width; };
  function nice(lo, hi, n = 5) {
    if (lo === hi) { hi = lo + 1; }
    const span = hi - lo; const raw = span / n; const p = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => span / s <= n * 1.02) || 10 * p;
    const a = Math.floor(lo / step + 0.01) * step; const b = Math.ceil(hi / step - 0.01) * step;
    const ticks = []; for (let t = a; t <= b + step / 2; t += step) ticks.push(Number(t.toPrecision(10)));
    const dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9) + (String(step / p).includes('.') ? 1 : 0));
    return { lo: a, hi: b, ticks, dp: Math.min(dp, 6) };
  }
  /** Cut a name to fit, with an ellipsis. */
  function clip(s, w, size = 12, bold = false) { s = String(s); if (tw(s, size, bold) <= w) return s; while (s.length > 1 && tw(s + '…', size, bold) > w) s = s.slice(0, -1); return s + '…'; }
  const T = (x, y, s, o = {}) => `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${TH.font}" font-size="${o.size || 12}" ${o.bold ? 'font-weight="bold"' : ''} ${o.anchor ? `text-anchor="${o.anchor}"` : ''} ${o.rot ? `transform="rotate(${o.rot} ${x.toFixed(1)} ${y.toFixed(1)})"` : ''} fill="${o.fill || TH.ink}">${esc(s)}</text>`;
  const Ln = (x1, y1, x2, y2, o = {}) => `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${o.c || TH.line}" stroke-width="${o.w || 1}" ${o.dash ? `stroke-dasharray="${o.dash}"` : ''}/>`;

  function seriesNames(set, v, rows) {
    const vals = (v.values || []).filter((k) => colOf(set, k));
    const byCol = v.series ? levels(rows, v.series) : [''];
    const out = [];
    for (const k of vals) for (const s of byCol) out.push({ id: `${k}\u0001${s}`, key: k, s, name: vals.length > 1 ? (s ? `${labelOf(set, k)} · ${s}` : labelOf(set, k)) : s || labelOf(set, k) });
    return out;
  }
  /** What a bar or line chart draws: with x "__cols" the value columns are the categories. */
  function barSeries(set, v, rows) {
    if (v.x !== '__cols') return seriesNames(set, v, rows);
    return (v.series ? levels(rows, v.series) : ['']).map((x) => ({ s: x, name: x || 'Value' }));
  }
  // A colour picked on the page is kept on the dashboard too, unless it is the paper's black.
  function colourOf(v, name, i) { const c = (v.colours || {})[name]; return c && !(TH.name === 'marp' && c === '#000000') ? c : TH.palette[i % TH.palette.length]; }
  function nameOf(v, name) { return (v.names || {})[name] ?? name; }

  /** Legend across the top: swatch, name. Returns [svg, height]. */
  function legend(items, W) {
    let x = 0; let y = 14; let s = '';
    const shown = items.filter((it) => it.name !== '');
    if (shown.length < 2) return ['', 0];
    const parts = shown.map((it) => ({ ...it, w: 16 + tw(it.name) + 18 }));
    const rows = [[]]; let rw = 0;
    for (const p of parts) { if (rw + p.w > W && rows[rows.length - 1].length) { rows.push([]); rw = 0; } rows[rows.length - 1].push(p); rw += p.w; }
    rows.forEach((r, ri) => {
      const total = r.reduce((a, p) => a + p.w, 0); x = (W - total) / 2; y = 14 + ri * 18;
      for (const p of r) { s += p.mark === 'dot' ? `<circle cx="${x + 6}" cy="${y - 4}" r="5" fill="${p.colour}"/>` : `<rect x="${x}" y="${y - 10}" width="11" height="11" fill="${p.colour}"/>`; s += T(x + 16, y, p.name); x += p.w; }
    });
    return [s, rows.length * 18 + 6];
  }

  /** What hovering a bar or point says: where it is, which series, the value and its error. */
  function markTip(panel, cat, series, pt) {
    const val = fnum(pt.y, Math.max(decimals([{ y: pt.y }], 'y'), 0));
    return [panel, cat].filter(Boolean).join(' · ') + (series ? ` · ${series}` : '') + `: ${val}${pt.e ? ` ± ${fnum(pt.e, decimals([{ e: pt.e }], 'e'))}` : ''}`;
  }
  /** Bars or lines: categories along one axis, values on the other, a panel per value of `panels`. */
  function figBars(set, v) {
    const rows = pick(set, v);
    if (!v.x || !(v.values || []).length) return null;
    const panels = v.panels ? levels(rows, v.panels) : [''];
    const flip = v.x === '__cols';
    const vals = (v.values || []).filter((k) => colOf(set, k));
    const cats = flip ? vals.map((k) => labelOf(set, k)) : levels(rows, v.x);
    const series = barSeries(set, v, rows);
    const agg = v.agg || 'sum';
    const get = (p, ci, si) => {
      const s = series[si]; const key = flip ? vals[ci] : s.key;
      const rs = rows.filter((r) => (!v.panels || String(r[v.panels] ?? '') === p) && (flip || String(r[v.x] ?? '') === cats[ci]) && (!v.series || String(r[v.series] ?? '') === s.s));
      if (!rs.length) return null;
      return { y: aggregate(rs.map((r) => r[key]), agg), e: v.err && !flip ? aggregate(rs.map((r) => r[v.err]), 'first') : null };
    };
    const data = panels.map((p) => cats.map((c, ci) => series.map((x, si) => get(p, ci, si))));
    const extent = (pd) => { let lo = 0; let hi = 0;
      pd.forEach((cs) => { if (v.stacked && v.type === 'bar') { let pos = 0; cs.forEach((d) => { if (d && d.y > 0) pos += d.y; }); hi = Math.max(hi, pos); }
        else cs.forEach((d) => { if (d && d.y !== null) { hi = Math.max(hi, d.y + (d.e || 0)); lo = Math.min(lo, d.y - (d.e || 0)); } }); });
      return [lo, hi]; };
    const all = data.map(extent); const gl = Math.min(...all.map((e) => e[0])); const gh = Math.max(...all.map((e) => e[1]));
    const perRow = Number(v.perRow) || (panels.length <= 1 ? 1 : panels.length <= 4 ? 2 : 3);
    const W = Number(v.w) || TH.w || Math.max(640, perRow * 250); const PH = Number(v.h) || 240;
    const prows = Math.ceil(panels.length / perRow);
    const items = series.map((s, i) => ({ name: nameOf(v, s.name), colour: colourOf(v, s.name, i), mark: v.type === 'line' ? 'dot' : 'box' }));
    const [lg, lgH] = legend(items, W);
    const yT = v.yTitle ? 20 : 0; const xT = v.xTitle ? 22 : 0;
    const pw = (W - yT) / perRow;
    const horiz = v.type === 'bar' && v.horizontal;
    let body = '';
    panels.forEach((p, pi) => {
      const ox = yT + (pi % perRow) * pw; const oy = lgH + Math.floor(pi / perRow) * PH;
      const [lo0, hi0] = v.shareY ? [gl, gh] : all[pi];
      const sc = nice(lo0, hi0 || 1);
      const tickLab = sc.ticks.map((t) => fnum(t, sc.dp));
      const head = p ? 20 : 6;
      const catW = Math.max(...cats.map((c) => tw(nameOf(v, c), 11)));
      let left; let bottom; let rot = false;
      if (horiz) { left = Math.min(catW + 10, pw * 0.45); bottom = 22; }
      else {
        left = Math.max(...tickLab.map((t) => tw(t, 11))) + 10;
        const slot = (pw - left - 10) / Math.max(cats.length, 1);
        rot = catW > slot - 4; bottom = rot ? Math.min(catW, 110) * 0.72 + 16 : 22;
      }
      const x0 = ox + left; const x1 = ox + pw - 10; const y0 = oy + head; const y1 = oy + PH - bottom;
      if (p) body += T(x0, oy + 14, clip(nameOf(v, p), ox + pw - x0 - 6, 12, true), { bold: true });
      const val = (t) => (horiz ? x0 + ((t - sc.lo) / (sc.hi - sc.lo)) * (x1 - x0) : y1 - ((t - sc.lo) / (sc.hi - sc.lo)) * (y1 - y0));
      const n = Math.max(cats.length, 1); const slot = ((horiz ? y1 - y0 : x1 - x0)) / n;
      // Axes and ticks.
      sc.ticks.forEach((t, i) => {
        const at = val(t);
        if (horiz) { if (v.grid) body += Ln(at, y0, at, y1, { c: TH.grid }); body += Ln(at, y1, at, y1 + 4) + T(at, y1 + 16, tickLab[i], { size: 11, anchor: 'middle' }); }
        else { if (v.grid) body += Ln(x0, at, x1, at, { c: TH.grid }); body += Ln(x0 - 4, at, x0, at) + T(x0 - 6, at + 4, tickLab[i], { size: 11, anchor: 'end' }); }
      });
      body += horiz ? Ln(x0, y0, x0, y1) + Ln(x0, y1, x1, y1) : Ln(x0, y0, x0, y1) + Ln(x0, y1, x1, y1);
      if (sc.lo < 0) body += horiz ? Ln(val(0), y0, val(0), y1) : Ln(x0, val(0), x1, val(0));
      cats.forEach((c, ci) => {
        const mid = (horiz ? y0 : x0) + slot * (ci + 0.5);
        const cn = nameOf(v, c);
        if (horiz) body += T(x0 - 6, mid + 4, cn, { size: 11, anchor: 'end' });
        else body += rot ? T(mid + 3, y1 + 12, cn, { size: 11, anchor: 'end', rot: -45 }) : T(mid, y1 + 15, cn, { size: 11, anchor: 'middle' });
      });
      const d = data[pi];
      if (v.type === 'line') {
        series.forEach((s, si) => {
          const col = colourOf(v, s.name, si);
          const pts = cats.map((c, ci) => (d[ci][si] && d[ci][si].y !== null ? [x0 + slot * (ci + 0.5), val(d[ci][si].y), d[ci][si]] : null));
          let path = ''; pts.forEach((pt) => { if (pt) path += `${path ? 'L' : 'M'}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`; });
          body += `<path d="${path}" fill="none" stroke="${col}" stroke-width="1.5"/>`;
          pts.forEach((pt, ci) => { if (!pt) return;
            if (pt[2].e) body += Ln(pt[0], val(pt[2].y - pt[2].e), pt[0], val(pt[2].y + pt[2].e)) + Ln(pt[0] - 4, val(pt[2].y - pt[2].e), pt[0] + 4, val(pt[2].y - pt[2].e)) + Ln(pt[0] - 4, val(pt[2].y + pt[2].e), pt[0] + 4, val(pt[2].y + pt[2].e));
            body += `<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="${TH.name === 'marp' ? 4.5 : 3.5}" fill="${col}"${tip(markTip(p, cats[ci], s.name, pt[2]))}/>`;
            if (v.labels) body += T(pt[0], pt[1] - 7, fnum(pt[2].y, decimals([{ y: pt[2].y }], 'y')), { size: 10, anchor: 'middle' }); });
        });
      } else {
        const groupW = slot * 0.8; const bw = v.stacked ? slot * 0.6 : groupW / Math.max(series.length, 1);
        cats.forEach((c, ci) => {
          const start = (horiz ? y0 : x0) + slot * ci + (slot - (v.stacked ? bw : groupW)) / 2;
          let acc = 0;
          series.forEach((s, si) => {
            const pt = d[ci][si]; if (!pt || pt.y === null) return;
            const col = colourOf(v, s.name, si);
            const a = v.stacked ? acc : 0; const b = v.stacked ? acc + pt.y : pt.y; if (v.stacked) acc += pt.y;
            const pos = v.stacked ? start : start + si * bw;
            const p1 = val(Math.max(a, sc.lo)); const p2 = val(b);
            const t = tip(markTip(p, c, s.name, pt));
            // On the dashboard a bar's end away from the axis is rounded and bars keep a hairline apart.
            const rx = TH.name === 'marp' && !v.stacked ? ' rx="2"' : '';
            const gap = TH.name === 'marp' ? 1 : 0;
            if (horiz) body += `<rect x="${Math.min(p1, p2).toFixed(1)}" y="${pos.toFixed(1)}" width="${Math.abs(p2 - p1).toFixed(1)}" height="${Math.max(bw * 0.95 - gap, 1).toFixed(1)}" fill="${col}"${rx}${t}/>`;
            else body += `<rect x="${pos.toFixed(1)}" y="${Math.min(p1, p2).toFixed(1)}" width="${Math.max(bw * 0.95 - gap, 1).toFixed(1)}" height="${Math.abs(p2 - p1).toFixed(1)}" fill="${col}"${rx}${t}/>`;
            const m = pos + bw * 0.475;
            if (pt.e && !v.stacked) {
              const e1 = val(pt.y - pt.e); const e2 = val(pt.y + pt.e);
              body += horiz ? Ln(e1, m, e2, m) + Ln(e2, m - 3, e2, m + 3) + Ln(e1, m - 3, e1, m + 3) : Ln(m, e1, m, e2) + Ln(m - 3, e2, m + 3, e2) + Ln(m - 3, e1, m + 3, e1);
            }
            if (v.labels) {
              const lab = fnum(pt.y, decimals([{ y: pt.y }], 'y'));
              body += v.stacked ? (horiz ? T((p1 + p2) / 2, m + 4, lab, { size: 10, anchor: 'middle' }) : T(m, (p1 + p2) / 2 + 4, lab, { size: 10, anchor: 'middle' }))
                : horiz ? T(p2 + 4, m + 4, lab, { size: 10 }) : T(m, p2 - 4, lab, { size: 10, anchor: 'middle' });
            }
          });
        });
      }
      // A dashed line at a value of the bottom axis: bins are placed by their starting number.
      if (v.vline !== '' && v.vline !== undefined && v.vline !== null && !horiz) {
        const at = Number(v.vline); const starts = cats.map((c) => parseFloat(c));
        if (starts.every((s) => !Number.isNaN(s)) && starts.length > 1) {
          const width = starts[1] - starts[0]; const i = starts.findIndex((s) => at >= s && at < s + width);
          if (i >= 0) { const x = x0 + slot * (i + (at - starts[i]) / width); body += Ln(x, y0, x, y1, { dash: '5 4', w: 1.5 }); }
        }
      }
    });
    const H = lgH + prows * PH + xT;
    let svg = lg + body;
    if (v.yTitle) svg += T(12, lgH + (prows * PH) / 2, v.yTitle, { anchor: 'middle', rot: -90 });
    if (v.xTitle) svg += T(yT + (W - yT) / 2, H - 6, v.xTitle, { anchor: 'middle' });
    return wrap(svg, W, H);
  }

  function figBubbles(set, v) {
    const rows = pick(set, v);
    if (!v.x || !v.y || !v.size) return null;
    const panels = v.panels ? levels(rows, v.panels) : [''];
    const xs = levels(rows, v.x); const ys = []; const seen = new Set();
    for (const r of rows) { const k = String(r[v.y] ?? ''); if (!seen.has(k)) { seen.add(k); ys.push(k); } }
    const vmax = Math.max(...rows.map((r) => Number(r[v.size]) || 0), 0) || 1;
    const rowH = 22;
    const left = Math.max(...ys.map((y) => tw(y, 11))) + 12 + (v.yTitle ? 20 : 0);
    const W = Number(v.w) || TH.w || Math.max(640, left + 10 + xs.length * 30);
    const plotW = W - left - 10; const slot = plotW / Math.max(xs.length, 1);
    const rmax = Math.min(slot, rowH * 1.6) / 2;
    const xw = Math.max(...xs.map((c) => tw(c, 11))); const rot = xw > slot - 4;
    const PH = ys.length * rowH + (rot ? Math.min(xw, 110) * 0.72 + 20 : 30) + 14;
    // Size key: three bubbles from the largest down.
    const keys = [vmax, vmax / 2, vmax / 4].map((k) => Number(k.toPrecision(2)));
    let x = 0; let key = '';
    keys.forEach((k) => { const r = rmax * Math.sqrt(k / vmax); key += `<circle cx="${x + r}" cy="${rmax + 2}" r="${r.toFixed(1)}" fill="none" stroke="${TH.line}"/>` + T(x + 2 * r + 4, rmax + 6, fnum(k, decimals([{ k }], 'k'))); x += 2 * r + 12 + tw(fnum(k, 2)); });
    const keyH = 2 * rmax + 10;
    let body = `<g transform="translate(${(W - x) / 2},0)">${key}</g>`;
    panels.forEach((p, pi) => {
      const oy = keyH + pi * PH; const head = p ? 20 : 6; const y0 = oy + head;
      if (p) body += T(left, oy + 14, nameOf(v, p), { bold: true });
      ys.forEach((y, yi) => { const cy = y0 + rowH * (yi + 0.5); body += T(left - 6, cy + 4, y, { size: 11, anchor: 'end' }); if (v.grid) body += Ln(left, cy, W - 10, cy, { c: TH.grid }); });
      const yb = y0 + rowH * ys.length;
      body += Ln(left, y0, left, yb) + Ln(left, yb, W - 10, yb);
      xs.forEach((c, ci) => { const mx = left + slot * (ci + 0.5); body += rot ? T(mx + 3, yb + 12, c, { size: 11, anchor: 'end', rot: -45 }) : T(mx, yb + 15, c, { size: 11, anchor: 'middle' }); });
      for (const r of rows) {
        if (v.panels && String(r[v.panels] ?? '') !== p) continue;
        const val = Number(r[v.size]) || 0; if (val <= 0) continue;
        const ci = xs.indexOf(String(r[v.x] ?? '')); const yi = ys.indexOf(String(r[v.y] ?? ''));
        const rad = rmax * Math.sqrt(val / vmax);
        body += `<circle cx="${(left + slot * (ci + 0.5)).toFixed(1)}" cy="${(y0 + rowH * (yi + 0.5)).toFixed(1)}" r="${Math.max(rad, 0.8).toFixed(1)}" fill="${colourOf(v, 'Bubbles', 0)}" fill-opacity="0.75" stroke="${TH.name === 'marp' ? 'none' : '#000'}" stroke-width="0.6"${tip(`${r[v.y]} · ${r[v.x]}${p ? ` · ${p}` : ''}: ${fnum(val, decimals([{ val }], 'val'))}`)}/>`;
      }
    });
    const H = keyH + panels.length * PH + (v.xTitle ? 22 : 0);
    if (v.yTitle) body += T(12, keyH + (panels.length * PH) / 2, v.yTitle, { anchor: 'middle', rot: -90 });
    if (v.xTitle) body += T(left + plotW / 2, H - 6, v.xTitle, { anchor: 'middle' });
    return wrap(body, W, H);
  }

  function figInterval(set, v) {
    let rows = pick(set, v);
    if (!v.y || !v.value) return null;
    const groups = set.columns.filter((c) => /^g\d$/.test(c.key)).map((c) => c.key);
    const lab = (r) => (v.y === '__label' ? [...groups.map((g) => r[g]), r.taxon].filter(Boolean).join(' · ') : String(r[v.y] ?? ''));
    rows = rows.filter((r) => r[v.value] !== null && r[v.value] !== undefined);
    const vals = rows.flatMap((r) => [r[v.value], v.lo ? r[v.lo] : null, v.hi ? r[v.hi] : null]).filter((x) => x !== null && x !== undefined).map(Number);
    const sc = nice(Math.min(0, ...vals), Math.max(0, ...vals));
    const W = Number(v.w) || TH.w || 640; const rowH = 20;
    const sNames = v.series ? levels(rows, v.series) : [''];
    const items = sNames.map((s, i) => ({ name: nameOf(v, s), colour: v.series ? colourOf(v, s, i) : (v.colours || {})[''] || TH.ink, mark: 'dot' }));
    const [lg, lgH] = legend(items, W);
    const left = Math.max(...rows.map((r) => tw(lab(r), 11)), 20) + 12 + (v.yTitle ? 20 : 0);
    const y0 = lgH + 6; const y1 = y0 + rows.length * rowH; const x0 = left; const x1 = W - 12;
    const X = (t) => x0 + ((t - sc.lo) / (sc.hi - sc.lo)) * (x1 - x0);
    let body = lg;
    sc.ticks.forEach((t) => { const at = X(t); if (v.grid) body += Ln(at, y0, at, y1, { c: TH.grid }); body += Ln(at, y1, at, y1 + 4) + T(at, y1 + 16, fnum(t, sc.dp), { size: 11, anchor: 'middle' }); });
    body += Ln(x0, y0, x0, y1) + Ln(x0, y1, x1, y1) + Ln(X(0), y0, X(0), y1, { dash: '4 3' });
    rows.forEach((r, i) => {
      const cy = y0 + rowH * (i + 0.5); const col = items[Math.max(0, sNames.indexOf(String(r[v.series] ?? '')))].colour;
      body += T(x0 - 6, cy + 4, lab(r), { size: 11, anchor: 'end' });
      if (v.lo && v.hi && r[v.lo] !== null && r[v.hi] !== null) body += Ln(X(r[v.lo]), cy, X(r[v.hi]), cy, { c: col }) + Ln(X(r[v.lo]), cy - 3, X(r[v.lo]), cy + 3, { c: col }) + Ln(X(r[v.hi]), cy - 3, X(r[v.hi]), cy + 3, { c: col });
      body += `<circle cx="${X(r[v.value]).toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="${col}"${tip(`${lab(r)}: ${fnum(r[v.value], decimals([r], v.value) || 2)}${v.lo && v.hi && r[v.lo] !== null && r[v.hi] !== null ? ` (${fnum(r[v.lo], 2)} to ${fnum(r[v.hi], 2)})` : ''}`)}/>`;
    });
    const H = y1 + 24 + (v.xTitle ? 20 : 0);
    if (v.yTitle) body += T(12, (y0 + y1) / 2, v.yTitle, { anchor: 'middle', rot: -90 });
    if (v.xTitle) body += T((x0 + x1) / 2, H - 6, v.xTitle, { anchor: 'middle' });
    return wrap(body, W, H);
  }

  function figTree(out, v) {
    const tree = out.chart?.tree; if (!tree) return null;
    const leaves = []; (function walk(n) { if (n.c) n.c.forEach(walk); else leaves.push(n); })(tree);
    const W = Number(v.w) || TH.w || 640; const rowH = 20;
    const left = Math.max(...leaves.map((l) => tw(l.label, 11))) + 14;
    const H = leaves.length * rowH + 34 + (v.xTitle ? 20 : 0);
    const maxH = tree.h || 1; const sc = nice(0, maxH);
    const X = (h) => left + (h / sc.hi) * (W - left - 14);
    let s = '';
    (function place(n) {
      if (!n.c) { const i = leaves.indexOf(n); n.y = 6 + i * rowH + rowH / 2; n.x = X(0); s += T(left - 6, n.y + 4, n.label, { size: 11, anchor: 'end' }); return; }
      n.c.forEach(place); n.x = X(n.h); n.y = (n.c[0].y + n.c[n.c.length - 1].y) / 2;
      for (const ch of n.c) s += Ln(ch.x, ch.y, n.x, ch.y);
      s += Ln(n.x, n.c[0].y, n.x, n.c[n.c.length - 1].y);
    })(tree);
    const yb = 6 + leaves.length * rowH + 4;
    s += Ln(left, yb, X(sc.hi), yb);
    sc.ticks.forEach((t) => { s += Ln(X(t), yb, X(t), yb + 4) + T(X(t), yb + 16, fnum(t, sc.dp), { size: 11, anchor: 'middle' }); });
    if (v.xTitle) s += T((left + W) / 2, H - 6, v.xTitle, { anchor: 'middle' });
    return wrap(s, W, H);
  }
  const wrap = (inner, W, H) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Math.ceil(H)}" viewBox="0 0 ${W} ${Math.ceil(H)}" style="background:${TH.bg};display:block"${TH.name === 'marp' ? ' class="rc-svg"' : ''}>${inner}</svg>`;

  // ============================================================ out of the page
  async function svgToPng(svgEl, scale = 3) {
    const xml = new XMLSerializer().serializeToString(svgEl);
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    await img.decode();
    const c = document.createElement('canvas'); c.width = svgEl.width.baseVal.value * scale; c.height = svgEl.height.baseVal.value * scale;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }
  function flash(btn, text) { const was = btn.innerHTML; btn.innerHTML = `<i class="bi bi-check2"></i> ${text}`; setTimeout(() => { btn.innerHTML = was; }, 1500); }

  // ============================================================ the panel
  // Whether the settings are folded, kept across redraws. Unset: folded on a phone, where they fill the screen.
  let settingsOpen = null;
  /** Fills the fields a kind needs, the first time it is picked; changes `v` in place. */
  function prepare(out, v, sets = datasets(out)) {
    if (v.type === 'table') { const set = sets[v.data] || sets[0]; v.cols = tableCols(set, v.cols || [], v.totals); }
    const set = sets[v.data] || sets[0];
    const text = set.columns.filter((c) => !c.num && !c.virtual).map((c) => c.key);
    // The number to show first: one that differs from row to row, so not a count of units every row shares.
    const all = set.columns.filter((c) => c.num).map((c) => c.key);
    const varies = (k) => new Set(set.rows.map((r) => r[k])).size > 1;
    const nums = [...all.filter(varies), ...all.filter((k) => !varies(k))];
    const has = (k) => k && (set.columns.some((c) => c.key === k) || k === '__label' || k === '__cols');
    if (v.type === 'pivot') { if (!has(v.rows)) v.rows = text[0] || ''; if (!has(v.across)) v.across = text[1] || ''; if (!has(v.value)) v.value = nums[0] || '';
      v.values = (v.values || []).filter(has); if (!v.values.length && v.value) v.values = [v.value]; }
    if (v.type === 'bar' || v.type === 'line') { if (!has(v.x)) v.x = set.columns.find((c) => c.key === '__g')?.key || text[0] || ''; v.values = (v.values || []).filter(has); if (!v.values.length && nums[0]) v.values = [nums[0]]; }
    if (v.type === 'bubble') { if (!has(v.x)) v.x = text[1] || text[0] || ''; if (!has(v.y)) v.y = text[0] || ''; if (!has(v.size)) v.size = nums[nums.length - 1] || ''; }
    if (v.type === 'interval') { if (!has(v.y)) v.y = text[0] || ''; if (!has(v.value)) v.value = nums[0] || ''; }
    return v;
  }

  /** One row of numbers reads better as tiles than as a one-row table: the dashboard's headline. */
  function tiles(set, v) {
    const rows = pick(set, v);
    const cols = (v.cols || []).filter((c) => c.show && colOf(set, c.key));
    const nums = cols.filter((c) => colOf(set, c.key).num);
    if (rows.length !== 1 || nums.length < 2) return null;
    const r = rows[0];
    const named = cols.filter((c) => !colOf(set, c.key).num).map((c) => r[c.key]).filter(Boolean).join(' · ');
    const dp = (c) => (c.dp !== '' && c.dp !== undefined && c.dp !== null ? Number(c.dp) : v.dp !== '' && v.dp !== undefined && v.dp !== null ? Number(v.dp) : decimals(rows, c.key));
    return `${named ? `<div class="rc-tiles-hd">${esc(named)}</div>` : ''}<div class="rc-tiles">${nums.map((c) => `<div class="rc-tile"><div class="rc-tile-lab">${esc(c.label)}</div><div class="rc-tile-num">${esc(fnum(r[c.key], dp(c), colOf(set, c.key).plain) || '—')}${
      c.pm && r[c.pm] !== null && r[c.pm] !== undefined ? `<span class="rc-tile-pm">± ${esc(fnum(r[c.pm], dp(c)))}</span>` : ''}</div></div>`).join('')}</div>`;
  }

  /** The table or figure in MARP's own colours, for a dashboard. Returns HTML. */
  function dashboard(out, view, width) {
    const sets = datasets(out);
    const v = prepare(out, view, sets);
    const s = sets[v.data] || sets[0];
    // Drawn at the card's own width, so its words are their real size on a phone and fill a wide card.
    TH = { ...MARP, w: width ? Math.max(300, Math.round(width)) : 0 };
    try {
      const html = v.type === 'table' ? tiles(s, v) || drawTable(s, v) : v.type === 'pivot' ? drawPivot(s, v) : v.type === 'bubble' ? figBubbles(s, v)
        : v.type === 'interval' ? figInterval(s, v) : v.type === 'tree' ? figTree(out, v) : figBars(s, v);
      return html || note('Pick what goes where in the settings.');
    } catch (e) { return `<p class="rc-note err">${esc(e.message)}</p>`; } finally { TH = PAPER; }
  }

  // One hover note for every dashboard mark on the page: follows the pointer, and a tap shows it on a phone.
  let tipEl = null;
  function showTip(e) {
    const m = e.target.closest && e.target.closest('.rc-card [data-tip]');
    if (!m) { if (tipEl) tipEl.hidden = true; return; }
    if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'rc-tip'; document.body.appendChild(tipEl); }
    tipEl.textContent = m.dataset.tip; tipEl.hidden = false;
    const x = Math.min(e.clientX + 12, window.innerWidth - tipEl.offsetWidth - 8);
    const y = e.clientY - tipEl.offsetHeight - 12 < 4 ? e.clientY + 16 : e.clientY - tipEl.offsetHeight - 12;
    tipEl.style.left = `${Math.max(4, x)}px`; tipEl.style.top = `${y}px`;
  }
  document.addEventListener('pointermove', showTip);
  document.addEventListener('pointerdown', showTip);

  /**
   * Draws the controls and the result into `host`. `view` is changed in place; `onChange(view)`
   * is told after every change so the page can keep it in the address. `mode` 'marp' draws the
   * dashboard version in place of the written report's.
   */
  function render(host, out, view, onChange, fileName, mode = 'paper') {
    const sets = datasets(out);
    const v = prepare(out, view, sets);
    const marp = mode === 'marp';
    // A desktop has no fold to open, so the settings are always open there.
    const wide = !matchMedia('(max-width: 759px)').matches;
    if (settingsOpen === null) settingsOpen = wide;
    // The dashboard view has nothing to copy: Copy and PNG are for the written report's version.
    host.innerHTML = `<details class="rb-fold" ${settingsOpen || wide ? 'open' : ''}><summary><i class="bi bi-sliders"></i> Table and figure settings</summary><div class="rb-ctl">${controls(v, sets, out)}</div></details>
      ${marp ? '' : `<div class="paper-tools"><button class="btn sm" type="button" data-copy><i class="bi bi-clipboard"></i> ${v.type === 'table' || v.type === 'pivot' ? 'Copy table' : 'Copy figure'}</button>
        ${v.type === 'table' || v.type === 'pivot' ? '' : '<button class="btn sm" type="button" data-png><i class="bi bi-image"></i> PNG</button>'}</div>`}
      <div class="${marp ? 'rc-card' : 'paper'}" data-paper></div>`;
    const paper = host.querySelector('[data-paper]');
    host.querySelector('.rb-fold').addEventListener('toggle', (e) => { settingsOpen = e.currentTarget.open; });
    const draw = () => {
      if (marp) { paper.innerHTML = dashboard(out, v, paper.clientWidth); drawSeries(); return; }
      const s = sets[v.data] || sets[0];
      let html;
      try {
        html = v.type === 'table' ? drawTable(s, v) : v.type === 'pivot' ? drawPivot(s, v) : v.type === 'bubble' ? figBubbles(s, v)
          : v.type === 'interval' ? figInterval(s, v) : v.type === 'tree' ? figTree(out, v) : figBars(s, v);
      } catch (e) { html = `<p style="color:#a00;font-family:Arial">${esc(e.message)}</p>`; }
      paper.innerHTML = html || '<p style="font-family:Arial;color:#555">Pick what goes where above.</p>';
      // Cells can be corrected before copying; a figure is changed through its fields.
      const tbl = paper.querySelector('table'); if (tbl) tbl.setAttribute('contenteditable', 'true');
      drawSeries();
    };
    // Colours and names of what the figure shows, one row each.
    const drawSeries = () => {
      const box = host.querySelector('[data-series]'); if (!box) return;
      const s = sets[v.data] || sets[0]; const rows = pick(s, v);
      let names = [];
      if (v.type === 'interval') names = v.series ? levels(rows, v.series) : [''];
      else if (v.type === 'bubble') names = ['Bubbles'];
      else names = barSeries(s, v, rows).map((x) => x.name);
      if (v.x === '__cols') names = [...names, ...(v.values || []).filter((k) => colOf(s, k)).map((k) => ({ panel: labelOf(s, k), what: 'Category' }))];
      if (v.type === 'pivot') names = (v.values || [v.value]).filter((k) => colOf(s, k)).map((k) => ({ panel: labelOf(s, k), what: 'Heading' }));
      if (v.panels && v.type !== 'interval') names = [...names, ...levels(rows, v.panels).map((p) => ({ panel: p }))];
      box.innerHTML = names.map((n, i) => (typeof n === 'object'
        ? `<label class="rb-sw"><span class="muted small">${n.what || 'Panel'}</span><input class="inp" data-name="${esc(n.panel)}" value="${esc(nameOf(v, n.panel))}"></label>`
        : `<label class="rb-sw"><input type="color" data-colour="${esc(n)}" value="${n === '' ? (v.colours || {})[''] || '#000000' : colourOf(v, n, i)}"><input class="inp" data-name="${esc(n)}" value="${esc(nameOf(v, n) || 'Points')}" ${n === '' || n === 'Bubbles' ? 'disabled' : ''}></label>`)).join('');
      box.querySelectorAll('[data-colour]').forEach((el) => el.addEventListener('change', () => { v.colours = { ...(v.colours || {}), [el.dataset.colour]: el.value }; onChange(v); draw(); }));
      box.querySelectorAll('[data-name]').forEach((el) => el.addEventListener('change', () => { v.names = { ...(v.names || {}), [el.dataset.name]: el.value }; onChange(v); draw(); }));
    };
    draw();

    const again = () => { onChange(v); render(host, out, v, onChange, fileName, mode); };
    host.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => { v.type = b.dataset.type; again(); }));
    host.querySelectorAll('[data-k]').forEach((el) => el.addEventListener('change', () => {
      const k = el.dataset.k;
      v[k] = el.type === 'checkbox' ? el.checked : el.multiple ? [...el.selectedOptions].map((o) => o.value) : el.value;
      if (k === 'data') { v.data = Number(el.value); v.cols = []; }
      again();
    }));
    host.querySelectorAll('[data-c]').forEach((el) => el.addEventListener('change', () => {
      const c = v.cols[Number(el.closest('tr').dataset.i)];
      c[el.dataset.c] = el.type === 'checkbox' ? el.checked : el.value;
      onChange(v); draw(); host.querySelector('.rb-cols summary').textContent = `Columns: ${v.cols.filter((x) => x.show).length} of ${v.cols.length} shown`;
    }));
    host.querySelectorAll('[data-up]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.up); if (!i) return;
      [v.cols[i - 1], v.cols[i]] = [v.cols[i], v.cols[i - 1]];
      onChange(v); render(host, out, v, onChange, fileName, mode); host.querySelector('.rb-cols').open = true;
    }));
    if (marp) return;
    host.querySelector('[data-copy]').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const tbl = paper.querySelector('table');
      if (tbl) {
        const clone = tbl.cloneNode(true); clone.removeAttribute('contenteditable');
        const tsv = [...tbl.rows].map((r) => [...r.cells].map((c) => c.innerText.trim()).join('\t')).join('\n');
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([clone.outerHTML], { type: 'text/html' }), 'text/plain': new Blob([tsv], { type: 'text/plain' }) })]);
      } else {
        const svg = paper.querySelector('svg'); if (!svg) return;
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': svgToPng(svg) })]);
      }
      flash(btn, 'Copied');
    });
    const png = host.querySelector('[data-png]');
    if (png) png.addEventListener('click', async () => {
      const svg = paper.querySelector('svg'); if (!svg) return;
      const a = document.createElement('a'); a.href = URL.createObjectURL(await svgToPng(svg)); a.download = `${fileName || 'figure'}.png`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }

  /** A table or figure as it goes in a written report, with no controls: the report page's (#408). */
  function paper(out, view, report) {
    TH = PAPER;
    const sets = datasets(out);
    const v = prepare(out, view || defaultView(out, report), sets);
    const s = sets[v.data] || sets[0];
    return v.type === 'table' ? drawTable(s, v) : v.type === 'pivot' ? drawPivot(s, v) : v.type === 'bubble' ? figBubbles(s, v)
      : v.type === 'interval' ? figInterval(s, v) : v.type === 'tree' ? figTree(out, v) : figBars(s, v);
  }

  window.ReportBuilder = { render, defaultView, dashboard, paper };
}());
