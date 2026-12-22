/**
 * The positional processing walkthrough (#405): one dive taken from raw files to a cleaned
 * track, with the cleaning map, the seconds table and the video side by side.
 *
 * It films a *copy*. The dive's tables and column mappings are read, when it runs, from a cruise
 * that has already been processed in this MARP, and the raw files from a folder on this machine,
 * so no survey data is written into this file. The copy is a new cruise; the teardown deletes it
 * and the files it stored, so the database is left as it was found.
 *
 *   MARP_BASE_URL            the MARP to film, e.g. http://localhost:3001
 *   MARP_DEMO_USERNAME/_PASSWORD   a MARP test account
 *   FILM_SOURCE_PROJECT      the processed cruise to copy the dive from (its name)
 *   FILM_DIVE                the dive number, e.g. 11
 *   FILM_DATA_DIR            the folder holding the cruise's SM/ and OSD/ files
 *   FILM_WIGGLE              the stretch to clean, two UTC times, e.g. 18:36:22-18:36:50
 *
 * The three windows a biologist would spread over two screens are shown as panels of one page,
 * because a recording sees one page. They are the real pages, in frames named the way the
 * buttons address them, so every button press in the film is the real one.
 */

import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';

const require = createRequire(import.meta.url);
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
require('dotenv').config({ path: join(REPO, '.env') });

const USERNAME = process.env.MARP_DEMO_USERNAME || '';
const PASSWORD = process.env.MARP_DEMO_PASSWORD || '';
const SOURCE = process.env.FILM_SOURCE_PROJECT || '';
const DIVE = process.env.FILM_DIVE || '';
const DATA = process.env.FILM_DATA_DIR || '';
const WIGGLE = (process.env.FILM_WIGGLE || '').split('-');
const FILM_NAME = `Walkthrough copy of dive ${DIVE}`;
const API = '/api/v2/positional';

/* ------------------------------------------------------------------ helpers */

const EPOCH_2000 = Date.UTC(2000, 0, 1);
const secondOf = (day, hms) => (Date.parse(`${day}T${hms}Z`) - EPOCH_2000) / 1000;
const clock = (s) => new Date(EPOCH_2000 + s * 1000).toISOString().slice(11, 19);
/* The tables' own format: M/D/YYYY and HH:MM:SS, in UTC. */
const mdy = (iso) => { const d = new Date(iso); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`; };
const hms = (iso) => new Date(iso).toISOString().slice(11, 19);

async function api(page, path, init) {
  const r = await page.request.fetch(`${API}/${path}`, init);
  if (!r.ok()) throw new Error(`${path}: ${r.status()} ${await r.text()}`);
  return r.json();
}

/** Delete the film's cruise: everything under it goes with it, then its stored files. */
async function deleteCopies() {
  const { Client } = require('pg');
  const db = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD });
  await db.connect();
  try {
    const { rows } = await db.query('SELECT project_id FROM projects WHERE name = $1', [FILM_NAME]);
    for (const { project_id: id } of rows) {
      const layouts = (await db.query('SELECT DISTINCT column_layout_id AS id FROM raw_files WHERE project_id = $1 AND column_layout_id IS NOT NULL', [id])).rows.map((r) => r.id);
      await db.query('DELETE FROM projects WHERE project_id = $1', [id]);
      // The mappings the film saved, unless something else now reads with them.
      for (const l of layouts) await db.query('DELETE FROM column_layouts WHERE id = $1 AND name LIKE $2 AND NOT EXISTS (SELECT 1 FROM raw_files WHERE column_layout_id = $1)', [l, `${FILM_NAME}%`]);
      const dir = process.env.POSITIONAL_STORAGE_DIR || 'storage/positional';
      rmSync(join(dir.match(/^([a-z]:|\/)/i) ? dir : join(REPO, dir), `project-${id}`), { recursive: true, force: true });
    }
    return rows.length;
  } finally { await db.end(); }
}

/** The stage: the dashboard, then the cleaning map, the video and the seconds table. */
const STAGE = `<!doctype html><html><head><meta charset="utf-8"><title>MARP positional processing</title>
<link rel="stylesheet" href="/assets/css/tokens.css">
<style>
  html, body { margin: 0; height: 100%; background: var(--navy-1000, #03101f); overflow: hidden; font-family: Inter, Segoe UI, sans-serif; }
  .panel { position: absolute; border: 0; display: none; background: var(--navy-1000, #03101f); }
  .panel iframe { width: 100%; height: 100%; border: 0; display: block; }
  .panel .tag { position: absolute; right: 8px; bottom: 8px; z-index: 2; font: 600 11px/1 Inter, sans-serif; letter-spacing: .06em; text-transform: uppercase;
    color: #cfe9ff; background: rgba(3,16,31,.85); border: 1px solid rgba(42,214,220,.35); border-radius: 4px; padding: 5px 7px; pointer-events: none; }
  body[data-mode="dash"] #p-dash { display: block; inset: 0; }
  body[data-mode="clean"] .panel:not(#p-dash) { display: block; }
  body[data-mode="clean"] #p-map { left: 0; top: 0; width: 58%; height: 100%; }
  body[data-mode="clean"] #p-video { left: calc(58% + 3px); top: 0; right: 0; height: 50%; }
  body[data-mode="clean"] #p-table { left: calc(58% + 3px); top: calc(50% + 3px); right: 0; bottom: 0; }
</style></head>
<body data-mode="dash">
  <div class="panel" id="p-dash"><iframe id="f-dash" name="marp-dashboard"></iframe></div>
  <div class="panel" id="p-map"><iframe id="f-map" name="marp-cleaning-map"></iframe><span class="tag">Window 1 · cleaning map</span></div>
  <div class="panel" id="p-video"><iframe id="f-video"></iframe><span class="tag">Window 2 · video</span></div>
  <div class="panel" id="p-table"><iframe id="f-table"></iframe><span class="tag">Window 3 · seconds table</span></div>
</body></html>`;

const dash = (page) => page.frameLocator('#f-dash');
const mapFrame = (page) => page.frame({ name: 'marp-cleaning-map' });
const frameOf = (page, id) => page.frames().find((f) => f.parentFrame() === page.mainFrame() && f.name() === id);

/** Click a step in the dashboard's rail and wait for its body to load. */
async function step(page, key) {
  await dash(page).locator(`[data-step="${key}"]`).click();
  await dash(page).locator('#stepBody').filter({ hasNotText: 'Loading…' }).waitFor();
}

/** Where a set of seconds sits on the page: the box round them on the map, in page pixels. */
async function boxOnPage(page, seconds) {
  const frame = mapFrame(page);
  const inMap = await frame.evaluate((ss) => {
    const pts = ss.map((s) => state.bySecond.get(s)).filter((r) => r && r.lat !== null).map((r) => map.latLngToContainerPoint([r.lat, r.lon]));
    const r = document.getElementById('map').getBoundingClientRect();
    return { x0: Math.min(...pts.map((p) => p.x)) + r.left, x1: Math.max(...pts.map((p) => p.x)) + r.left,
      y0: Math.min(...pts.map((p) => p.y)) + r.top, y1: Math.max(...pts.map((p) => p.y)) + r.top };
  }, seconds);
  const f = await page.locator('#f-map').boundingBox();
  return { x0: inMap.x0 + f.x, x1: inMap.x1 + f.x, y0: inMap.y0 + f.y, y1: inMap.y1 + f.y };
}

async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 24; i += 1) { await page.mouse.move(from.x + ((to.x - from.x) * i) / 24, from.y + ((to.y - from.y) * i) / 24); await page.waitForTimeout(25); }
  await page.mouse.up();
}

/* ------------------------------------------------------------------ the scenario */

export const positionalScenarios = {
  positional: {
    title: 'Positional processing in MARP — from raw files to a cleaned track',

    async setup({ page, expect, store }) {
      for (const [name, value] of Object.entries({ MARP_DEMO_USERNAME: USERNAME, MARP_DEMO_PASSWORD: PASSWORD, FILM_SOURCE_PROJECT: SOURCE, FILM_DIVE: DIVE, FILM_DATA_DIR: DATA, FILM_WIGGLE: WIGGLE[1] })) {
        if (!value) throw new Error(`${name} is not set; see the top of tests/walkthrough/positional-scenarios.mjs.`);
      }
      // Signing in is not filmed.
      await page.locator('[data-login-open]').first().click();
      await page.locator('[data-login-form] input[name="username"]').fill(USERNAME);
      await page.locator('[data-login-form] input[name="password"]').fill(PASSWORD);
      await page.locator('[data-login-form] button[type="submit"]').click();
      await page.waitForURL(/\/apps\/dashboard/);

      // A copy left by a film that did not finish goes first.
      await deleteCopies();

      // The dive, as the processed cruise has it: its tables, its files and the mappings they were read with.
      const source = (await api(page, 'projects')).find((p) => p.name === SOURCE);
      if (!source) throw new Error(`No cruise called "${SOURCE}".`);
      const o = await api(page, `projects/${source.id}`);
      const dive = o.dives.find((d) => String(d.dive) === DIVE);
      if (!dive) throw new Error(`"${SOURCE}" has no dive ${DIVE}.`);
      const day = new Date(dive.start).toISOString().slice(0, 10);
      const lines = o.lines.filter((l) => String(l.dive) === DIVE);
      const stops = o.stops.filter((s) => String(s.dive) === DIVE);
      const days = new Set([day, new Date(dive.end).toISOString().slice(0, 10)]);
      const osdName = (d) => { const [y, m, dd] = d.split('-').map(Number); return `${m}_${dd}_${y}.txt`; };
      const files = o.files.filter((f) => (f.kind === 'sm' && f.name.toLowerCase() === `dive${DIVE}.out`)
        || (f.kind === 'osd' && [...days].map(osdName).includes(f.name)));
      const layouts = await api(page, `vehicles/${o.setup.vehicleId}/layouts`);
      store.layout = Object.fromEntries(files.map((f) => [f.kind, layouts.find((l) => l.id === f.layoutId)?.fields]));
      if (!store.layout.sm || !store.layout.osd) throw new Error('The source dive\'s files were not read with a saved mapping.');
      store.vehicle = o.setup.vehicle;
      store.paths = files.map((f) => join(DATA, f.kind === 'sm' ? 'SM' : 'OSD', f.name));
      store.tables = {
        dives: `Dive,BDate,BTC,EDate,ETC\n${DIVE},${mdy(dive.start)},${hms(dive.start)},${mdy(dive.end)},${hms(dive.end)}`,
        lines: `Dive,Line,BDate,BTC,EDate,ETC\n${lines.map((l) => `${DIVE},${l.line},${mdy(l.start)},${hms(l.start)},${mdy(l.end)},${hms(l.end)}`).join('\n')}`,
        stops: stops.length ? `Dive,Line,Type,BDate,BTC,EDate,ETC\n${stops.map((s) => `${DIVE},${s.line},${s.type},${mdy(s.start)},${hms(s.start)},${mdy(s.end)},${hms(s.end)}`).join('\n')}` : '',
      };
      store.lineCount = lines.length; store.stopCount = stops.length;
      store.wiggle = { from: secondOf(day, WIGGLE[0]), to: secondOf(day, WIGGLE[1]) };

      // The stage, at MARP's own address so the session and the frames' messages work.
      await page.route('**/walkthrough-stage', (route) => route.fulfill({ contentType: 'text/html', body: STAGE }));
      await page.goto('/walkthrough-stage');
      await page.evaluate(() => { localStorage.setItem('positionalTutorial', 'on'); localStorage.removeItem('marp.cleaning.rawFixes'); });
      await page.locator('#f-dash').evaluate((f) => { f.src = '/apps/dashboard/positional.html'; });
      await dash(page).locator('#newName').waitFor();
      await page.waitForTimeout(800);
    },

    async teardown() {
      await deleteCopies();
    },

    scenes: [
      {
        caption: 'Positional processing, in Marp',
        say: "This is positional processing, inside Marp. A biologist takes the raw files the R O V recorded on a dive, "
           + "and turns them into one clean position for every second. No scripts and no Arc Map: it's all on this one page, step by step down the left.",
        async act({ page, expect }) {
          await expect(dash(page).locator('#steps [data-step]')).toHaveCount(8);
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: '1 · Start a cruise',
        say: "Each cruise is a project. We'll start a new one. This is a copy of dive eleven from the 2025 cruise, which this film deletes again when it's finished.",
        async act({ page, expect }) {
          await dash(page).locator('#newName').pressSequentially(FILM_NAME, { delay: 45 });
          await dash(page).locator('#newBtn').click();
          await expect(dash(page).locator('#vehiclePick')).toBeVisible();
        }
      },
      {
        caption: 'Which ROV, and which UTM zone',
        say: "Then we say which R O V recorded it, and which U T M zone its positions are in. "
           + "Marp knows the screen widths for each version of the R O V, and uses the right ones for the dive's date.",
        async act({ page, expect, store }) {
          await dash(page).locator('#vehiclePick').selectOption({ label: store.vehicle });
          await expect(dash(page).locator('#versions')).toContainText('Screen widths');
          await page.waitForTimeout(1800);
          await dash(page).locator('#saveSetup').click();
          await expect(dash(page).locator('[data-table="dives"]')).toBeVisible();
        }
      },
      {
        caption: '2 · The dive table',
        say: "Next, when the dive started and ended. These rows can be pasted straight from a spreadsheet, uploaded as a C S V, or typed in. All times are U T C.",
        async act({ page, expect, store }) {
          await dash(page).locator('#paste').fill(store.tables.dives);
          await page.waitForTimeout(1500);
          await dash(page).locator('#saveTable').click();
          await expect(dash(page).locator('[data-table="dives"] .tag')).toHaveText('1');
        }
      },
      {
        caption: 'The lines, and the pulls',
        say: "Then each transect line, with its start and end, and the stops and pulls from the cruise log. Once saved, any row can be fixed by clicking a cell.",
        async act({ page, expect, store }) {
          await dash(page).locator('[data-table="lines"]').click();
          await dash(page).locator('#paste').fill(store.tables.lines);
          await page.waitForTimeout(1200);
          await dash(page).locator('#saveTable').click();
          await expect(dash(page).locator('[data-table="lines"] .tag')).toHaveText(String(store.lineCount));
          if (store.tables.stops) {
            await dash(page).locator('[data-table="stops"]').click();
            await dash(page).locator('#paste').fill(store.tables.stops);
            await page.waitForTimeout(900);
            await dash(page).locator('#saveTable').click();
            await expect(dash(page).locator('[data-table="stops"] .tag')).toHaveText(String(store.stopCount));
          }
        }
      },
      {
        caption: '3 · Upload the raw files',
        say: "Now the raw files. The S M file has the tracking fixes for the dive, and the O S D file has the depth, heading and sensor readings for the day. "
           + "Marp keeps a copy of every file, so the dive can always be processed again from what was recorded.",
        async act({ page, expect, store }) {
          await step(page, 'files');
          await dash(page).locator('#pick').setInputFiles(store.paths);
          await expect(dash(page).locator('#filesGrid .tabulator-row')).toHaveCount(store.paths.length, { timeout: 60_000 });
          await page.waitForTimeout(1200);
        }
      },
      {
        caption: '4 · Which field is which',
        say: "Every file is just numbered fields, so we tell Marp which field is which. Here's a sample line from the S M file. "
           + "Marp starts from the processing scripts' own header file, and warns that this file's lines don't match it. This one has eighteen fields: "
           + "the date is field one, the dive two, the time three, and the easting and northing five and six.",
        async act({ page, expect, store }) {
          await step(page, 'mapping');
          const L = store.layout.sm;
          await dash(page).locator('#fieldCount').fill(String(L.fieldCount));
          for (const [reading, n] of Object.entries(L.fields)) {
            await dash(page).locator(`[data-reading="${reading}"]`).selectOption(String(n));
            await page.waitForTimeout(350);
          }
          for (const [reading, n] of Object.entries(L.fields)) await expect(dash(page).locator(`[data-reading="${reading}"]`)).toHaveValue(String(n));
        }
      },
      {
        caption: 'Read the SM file',
        say: "Then save the mapping and read the file. The mapping is kept with the R O V, and every reading remembers which file and which line it came from.",
        async act({ page, expect }) {
          await dash(page).locator('#layoutName').fill(`${FILM_NAME} SM`);
          await dash(page).locator('#readBtn').click();
          await expect(dash(page).locator('#readResult')).toContainText('readings stored', { timeout: 120_000 });
          await page.waitForTimeout(1000);
        }
      },
      {
        caption: 'The OSD file',
        say: "The same for the O S D file: depth, heading, pitch and roll, forward range, and the C T D readings, each matched to its field.",
        async act({ page, expect, store }) {
          await dash(page).locator('[data-kind="osd"]').click();
          await dash(page).locator('#fieldCount').waitFor();
          const L = store.layout.osd;
          await dash(page).locator('#fieldCount').fill(String(L.fieldCount));
          for (const reading of await dash(page).locator('[data-reading]').evaluateAll((els) => els.map((e) => e.dataset.reading))) {
            await dash(page).locator(`[data-reading="${reading}"]`).selectOption(L.fields[reading] ? String(L.fields[reading]) : '');
            await page.waitForTimeout(120);
          }
          await dash(page).locator('#layoutName').fill(`${FILM_NAME} OSD`);
          await dash(page).locator('#readBtn').click();
          await expect(dash(page).locator('#readResult')).toContainText('readings stored', { timeout: 180_000 });
        }
      },
      {
        caption: '5 · Corrections, if anything was recorded wrong',
        say: "If something was recorded wrong, like an S M clock an hour off from the O S D, it's corrected here. "
           + "A correction never changes the files. It's applied every time the dive is processed, with who made it and why. This dive doesn't need one.",
        async act({ page, expect }) {
          await step(page, 'corrections');
          await expect(dash(page).locator('#cAdd')).toBeVisible();
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: '6 · Process the dive',
        say: "Now process it. This is the positional processing the old scripts did: one position per second, gaps filled in, "
           + "jumps in the tracking thrown out, and the track smoothed. Every run is recorded.",
        async act({ page, expect }) {
          await step(page, 'process');
          await dash(page).locator('#all').click();
          await expect(dash(page).locator('#allStatus')).toHaveText('Finished.', { timeout: 300_000 });
          await expect(dash(page).locator('#processGrid')).toContainText('Done:');
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: '7 · The QA/QC checks',
        say: "The checks from the processing manual run on every dive at once. Anything that needs a look comes first, "
           + "then each line's length and forward range, for the biologist to judge.",
        async act({ page, expect }) {
          await step(page, 'qa');
          await expect(dash(page).locator('#qaLines .tabulator-row').first()).toBeVisible({ timeout: 60_000 });
          await page.waitForTimeout(1500);
          await dash(page).locator('#qaLines').scrollIntoViewIfNeeded();
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: '8 · Cleaning, on the map',
        say: "Then cleaning. Each dive opens on its own map. On two screens, the map, the video and the seconds table would be separate windows. "
           + "Here they're side by side.",
        async act({ page, expect, store }) {
          await step(page, 'cleaning');
          const o = await api(page, `projects/${(await api(page, 'projects')).find((p) => p.name === FILM_NAME).id}`);
          store.diveId = o.dives[0].id;
          // Named the way the map's buttons address them, so those buttons fill these panels.
          // A frame's name has to be there when it is made: Chrome does not honour one set later.
          await page.evaluate((id) => {
            for (const [frameId, name] of [['f-video', `marp-video-${id}`], ['f-table', `marp-seconds-${id}`]]) {
              const old = document.getElementById(frameId); const f = document.createElement('iframe');
              f.id = frameId; f.name = name; old.replaceWith(f);
              // Shown a little smaller, as a second screen would fit them: the pages lay out for a wider window.
              f.addEventListener('load', () => { try { f.contentDocument.documentElement.style.zoom = '0.78'; } catch (e) { /* not ours */ } });
            }
          }, store.diveId);
          await dash(page).locator('[data-open]').click();
          await page.evaluate(() => { document.body.dataset.mode = 'clean'; });
          const map = page.frameLocator('#f-map');
          await expect(map.locator('#pageTitle')).toHaveText(`Cleaning dive ${DIVE}`, { timeout: 60_000 });
          await expect.poll(() => mapFrame(page).evaluate(() => state.rawLoaded && state.markers.size > 0), { timeout: 60_000 }).toBe(true);
          await page.waitForTimeout(1200);
        }
      },
      {
        caption: 'The processed track, and the raw fixes',
        say: "Every arrow is one processed second, pointing the way the R O V was heading, coloured by line. "
           + "The faint grey dots underneath are the raw tracking fixes, exactly as recorded.",
        async act({ page }) {
          await page.waitForTimeout(2500);
        }
      },
      {
        caption: 'The seconds table',
        say: "This opens the seconds table: every second of the dive, with how it was made, how far it moved, its heading and its depth. "
           + "Selecting in the table selects on the map, and the other way round.",
        async act({ page, expect }) {
          await page.frameLocator('#f-map').locator('#openTable').click();
          const table = page.frameLocator('#f-table');
          await expect(table.locator('#pageTitle')).toHaveText(`Seconds of dive ${DIVE}`, { timeout: 60_000 });
          await expect(table.locator('.tabulator-row').first()).toBeVisible({ timeout: 60_000 });
          await page.waitForTimeout(1200);
        }
      },
      {
        caption: 'Something that looks wrong',
        say: "Let's look along line two twenty. Here, in the middle of the line, the track swings out sideways and back. Is that the R O V, or the tracking?",
        async act({ page, store }) {
          await mapFrame(page).evaluate(({ a, b }) => {
            const pts = state.view.track.filter((r) => r.second >= a && r.second <= b && r.lat !== null).map((r) => [r.lat, r.lon]);
            map.flyToBounds(L.latLngBounds(pts), { padding: [70, 70], maxZoom: 23, duration: 2.5 });
          }, { a: store.wiggle.from - 40, b: store.wiggle.to + 50 });
          await page.waitForTimeout(3500);
        }
      },
      {
        caption: 'Select it with a box',
        say: "To select it, switch to select with a box, and drag over the points.",
        async act({ page, expect, store }) {
          await page.frameLocator('#f-map').locator('#toolBox').click();
          store.target = await mapFrame(page).evaluate(({ a, b }) => state.view.track.filter((r) => r.second >= a && r.second <= b && r.lat !== null).map((r) => r.second), { a: store.wiggle.from, b: store.wiggle.to });
          const box = await boxOnPage(page, store.target);
          await drag(page, { x: box.x0 - 10, y: box.y0 - 10 }, { x: box.x1 + 10, y: box.y1 + 10 });
          const picked = await mapFrame(page).evaluate(() => [...state.selected]);
          const got = store.target.filter((s) => picked.includes(s)).length;
          expect(got, 'the box missed the stretch').toBeGreaterThan(store.target.length * 0.8);
          store.selected = picked;
          await expect(page.frameLocator('#f-map').locator('#confirm')).toBeVisible({ timeout: 20_000 });
        }
      },
      {
        caption: 'The straight line that would replace it',
        say: "The dashed line is what would replace them: a straight line between the good points either side. "
           + "Nothing has changed yet. And the same seconds are now selected in the table.",
        async act({ page, expect, store }) {
          await expect(page.frameLocator('#f-table').locator('#bar')).toContainText(`${store.selected.length} second`);
          await page.waitForTimeout(2500);
        }
      },
      {
        caption: 'Check the heading in the table',
        say: "Before removing anything, check it. In the table, the heading column shows which way the R O V was pointing through those seconds. "
           + "If it turned, the swing may be real.",
        async act({ page }) {
          await page.waitForTimeout(3000);
        }
      },
      {
        caption: 'Check it on the video',
        say: "And this opens the dive's video at the first selected second. Marp finds the video that was recording then, "
           + "and signs in to the video server for us. The camera's compass and the seabed going past show what the R O V really did.",
        async act({ page, expect, store }) {
          await page.frameLocator('#f-map').locator('#selVideo').click();
          const video = page.frameLocator('#f-video');
          const first = clock(Math.min(...store.selected));
          await expect(video.locator('#now')).toHaveText(`${first} UTC`, { timeout: 90_000 });
          await expect(video.locator('#status')).toHaveText('');
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: 'Watch the stretch',
        say: "Play through the stretch, and watch the time on screen. It's the same clock as the map and the table.",
        async act({ page, expect }) {
          const video = page.frameLocator('#f-video');
          const before = await video.locator('#now').textContent();
          await video.locator('.marp-play-pause').first().click();
          await page.waitForTimeout(9000);
          await video.locator('.marp-play-pause').first().click();
          // It played: the clock on screen moved on from where it opened.
          await expect(video.locator('#now')).not.toHaveText(before);
        }
      },
      {
        caption: 'Show this moment on the map',
        say: "If something on the video needs placing, show this moment on the map selects the second on screen, in the map and in the table.",
        async act({ page, expect }) {
          const video = page.frameLocator('#f-video');
          const now = (await video.locator('#now').textContent()).slice(0, 8);
          await video.locator('#toMap').click();
          await expect.poll(() => mapFrame(page).evaluate(() => [...state.selected].map((s) => new Date((s + 946684800) * 1000).toISOString().slice(11, 19)))).toEqual([now]);
          await page.waitForTimeout(2000);
        }
      },
      {
        caption: 'Remove it, and process again',
        say: "Say this one is a tracking error. Select it again, give a reason, and remove it. "
           + "Marp processes the dive again straight away, with a straight line in place of the stretch.",
        async act({ page, expect, store }) {
          const map = page.frameLocator('#f-map');
          const box = await boxOnPage(page, store.target);
          await drag(page, { x: box.x0 - 10, y: box.y0 - 10 }, { x: box.x1 + 10, y: box.y1 + 10 });
          await expect(map.locator('#confirm')).toBeVisible({ timeout: 20_000 });
          await map.locator('#reason').pressSequentially('Sideways swing mid-line (walkthrough)', { delay: 35 });
          await map.locator('#confirm').click();
          await expect(map.locator('#decisions .decision').first()).toBeVisible({ timeout: 120_000 });
          const cleaned = await mapFrame(page).evaluate(() => state.view.track.filter((r) => r.origin === 'cleaned').length);
          expect(cleaned, 'nothing on the track is cleaned').toBeGreaterThan(0);
          store.cleaned = cleaned;
        }
      },
      {
        caption: 'The cleaned stretch',
        say: "The cleaned seconds are drawn as outlines, along the straight line. The table has them as cleaned, "
           + "and the record keeps who removed them, when, and why.",
        async act({ page, expect, store }) {
          await expect.poll(() => frameOf(page, `marp-seconds-${store.diveId}`).evaluate(() => table.getData().filter((r) => r.origin === 'cleaned').length), { timeout: 30_000 }).toBe(store.cleaned);
          await page.waitForTimeout(2500);
        }
      },
      {
        caption: 'Check it on the video again',
        say: "Then check the fix on the video, the same way. Selecting the stretch again moves the video there. If the straight line isn't where the R O V went, it comes straight back out.",
        async act({ page, expect, store }) {
          const box = await boxOnPage(page, store.target);
          await drag(page, { x: box.x0 - 10, y: box.y0 - 10 }, { x: box.x1 + 10, y: box.y1 + 10 });
          const first = await mapFrame(page).evaluate(() => Math.min(...state.selected));
          await expect(page.frameLocator('#f-video').locator('#now')).toHaveText(`${clock(first)} UTC`, { timeout: 60_000 });
          await page.waitForTimeout(2500);
          await page.keyboard.press('Escape');
        }
      },
      {
        caption: 'Undo',
        say: "Undo withdraws the decision, with an optional reason, and processes the dive again. Nothing is ever lost: the undone decision stays on the record.",
        async act({ page, expect }) {
          const map = page.frameLocator('#f-map');
          await map.locator('[data-undo]').first().click();
          await map.locator('[data-why]').pressSequentially('The swing was real', { delay: 35 });
          await map.locator('[data-go]').click();
          await expect(map.locator('#decisions')).toContainText('Undone (1)', { timeout: 120_000 });
          const cleaned = await mapFrame(page).evaluate(() => state.view.track.filter((r) => r.origin === 'cleaned').length);
          expect(cleaned).toBe(0);
          await page.waitForTimeout(1500);
        }
      },
      {
        caption: 'Positional processing, in Marp',
        say: "That's the whole path: raw files in, a mapping for each kind of file, processing, the QA checks, and cleaning on the map, "
           + "checked against the table and the video. Every step is kept, so any number in the final positions can be traced back to the file it came from.",
        async act({ page }) {
          await page.waitForTimeout(2500);
        }
      },
    ]
  },
};
