/**
 * The annotation workstation, end to end in a real browser (#418): Start work, then the video,
 * the Dive map, the species picker and the data screen as four windows, as a biologist uses them.
 *
 * Run with `npm run test:browser:annotate`, which serves MARP on the testing database for it.
 *
 * What it seeds, on the testing database only, and removes afterwards:
 * - a sign-in holding exactly the Biologist permission preset, so the run proves the preset is
 *   enough for every call these screens make;
 * - a project, its dive 130, line 1300 and a track of ROV positions under it;
 * - the clock of a real recording on the video server, so Start work finds the line's video;
 * - somebody else's session on the same line, with one record, which these windows must not show
 *   and Start work must list.
 *
 * One test, in order, because each step is the state the next one starts from.
 */

import { test, expect } from '@playwright/test';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('dotenv').config();
const { Client } = require('pg');
const argon2 = require('argon2');
const { PRESETS } = require('../../frontend/apps/dashboard/permission-presets');

const DB_NAME = process.env.MARP_TESTING_DB_NAME;
const TAG = `annotate-browser-${Date.now()}`;
const OTHER = `${TAG}-other`;
const PASSWORD = `pw-${Math.random().toString(36).slice(2)}-${Date.now()}`;
/* A recording on the video server, named as observations name it, and when it started. */
const VIDEO = '20210624_231401_Fwd.mp4';
const START = Date.parse('2021-06-24T23:14:01Z');
const LINE_AT = 20;            // the line starts this many seconds into the recording
const PRESET = PRESETS.find((p) => p.name === 'Biologist');

const db = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: DB_NAME });
const q = async (sql, values = []) => (await db.query(sql, values)).rows;
const iso = (s) => new Date(START + s * 1000).toISOString();
const clock = (s) => iso(s).slice(11, 19);
const seeded = { connected: false, user: null, project: null, video: false };

test.beforeAll(async () => {
    if (!DB_NAME) throw new Error('MARP_TESTING_DB_NAME is not set: run `npm run test:browser:annotate`, which serves the testing database.');
    if (DB_NAME === process.env.DB_NAME) throw new Error('The testing database and the development database have the same name; refusing to write.');
    await db.connect();
    seeded.connected = true;

    // The sign-in: exactly the Biologist preset.
    const [u] = await q(`INSERT INTO users (name, username, status, "createdAt", "updatedAt") VALUES ($1, $1, 'active', NOW(), NOW()) RETURNING user_id`, [TAG]);
    seeded.user = u.user_id;
    await q(`INSERT INTO auth_identities (user_id, provider, password_hash, password_changed_at, "createdAt", "updatedAt") VALUES ($1, 'local', $2, NOW(), NOW(), NOW())`,
        [u.user_id, await argon2.hash(PASSWORD)]);
    await q(`INSERT INTO user_permissions (user_id, permission_id, "createdAt", "updatedAt")
             SELECT $1, permission_id, NOW(), NOW() FROM permissions WHERE key = ANY($2)`, [u.user_id, PRESET.keys]);

    // The project, its dive and line, and the ROV moving north a little each second.
    const [p] = await q(`INSERT INTO projects (name, "createdAt", "updatedAt") VALUES ($1, NOW(), NOW()) RETURNING project_id`, [TAG]);
    seeded.project = p.project_id;
    const [d] = await q(`INSERT INTO dives (project_id, dive_number, start_utc, end_utc) VALUES ($1, '130', $2, $3) RETURNING id`, [p.project_id, iso(0), iso(600)]);
    const [x] = await q(`INSERT INTO transects (dive_id, label, kind, start_utc, end_utc) VALUES ($1, '1300', 'survey', $2, $3) RETURNING id`, [d.id, iso(LINE_AT), iso(400)]);
    await q(`INSERT INTO position_samples (dive_id, recorded_at, latitude, longitude, depth_m)
             SELECT $1, $2::timestamptz + make_interval(secs => s), 34.0 + s * 0.00002, -120.0, 40
               FROM generate_series(0, 600) s`, [d.id, iso(0)]);

    // The recording's clock, unless the testing database already has one for it.
    const had = await q('SELECT recorded_start FROM videos WHERE video_source = $1', [VIDEO]);
    if (!had.length) {
        await q(`INSERT INTO videos (video_source, recorded_start, start_source) VALUES ($1, $2, 'file-name')`, [VIDEO, iso(0)]);
        seeded.video = true;
    } else if (Date.parse(had[0].recorded_start) !== START) {
        throw new Error(`The testing database's clock for ${VIDEO} is ${had[0].recorded_start}, not ${iso(0)}; this test is written against the file name's time.`);
    }

    // Somebody else's copy of the line, with one record five seconds in.
    const [o] = await q(`INSERT INTO users (name, username, status, "createdAt", "updatedAt") VALUES ($1, $1, 'active', NOW(), NOW()) RETURNING user_id`, [OTHER]);
    seeded.other = o.user_id;
    const [other] = await q(`INSERT INTO sessions (project_id, user_id, dive, line, "lineId", type, transect_id, "createdAt", "updatedAt")
                             VALUES ($1, $3, '130', '1300', '130_1300', 'Fish', $2, NOW(), NOW()) RETURNING session_id`, [p.project_id, x.id, o.user_id]);
    await q(`INSERT INTO observations (project_id, session_id, tc, comname, count, video_source, "obsID", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, 'Black Rockfish', 1, $4, 1, NOW(), NOW())`, [p.project_id, other.session_id, clock(LINE_AT + 5), VIDEO]);
});

test.afterAll(async () => {
    if (!seeded.connected) return;
    if (seeded.project) {
        await q('DELETE FROM observations WHERE session_id IN (SELECT session_id FROM sessions WHERE project_id = $1)', [seeded.project]);
        await q('DELETE FROM sessions WHERE project_id = $1', [seeded.project]);
        await q('DELETE FROM position_samples WHERE dive_id IN (SELECT id FROM dives WHERE project_id = $1)', [seeded.project]);
        await q('DELETE FROM projects WHERE project_id = $1', [seeded.project]);   // dives and transects cascade
    }
    if (seeded.video) await q('DELETE FROM videos WHERE video_source = $1', [VIDEO]);
    if (seeded.user) {
        for (const t of ['user_preferences', 'user_permissions', 'auth_sessions', 'auth_identities']) await q(`DELETE FROM ${t} WHERE user_id = $1`, [seeded.user]).catch(() => {});
        await q('DELETE FROM users WHERE user_id = $1', [seeded.user]);
    }
    if (seeded.other) await q('DELETE FROM users WHERE user_id = $1', [seeded.other]);
    await db.end();
});

/** Our sessions' records, from the database. */
const ours = (ids) => q('SELECT observation_id, comname, count, coarsesize, note FROM observations WHERE session_id = ANY($1) ORDER BY observation_id', [ids]);
/** How many records the Dive map says it shows. */
const onMap = (map) => map.evaluate(() => { const m = /([\d,]+) observations shown/.exec(document.getElementById('obsHint')?.textContent || ''); return m ? Number(m[1].replace(/,/g, '')) : 0; });
const videoState = (video) => video.evaluate(() => window.MARP_VIDEO && { t: window.MARP_VIDEO.time, paused: window.MARP_VIDEO.paused });

/**
 * Start work on the seeded line with these session types, catching the windows it opens.
 * Survey types are tiles; the rest are tick boxes under More types.
 */
async function startWork(context, types) {
    const start = await context.newPage();
    await start.goto('/apps/dashboard/session_viewer.html');
    await start.locator('#tabNew').click();
    await start.locator('#project').fill(TAG);
    await start.locator('#project').press('Tab');
    await start.locator('#diveSel').selectOption('130');
    await start.locator('#lineSel').selectOption('1300');
    await expect(start.locator('#revVideo')).toContainText('20210624_231401', { timeout: 30_000 });
    for (const tile of await start.locator('#survey .type-tile').all()) {
        const want = types.includes(await tile.getAttribute('data-type'));
        if ((await tile.getAttribute('aria-pressed') === 'true') !== want) await tile.click();
    }
    const more = types.filter((t) => !['Fish', 'Invert', 'Habitat'].includes(t));
    if (more.length) {
        await start.locator('#moreTypes summary').click();
        for (const t of more) await start.locator(`#moreGrid input[data-type="${t}"]`).check();
    }
    await start.evaluate(() => { window.__opened = {}; window.open = (url, name) => { window.__opened[name] = url; return null; }; });
    await start.locator('#start').click();
    await expect.poll(() => start.evaluate(() => Object.keys(window.__opened).length), { timeout: 20_000 }).toBe(4);
    const opened = await start.evaluate(() => window.__opened);
    const sessionIds = JSON.parse(decodeURIComponent(opened['marp-work-picker'].split('#')[1])).sessionIds;
    return { start, opened, sessionIds };
}

test('a line annotated from Start work through the four windows', async ({ context, baseURL }) => {
    const login = await context.request.post('/api/v2/auth/login', { data: { username: TAG, password: PASSWORD } });
    expect(login.ok(), 'the Biologist sign-in is accepted').toBe(true);
    const fail = [];
    context.on('page', (p) => p.on('response', (r) => { if (r.url().includes('/api/') && r.status() === 403) fail.push(`${r.status()} ${new URL(r.url()).pathname}`); }));

    // --- Start work: the project, dive and line typed in; MARP finds the line's video.
    const start = await context.newPage();
    start.on('response', (r) => { if (r.url().includes('/api/') && r.status() === 403) fail.push(`403 ${new URL(r.url()).pathname}`); });
    await start.goto('/apps/dashboard/session_viewer.html');
    await start.locator('#tabNew').click();
    await start.locator('#project').fill(TAG);
    await start.locator('#project').press('Tab');
    await start.locator('#diveSel').selectOption('130');
    await start.locator('#lineSel').selectOption('1300');
    await expect(start.locator('#revVideo')).toContainText('20210624_231401', { timeout: 30_000 });
    const fish = start.locator('#survey .type-tile', { hasText: 'Fish' }).first();
    if ((await fish.getAttribute('aria-pressed')) !== 'true') await fish.click();
    // Inverts as well: one session per type, as tabs on the one picker.
    const inverts = start.locator('#survey .type-tile', { hasText: 'Inverts' }).first();
    if ((await inverts.getAttribute('aria-pressed')) !== 'true') await inverts.click();
    await start.evaluate(() => { window.__opened = {}; window.open = (url, name) => { window.__opened[name] = url; return null; }; });
    await start.locator('#start').click();
    await expect.poll(() => start.evaluate(() => Object.keys(window.__opened).length), { timeout: 20_000 }).toBe(4);
    const opened = await start.evaluate(() => window.__opened);
    const sessionIds = JSON.parse(decodeURIComponent(opened['marp-work-picker'].split('#')[1])).sessionIds;
    expect(sessionIds.length).toBe(2);

    // The new sessions are the signed-in person's, on the line's transect: the map finds records through it.
    const made = await q(`SELECT s.user_id, s.type, s.dive, s.line, x.label FROM sessions s LEFT JOIN transects x ON x.id = s.transect_id
                           WHERE s.session_id = ANY($1) ORDER BY s.type`, [sessionIds]);
    expect(made).toEqual(['Fish', 'Invert'].map((type) => ({ user_id: seeded.user, type, dive: '130', line: '1300', label: '1300' })));

    // --- The four windows, each a page of its own as each is a window of its own.
    const open = async (name) => { const p = await context.newPage(); await p.goto(new URL(opened[name], baseURL).href); return p; };
    const video = await open('marp-dive-video');
    const map = await open('marp-work-map');
    const picker = await open('marp-work-picker');
    const data = await open('marp-work-data');
    // Opened at the start of the line, paused there.
    await expect.poll(async () => (await videoState(video))?.t ?? -1, { timeout: 60_000, message: 'the video opens at the line' }).toBeGreaterThan(LINE_AT - 2);
    expect((await videoState(video)).paused).toBe(true);

    // Only our own session is shown: the other copy of the line is unticked on the video, and off the map.
    const ticks = await video.evaluate(() => [...document.querySelectorAll('#sidePanel input[type=checkbox]')].map((b) => ({ label: b.closest('label, .form-check, li')?.textContent || '', on: b.checked })));
    expect(ticks.filter((t) => t.on).length).toBe(sessionIds.length);
    expect(ticks.length, 'the other copy of the line is listed, unticked').toBe(sessionIds.length + 1);
    await expect.poll(() => map.evaluate(() => document.getElementById('obsHint') !== null), { timeout: 20_000 }).toBe(true);
    await video.locator('#toMap').click();                              // centre the map close in
    await map.waitForTimeout(1500);
    expect(await onMap(map), 'the other session\'s record is not drawn').toBe(0);

    // --- P from the picker plays the video: the old keys work from any window.
    const sessionTab = (name) => picker.locator('#sessionTabs button', { hasText: name });
    await sessionTab('Fish').click();
    await picker.locator('#mainTabs button', { hasText: 'Rockfish' }).click();
    await picker.keyboard.press('p');
    await expect.poll(async () => (await videoState(video)).paused, { timeout: 10_000 }).toBe(false);

    // --- A tap records at the frame on screen; the row lands in the data screen and on the map.
    const tile = (name) => picker.locator(`#tiles .sp-tile:has(.sp-name:text-is("${name}"))`);
    await tile('Black RF').click();
    await expect(data.locator('.tabulator-row')).toHaveCount(1, { timeout: 15_000 });
    await expect(data.locator('.tabulator-row.picked')).toContainText('Black');
    await expect.poll(() => onMap(map), { timeout: 15_000, message: 'the record lands on the map' }).toBe(1);

    // Typing a size after the tap, then Enter, sets it.
    await picker.keyboard.type('24');
    await picker.keyboard.press('Enter');
    await expect(data.locator('.tabulator-row.picked [tabulator-field="coarsesize"]')).toHaveText('24', { timeout: 15_000 });
    await expect.poll(async () => (await ours(sessionIds))[0]?.coarsesize, { timeout: 10_000 }).toBe(24);

    // The record bar belongs to the session on show: Inverts has none yet, and Fish's comes back.
    await sessionTab('Invert').click();
    await expect(picker.locator('#record')).toBeHidden();
    await sessionTab('Fish').click();
    await picker.locator('#mainTabs button', { hasText: 'Rockfish' }).click();
    await expect(picker.locator('#recordBody')).toContainText('Black');

    // A second fish, a count typed with C, and no size: the checks warn and do not block.
    await tile('Blue/Deacon RF').click();
    await expect(data.locator('.tabulator-row')).toHaveCount(2, { timeout: 15_000 });
    await picker.keyboard.type('2');
    await picker.keyboard.press('c');
    await expect(data.locator('.tabulator-row.picked [tabulator-field="count"]')).toHaveText('2', { timeout: 15_000 });
    await expect(data.locator('#warnCount')).not.toHaveText('No warnings', { timeout: 10_000 });
    await expect.poll(() => onMap(map), { timeout: 15_000 }).toBe(2);
    await picker.keyboard.press('k');                                   // pause
    await expect.poll(async () => (await videoState(video)).paused, { timeout: 10_000 }).toBe(true);

    // --- An edit in the data screen is saved.
    const blue = data.locator('.tabulator-row', { hasText: 'Blue' });
    await blue.locator('[tabulator-field="note"]').click();
    await data.keyboard.type('Not Sizeable');
    await data.keyboard.press('Enter');
    await expect.poll(async () => (await ours(sessionIds)).find((r) => /Blue/.test(r.comname))?.note, { timeout: 10_000 }).toBe('Not Sizeable');

    // --- TC on the first row takes the video back to it.
    const before = (await videoState(video)).t;
    const first = (await ours(sessionIds))[0];
    await data.locator('.tabulator-row', { hasText: 'Black' }).locator('button[data-which="tc"]').click();
    await expect.poll(async () => (await videoState(video)).t, { timeout: 10_000 }).toBeLessThan(before - 0.3);

    // --- Delete asks twice; the record leaves the database and the map.
    const del = blue.locator('button.del');
    await del.click();
    await expect(del).toHaveText('Delete?');
    await del.click();
    await expect(data.locator('.tabulator-row')).toHaveCount(1, { timeout: 10_000 });
    await expect.poll(async () => (await ours(sessionIds)).map((r) => r.observation_id), { timeout: 10_000 }).toEqual([first.observation_id]);
    await expect.poll(() => onMap(map), { timeout: 15_000 }).toBe(1);

    // --- Start work's Sessions lists everybody's, by line, then each session of a line.
    await start.reload();
    await start.locator('#tabMine').click();
    await start.locator('#mineProject').selectOption({ label: TAG });
    const lineRow = start.locator('#mineRows tr', { hasText: '1300' });
    await expect(lineRow).toContainText(OTHER);
    await expect(lineRow).toContainText(TAG);
    await expect(start.locator('#mineDive option[value="130"]')).toHaveText('130 · 3 sessions');
    await start.locator('#mineDive').selectOption('130');
    await start.locator('#mineLine').selectOption('1300');
    const rows = start.locator('#mineRows tr[data-session]');
    await expect(rows).toHaveCount(3);
    // Ours are ticked to open, the other person's is listed and left unticked.
    const listed = await rows.evaluateAll((trs) => trs.map((tr) => ({ who: tr.children[2].textContent, on: tr.querySelector('input').checked })));
    expect(listed.filter((r) => r.on).map((r) => r.who).sort()).toEqual([`${TAG}You`, `${TAG}You`]);
    expect(listed.filter((r) => !r.on).map((r) => r.who)).toEqual([OTHER]);
    await expect(start.locator('#openTicked')).toHaveText(/Open 2 sessions/);
    // New session on that line shows what is already there.
    await start.locator('#lineBar button', { hasText: 'Add session types' }).click();
    await expect(start.locator('#lineSel')).toHaveValue('1300');
    await expect(start.locator('#lineSessions')).toContainText('Already on this line (3)');
    await expect(start.locator('#lineSessions')).toContainText(OTHER);

    expect(fail, 'no call was refused for want of a permission').toEqual([]);
});

test('the Hawaii, BVI and Rugosity types open their lists and record', async ({ context, baseURL }) => {
    const login = await context.request.post('/api/v2/auth/login', { data: { username: TAG, password: PASSWORD } });
    expect(login.ok()).toBe(true);
    const types = ['HAWAII_Fish', 'HAWAII_Inverts', 'HAWAII_Habitat', 'BVI_Inverts', 'BVI_Habitat', 'Rugosity'];
    const { opened, sessionIds } = await startWork(context, types);
    const made = await q('SELECT session_id, type, transect_id IS NOT NULL AS linked FROM sessions WHERE session_id = ANY($1)', [sessionIds]);
    expect(made.map((m) => m.type).sort()).toEqual([...types].sort());
    expect(made.every((m) => m.linked)).toBe(true);

    const open = async (name) => { const p = await context.newPage(); await p.goto(new URL(opened[name], baseURL).href); return p; };
    const video = await open('marp-dive-video');
    const said = []; video.on('console', (m) => said.push(`${m.type()}: ${m.text()}`)); video.on('pageerror', (e) => said.push(`error: ${e.message}`));
    video.on('response', (r) => { if (r.status() >= 400) said.push(`${r.status()} ${r.url().replace(/api_key=[^&]*/g, 'api_key=X').slice(0, 160)}`); });
    const picker = await open('marp-work-picker');
    const data = await open('marp-work-data');
    try {
        await expect.poll(async () => (await videoState(video))?.t ?? -1, { timeout: 60_000 }).toBeGreaterThan(LINE_AT - 2);
    } catch (error) {
        console.log('VIDEO PAGE SAID:\n' + said.slice(-40).join('\n') + '\nSTATUS: ' + await video.locator('#status, .status').first().textContent().catch(() => '?'));
        throw error;
    }

    // Each list has no layout of its own, so the picker lays every entry out in a plain grid; a tap records.
    for (const [i, m] of sessionIds.map((id) => made.find((x) => x.session_id === id)).entries()) {
        const list = await (await context.request.get(`/api/v2/species/list/${m.type === 'Rugosity' ? 'Rugosity' : m.type}`)).json();
        await picker.locator('#sessionTabs button', { hasText: String(m.session_id) }).click();
        await expect(picker.locator('#tiles .sp-tile'), `${m.type} shows every entry`).toHaveCount(list.filter((e) => e.is_active !== false).length);
        await picker.locator('#tiles .sp-tile').first().click();
        await expect(data.locator('.tabulator-row'), `a tap on ${m.type} records`).toHaveCount(i + 1, { timeout: 15_000 });
    }
    const rows = await q('SELECT s.type, o.comname FROM observations o JOIN sessions s ON s.session_id = o.session_id WHERE o.session_id = ANY($1)', [sessionIds]);
    expect(rows.map((r) => r.type).sort()).toEqual([...types].sort());

    // Rugosity alone in the data screen: a range, so its name column, the ETC, and no count or size.
    for (const m of made.filter((x) => x.type !== 'Rugosity')) await data.locator(`#kinds button[title="Session ${m.session_id}"]`).click();
    const titles = (await data.locator('.tabulator-col-title').allTextContents()).map((x) => x.trim().toLowerCase());
    expect(titles).toEqual(expect.arrayContaining(['rugosity', 'etc']));
    expect(titles).not.toContain('count');
    expect(titles).not.toContain('size');
    // And no stops-and-pulls import: that is for habitat sessions.
    await picker.locator('#sessionTabs button', { hasText: String(made.find((x) => x.type === 'Rugosity').session_id) }).click();
    await expect(picker.locator('#importSp')).toBeHidden();
});
