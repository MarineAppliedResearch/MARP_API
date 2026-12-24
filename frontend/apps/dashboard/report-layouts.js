/**
 * Report layouts (#408): MARP's numbers drawn the way the published MPA reports drew them, so a
 * table pastes into Word looking like the report's and a figure copies as the report's picture.
 *
 * Every style is inline: Word keeps inline styles on paste and drops a stylesheet's.
 * Each layout takes the report's answer and a helper that can run a second report.
 */
(function () {
  'use strict';
  const FONT = 'Arial, Helvetica, sans-serif';
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = (v, dp = 0) => (v === null || v === undefined || Number.isNaN(v) ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }));
  // "A, B and C", as the captions list places.
  const andList = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
  const fill = (text, vals) => text.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? vals[k] : m));

  // ================================================================ copying out
  async function copyHtml(html, text) {
    const item = new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) });
    await navigator.clipboard.write([item]);
  }
  /** An SVG as a PNG at three times its size, sharp enough to print. */
  function svgToPng(svg, scale = 3) {
    const w = Number(svg.getAttribute('width')); const h = Number(svg.getAttribute('height'));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas'); c.width = w * scale; c.height = h * scale;
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url); c.toBlob(resolve, 'image/png');
      };
      img.onerror = reject; img.src = url;
    });
  }
  function flash(btn, label) { const was = btn.innerHTML; btn.innerHTML = `<i class="bi bi-check2"></i> ${label}`; setTimeout(() => { btn.innerHTML = was; }, 1500); }

  /** The white page, its buttons, and the editable caption. */
  function paper(tools) {
    const wrap = document.createElement('div');
    wrap.className = 'paper-wrap';
    wrap.innerHTML = `<div class="paper-tools">${tools.map(([id, icon, label, tip]) => `<button class="btn sm" type="button" data-t="${id}" title="${esc(tip)}"><i class="bi ${icon}"></i> ${label}</button>`).join('')}
      <span class="muted small" title="Names, caption and numbers can be changed before copying; a rerun puts them back."><i class="bi bi-pencil"></i> Click any text to change it</span></div><div class="paper"></div>`;
    return { wrap, page: wrap.querySelector('.paper'), btn: (id) => wrap.querySelector(`[data-t="${id}"]`) };
  }

  // ================================================================ Table 1: study areas
  /**
   * North Coast 2017 Table 1: each study area with its MPA and reference rows, a shaded total,
   * and grand totals. Needs the effort report grouped by site pair, side and MPA.
   */
  async function studyAreas(out, ctx, L) {
    const [pair, side, mpa] = ['g0', 'g1', 'g2'];
    if (!out.columns.some((c) => c.key === 'g2')) return null;
    // The fish and invertebrates people counted, from the counts report on the same groups.
    const counts = await ctx.run('counts', { source: 'people' });
    const key = (r) => [r[pair], r[side], r[mpa]].join('\u0001');
    const cnt = new Map(counts.rows.map((r) => [key(r), r]));
    const areas = new Map();
    for (const r of out.rows) {
      const c = cnt.get(key(r)) || {};
      const isMpa = r[side] === 'MPA';
      // "Point St. George Reef Offshore SMCA" -> name and type.
      const m = isMpa ? /^(.*?)\s+(SMR|SMCA|SMP|SMRMA|SMCA \(No-Take\)|FMR|FMCA)$/.exec(r[mpa]) : null;
      const a = areas.get(r[pair]) || { code: r[pair], names: [], rows: [], lat: [] };
      if (m && !a.names.includes(m[1])) a.names.push(m[1]);
      a.rows.push({ label: isMpa ? (m ? m[2] : 'MPA') : 'Reference', mpa: isMpa, dives: r.dives, lines: r.lines, km: r.km, ha: r.ha,
        fish: c.fish || 0, inverts: c.inverts || 0, max: r.depth_max, min: r.depth_min, avg: r.depth_mean });
      if (r.lat != null) a.lat.push(r.lat);
      areas.set(r[pair], a);
    }
    const list = [...areas.values()].map((a) => ({ ...a, name: a.names[0] || a.code, lat: a.lat.length ? a.lat.reduce((x, y) => x + y) / a.lat.length : -999 }))
      .sort((x, y) => y.lat - x.lat);
    for (const a of list) a.rows.sort((x, y) => Number(y.mpa) - Number(x.mpa));
    const sum = (rows, k) => rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    const years = [...new Set(out.rows.flatMap((r) => [r.first, r.last]).filter(Boolean).map((d) => d.slice(0, 4)))].sort();

    // Lines and shading as the report has them: a rule under each area, grey totals.
    const B = '1px solid #000'; const B2 = '2px solid #000'; const GREY = '#d9d9d9';
    const td = (v, s = '') => `<td style="padding:1px 6px;text-align:center;font-family:${FONT};font-size:10.5pt;${s}">${v}</td>`;
    const th = (v, s = '') => `<th style="padding:2px 6px;font-weight:bold;text-align:center;font-family:${FONT};font-size:10.5pt;vertical-align:bottom;${s}">${v}</th>`;
    const cells = (r, s) => [num(r.dives), num(r.lines), num(r.km, 1), num(r.ha, 1), num(r.fish), num(r.inverts)].map((v) => td(v, s)).join('');
    let body = '';
    for (const a of list) {
      const n = a.rows.length;
      a.rows.forEach((r, i) => {
        body += `<tr>${i === 0 ? `<td rowspan="${n + 1}" style="padding:1px 6px;font-family:${FONT};font-size:10.5pt;vertical-align:middle;border-bottom:${B};text-align:left">${esc(a.name)}</td>` : ''}`
          + `${td(esc(r.label), 'text-align:left')}${cells(r, '')}${td(num(r.max))}${td(num(r.min))}${td(num(r.avg))}</tr>`;
      });
      const t = { dives: sum(a.rows, 'dives'), lines: sum(a.rows, 'lines'), km: sum(a.rows, 'km'), ha: sum(a.rows, 'ha'), fish: sum(a.rows, 'fish'), inverts: sum(a.rows, 'inverts') };
      const s = `font-style:italic;background:${GREY};border-top:${B};border-bottom:${B}`;
      body += `<tr>${td('Total:', `${s};text-align:right`)}${cells(t, s)}${td('', s)}${td('', s)}${td('', s)}</tr>`;
    }
    const all = list.flatMap((a) => a.rows);
    const g = { dives: sum(all, 'dives'), lines: sum(all, 'lines'), km: sum(all, 'km'), ha: sum(all, 'ha'), fish: sum(all, 'fish'), inverts: sum(all, 'inverts') };
    const gs = `font-weight:bold;font-style:italic;border-top:${B2};border-bottom:${B2}`;
    body += `<tr>${td('Grand Totals:', `${gs};text-align:right`)}${td('', gs)}${cells(g, gs)}${td('', gs)}${td('', gs)}${td('', gs)}</tr>`;

    const head = `<tr>${th('Study Area', `text-align:left;vertical-align:middle;border-top:${B2};border-bottom:${B}`).replace('<th', '<th colspan="2" rowspan="2"')}
      ${['No. of<br>Dives', 'No. of<br>Transects', 'Total<br>km', 'Total<br>Area (ha)', 'Count of<br>Fish', 'Count of<br>Inverts'].map((h) => th(h, `border-top:${B2};border-bottom:${B}`).replace('<th', '<th rowspan="2"')).join('')}
      ${th('Depth (m)', `border-top:${B2};border-bottom:${B}`).replace('<th', '<th colspan="3"')}</tr>
      <tr>${['Max', 'Min', 'Avg'].map((h) => th(h, `border-bottom:${B}`)).join('')}</tr>`;
    const caption = fill(L.caption, { areas: andList(list.map((a) => a.name)), years: andList(years), yearsWord: years.length > 1 ? 'years combined' : 'year' });

    const p = paper([['copy', 'bi-clipboard', 'Copy table', 'Copies the caption and table; paste into Word or Excel']]);
    p.page.innerHTML = `<p style="font-family:${FONT};font-size:10.5pt;margin:0 0 10px"><b>${esc(L.label)}</b>.&nbsp; <span contenteditable="true" data-cap>${esc(caption)}</span></p>
      <table contenteditable="true" data-tbl style="border-collapse:collapse;width:100%;font-family:${FONT};font-size:10.5pt;color:#000">${head}${body}</table>`;
    p.btn('copy').addEventListener('click', async () => {
      const cap = p.page.querySelector('[data-cap]').textContent;
      const html = p.page.innerHTML.replace(/<span contenteditable="true" data-cap="">[\s\S]*?<\/span>/, esc(cap)).replace(/ contenteditable="true" data-tbl=""/, '');
      // Plain text for Excel and email: tab-separated, the totals included.
      const rows = [...p.page.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.innerText.replace(/\s+/g, ' ').trim()).join('\t'));
      await copyHtml(`<meta charset="utf-8">${html}`, [`${L.label}. ${cap}`, ...rows].join('\n'));
      flash(p.btn('copy'), 'Copied');
    });
    return p.wrap;
  }

  // ================================================================ Figure 25: year panels
  /** A round axis top: 3, 0.2, 1.5, 0.02, 0.5, as the report's panels have them. */
  function niceTop(v) {
    if (!(v > 0)) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return Number((m * p).toPrecision(6));
    return 10 * p;
  }
  const dpOf = (top) => (top >= 3 && Number.isInteger(top) ? 0 : Math.max(1, (String(top).split('.')[1] || '').length));

  /**
   * Channel Islands 2008 Figure 25: one panel per fish, red reserve and blue fished bars by
   * year, then the years combined past a vertical rule. Needs the trend report.
   */
  async function yearPanels(out, ctx, L) {
    const rows = out.rows.filter((r) => r.side === 'MPA' || r.side === 'Reference');
    if (!rows.length || !rows[0].year) return null;
    const taxa = [...new Set(rows.map((r) => r.taxon))];
    const years = [...new Set(rows.map((r) => r.year))].sort();
    const first = years[0]; const last = years[years.length - 1];
    const RED = '#ff0000'; const BLUE = '#0000ff';
    // Every year together: the mean over all transects, as the report's last column.
    const pooled = (taxon, side) => {
      const xs = rows.filter((r) => r.taxon === taxon && r.side === side);
      const u = xs.reduce((t, r) => t + r.units, 0);
      return u ? xs.reduce((t, r) => t + r.s1, 0) / u : 0;
    };
    const value = (taxon, year, side) => rows.find((r) => r.taxon === taxon && r.year === year && r.side === side)?.mean || 0;

    const left = 70; const panelH = 170; const head = 46; const top = 70;
    // Four years fill the width as the report's do; more years narrow each slot, not the page.
    const slotW = years.length <= 4 ? 122 : Math.max(70, 490 / years.length);
    const bar = Math.min(36, slotW * 0.3);
    const ruleX = left + slotW * years.length + 10;
    const combX = ruleX + 90; // the years together, wide enough for "2005 - 2015"
    const W = ruleX + 190;
    const H = top + panelH * taxa.length + 60;
    let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`;
    s += `<rect width="${W}" height="${H}" fill="#fff"/>`;
    // The key, each name in its own colour.
    s += `<rect x="${left - 10}" y="10" width="20" height="16" fill="${RED}"/><text x="${left + 18}" y="23" font-size="15" fill="${RED}">${esc(L.mpa)}</text>`;
    s += `<rect x="${left - 10}" y="36" width="20" height="16" fill="${BLUE}"/><text x="${left + 18}" y="49" font-size="15" fill="${BLUE}">${esc(L.ref)}</text>`;
    taxa.forEach((taxon, i) => {
      const y0 = top + panelH * (i + 1) - 18; const yTop = top + panelH * i + head;
      const vals = years.flatMap((y) => [value(taxon, y, 'MPA'), value(taxon, y, 'Reference')]).concat([pooled(taxon, 'MPA'), pooled(taxon, 'Reference')]);
      const tmax = niceTop(Math.max(...vals)); const dp = dpOf(tmax);
      const yy = (v) => y0 - (v / tmax) * (y0 - yTop);
      s += `<line x1="${left}" y1="${yTop}" x2="${left}" y2="${y0}" stroke="#000"/><line x1="${left}" y1="${y0}" x2="${W - 20}" y2="${y0}" stroke="#000"/>`;
      s += `<line x1="${left - 5}" y1="${yTop}" x2="${left}" y2="${yTop}" stroke="#000"/><line x1="${left - 5}" y1="${y0}" x2="${left}" y2="${y0}" stroke="#000"/>`;
      s += `<text x="${left - 9}" y="${yTop + 6}" font-size="16" text-anchor="end">${tmax.toFixed(dp)}</text><text x="${left - 9}" y="${y0 + 6}" font-size="16" text-anchor="end">${(0).toFixed(dp)}</text>`;
      for (let k = 1; k <= years.length; k += 1) { const x = left + slotW * k; s += `<line x1="${x}" y1="${y0}" x2="${x}" y2="${y0 + 5}" stroke="#000"/>`; }
      const bars = (cx, m, r) => `<rect x="${cx - bar}" y="${yy(m)}" width="${bar}" height="${y0 - yy(m)}" fill="${RED}"/><rect x="${cx}" y="${yy(r)}" width="${bar}" height="${y0 - yy(r)}" fill="${BLUE}"/>`;
      years.forEach((y, k) => { s += bars(left + slotW * (k + 0.5), value(taxon, y, 'MPA'), value(taxon, y, 'Reference')); });
      s += bars(combX, pooled(taxon, 'MPA'), pooled(taxon, 'Reference'));
      // The fish's name, top right of its panel.
      const words = String(taxon).split(' ');
      const lines = words.length > 1 && taxon.length > 12 ? [words.slice(0, -1).join(' '), words[words.length - 1]] : [taxon];
      lines.forEach((t, j) => { s += `<text x="${ruleX + 14}" y="${yTop - (lines.length - 1 - j) * 20 - 8}" font-size="16" font-weight="bold">${esc(t)}</text>`; });
    });
    const bottom = top + panelH * taxa.length - 18;
    s += `<line x1="${ruleX}" y1="${top - 6}" x2="${ruleX}" y2="${bottom + 50}" stroke="#000" stroke-width="2"/>`;
    years.forEach((y, k) => { s += `<text x="${left + slotW * (k + 0.5)}" y="${bottom + 26}" font-size="16" font-weight="bold" text-anchor="middle">${y}</text>`; });
    s += `<text x="${combX}" y="${bottom + 26}" font-size="16" font-weight="bold" text-anchor="middle">${first} - ${last}</text>`;
    s += `<text x="${left + (ruleX - left) / 2}" y="${bottom + 52}" font-size="16" font-weight="bold" text-anchor="middle">Year</text></svg>`;

    const red = `<b style="color:${RED}">red</b>`; const blue = `<b style="color:${BLUE}">blue</b>`;
    const caption = fill(L.caption, { first, last, count: taxa.length, red: '\u0001', blue: '\u0002' });
    const p = paper([['copy', 'bi-clipboard', 'Copy figure', 'Copies the figure with its caption as one picture'],
      ['png', 'bi-download', 'PNG', 'Saves the figure with its caption']]);
    p.page.innerHTML = `${s}<p style="font-family:${FONT};font-size:13pt;margin:10px 0 0 ${left - 10}px;max-width:${W - left}px">${esc(L.label)}.&nbsp; <span contenteditable="true" data-cap>${esc(caption).replace('\u0001', red).replace('\u0002', blue)}</span></p>`;
    const picture = async () => {
      // The caption goes into the picture, wrapped to the figure's width, its colours kept.
      const svg = p.page.querySelector('svg').cloneNode(true);
      const capEl = p.page.querySelector('[data-cap]');
      const runs = []; capEl.childNodes.forEach((n) => runs.push({ text: n.textContent, colour: n.nodeType === 1 ? n.style.color : '#000', bold: n.nodeType === 1 }));
      runs.unshift({ text: `${L.label}.  `, colour: '#000' });
      const g = document.createElement('canvas').getContext('2d');
      const maxW = W - left - 20; const lines = [[]]; let x = 0;
      for (const r of runs) {
        for (const word of r.text.split(/(\s+)/).filter(Boolean)) {
          g.font = `${r.bold ? 'bold ' : ''}17px ${FONT}`; const w = g.measureText(word).width;
          if (x + w > maxW && !/^\s+$/.test(word)) { lines.push([]); x = 0; }
          if (!(x === 0 && /^\s+$/.test(word))) { lines[lines.length - 1].push({ ...r, text: word }); x += w; }
        }
      }
      const h0 = Number(svg.getAttribute('height')); const H2 = h0 + 20 + lines.length * 22;
      svg.setAttribute('height', H2); svg.setAttribute('viewBox', `0 0 ${W} ${H2}`); svg.querySelector('rect').setAttribute('height', H2);
      lines.forEach((ln, i) => {
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t.setAttribute('x', left - 10); t.setAttribute('y', h0 + 26 + i * 22); t.setAttribute('font-size', '17'); t.setAttribute('xml:space', 'preserve');
        for (const r of ln) { const ts = document.createElementNS('http://www.w3.org/2000/svg', 'tspan'); ts.textContent = r.text; ts.setAttribute('fill', r.colour || '#000'); if (r.bold) ts.setAttribute('font-weight', 'bold'); t.appendChild(ts); }
        svg.appendChild(t);
      });
      return svgToPng(svg);
    };
    p.btn('copy').addEventListener('click', async () => { await navigator.clipboard.write([new ClipboardItem({ 'image/png': picture() })]); flash(p.btn('copy'), 'Copied'); });
    p.btn('png').addEventListener('click', async () => {
      const a = document.createElement('a'); a.href = URL.createObjectURL(await picture());
      a.download = `${L.label.replace(/\W+/g, '-').toLowerCase()}.png`; a.click(); URL.revokeObjectURL(a.href);
    });
    return p.wrap;
  }

  window.REPORT_LAYOUTS = { studyAreas, yearPanels };
}());
