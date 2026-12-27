/* #408: the two report drawings that are not tables or figures of the builder's kinds -- a line's
 * depth profile and the map -- shared by the test reports page and the pinned reports page.
 * Each draws into the element it is given and returns something with destroy()/remove().
 */
(function () {
  'use strict';
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tok = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const HAB = () => ({ 0: tok('--grey-400') || '#667', 1: tok('--cyan-400'), 2: tok('--violet-400'), 3: tok('--amber-300'), 4: tok('--red-400') });
  const ink = () => ({ text: tok('--muted') || '#9ab', grid: tok('--hairline-2') || 'rgba(255,255,255,.08)' });
  function deep(a, b) { const o = { ...a }; for (const [k, v] of Object.entries(b)) o[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] ? deep(a[k], v) : v; return o; }
  function add(host, cls, html = '') { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; host.appendChild(d); return d; }

  /** A line's depth along it with its records on it, and the habitat beneath as a strip. Returns the chart. */
  function profile(host, out, onOpen) {
    const secs = out.chart.secs; if (!secs.length) return null;
    const obs = out.rows.filter((r) => r.dist !== null && r.depth !== null);
    const fish = obs.filter((r) => r.type === 'Fish'); const inv = obs.filter((r) => r.type === 'Invert');
    const canvas = add(host, 'chartbox tall', '<canvas></canvas>').querySelector('canvas');
    const { text, grid } = ink();
    const base = { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: text } } },
      scales: { x: { ticks: { color: text }, grid: { color: grid } }, y: { ticks: { color: text }, grid: { color: grid } } } };
    const c = new Chart(canvas, { type: 'line', data: { datasets: [
      { label: 'Depth', data: secs.map((s) => ({ x: s.dist, y: s.depth })), borderColor: tok('--blue-400'), pointRadius: 0, borderWidth: 1.5, order: 3 },
      { type: 'scatter', label: 'Fish', data: fish.map((r) => ({ x: r.dist, y: r.depth, r })), backgroundColor: tok('--cyan-400'), pointRadius: 4, order: 1 },
      { type: 'scatter', label: 'Invertebrates', data: inv.map((r) => ({ x: r.dist, y: r.depth, r })), backgroundColor: tok('--violet-400'), pointRadius: 3, order: 2 },
    ] }, options: deep(base, { parsing: false, scales: { x: { type: 'linear', title: { display: true, text: 'Metres along the line', color: text } }, y: { reverse: true, title: { display: true, text: 'Depth (m)', color: text } } },
      plugins: { tooltip: { callbacks: { label: (ctx) => (ctx.raw.r ? `${ctx.raw.r.taxon} ×${ctx.raw.r.n}${ctx.raw.r.size ? `, ${ctx.raw.r.size} cm` : ''} · ${ctx.raw.r.habitat}` : `${ctx.raw.y} m`) } } },
      onClick: (e, els) => { const el = els.find((x) => x.datasetIndex > 0); if (el && onOpen) onOpen('video', c.data.datasets[el.datasetIndex].data[el.index].r.oid); } }) });
    // The habitat under the line, as a strip in the same metres.
    const total = secs[secs.length - 1].dist || 1; const H = HAB(); const stops = []; let prev = null;
    for (const s of secs) { const col = s.usable ? H[s.hab] : H[4]; if (col !== prev) { stops.push(`${prev || col} ${(100 * s.dist / total).toFixed(2)}%`, `${col} ${(100 * s.dist / total).toFixed(2)}%`); prev = col; } }
    stops.push(`${prev} 100%`);
    add(host, 'habband').style.background = `linear-gradient(to right, ${stops.join(', ')})`;
    add(host, 'legend', [['Hard', 1], ['Mixed', 2], ['Soft', 3], ['No habitat', 0], ['Off the line', 4]].map(([l, k]) => `<span style="--c:${H[k]}">${l}</span>`).join('') + '<span style="--c:transparent">Click a record for its video</span>');
    return c;
  }

  let boundaries = null;
  /** The lines coloured by habitat over MARP's base maps, a taxon's records on them, and the MPAs. Returns the map. */
  function map(host, out, onOpen) {
    const el = add(host, 'mapbox');
    const H = HAB();
    add(host, 'legend', [['Hard', 1], ['Mixed', 2], ['Soft', 3], ['No habitat', 0]].map(([l, k]) => `<span style="--c:${H[k]}">${l}</span>`).join('')
      + `<span style="--c:${tok('--green-400')}">MPA</span>${out.map.taxon ? `<span style="--c:${tok('--red-400')}">${esc(out.map.taxon)}</span>` : ''}`);
    const m = L.map(el, { preferCanvas: true, zoomSnap: 0.5 });
    // The Dive map's base maps, kept by MARP (/api/v2/position/tiles): Ocean, with NOAA's relief over it.
    L.tileLayer('/api/v2/position/tiles/ocean/{z}/{x}/{y}', { maxZoom: 20, maxNativeZoom: 13, attribution: 'Tiles &copy; Esri, GEBCO, NOAA' }).addTo(m);
    L.tileLayer('/api/v2/position/tiles/relief/{z}/{x}/{y}', { maxZoom: 20, maxNativeZoom: 18, opacity: 0.55, attribution: 'Relief &copy; NOAA NCEI' }).addTo(m);
    const all = [];
    for (const line of out.map.lines) {
      let run = []; let hab = null;
      const flush = () => { if (run.length > 1) L.polyline(run, { color: H[hab] || H[0], weight: 3, opacity: 0.95 }).bindTooltip(`${line.label}${line.site ? ` · ${line.site}` : ''}${line.mpa ? ` · ${line.mpa}` : ''}`).addTo(m); };
      for (const [la, lo, h] of line.pts) { all.push([la, lo]); if (h !== hab && run.length) { run.push([la, lo]); flush(); run = []; } hab = h; run.push([la, lo]); }
      flush();
    }
    for (const p of out.map.points) {
      L.circleMarker([p.lat, p.lon], { radius: 3 + Math.min(8, Math.sqrt(p.n)), color: tok('--red-400'), weight: 1, fillOpacity: 0.6 })
        .bindTooltip(`${out.map.taxon} ×${p.n}${p.size ? `, ${p.size} cm` : ''}`).on('click', () => onOpen && onOpen('video', p.oid)).addTo(m);
    }
    if (all.length) m.fitBounds(L.latLngBounds(all).pad(0.1)); else m.setView([36, -121], 6);
    (async () => {
      if (!boundaries) boundaries = await fetch('/shared/data/ca-mpa-boundaries.geojson').then((r) => r.json()).catch(() => null);
      if (boundaries && m._container && m._container.isConnected) L.geoJSON(boundaries, { style: { color: tok('--green-400'), weight: 1.2, fillOpacity: 0.06 }, interactive: false }).addTo(m);
    })();
    return m;
  }

  window.ReportVisuals = { profile, map };
}());
