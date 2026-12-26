/**
 * Every dashboard screen at an iPhone 13's viewport, against a real MARP, checked against
 * the list standard (DESIGN.md, *The list standard*; #268).
 *
 *   PHONE_CHECK_USER=... PHONE_CHECK_PASSWORD=... node tools/phone-check.mjs https://localhost:3077
 *
 * **A real server, signed in, on real data**, because every defect this exists for was a
 * product of real rows: names long enough to wrap a cell to one letter a line, a Training
 * table whose times landed on top of each other, Datasets labelling a date as *Classes*. A
 * static server with the fixture showed none of them. Use a test account; the check only
 * reads, and it opens rows and walks the Inference and Jobs drill-downs to look at them.
 *
 * It fails a screen, at each place it walks to, on:
 *
 * - the page scrolling sideways;
 * - a list row taller than 90 px -- a row is two lines;
 * - a cell narrower than three characters with three characters in it, or text clipped
 *   without an ellipsis;
 * - two cells of one row drawn on top of each other;
 * - a label beside a value naming a column other than its own.
 *
 * Exits non-zero on any failure, and prints every one.
 *
 * @fileoverview The browser-tier phone check for the list standard.
 * @module tools/phone-check
 */
import { chromium, devices } from '@playwright/test';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const APP = join(HERE, '..');
const BASE = (process.argv[2] || '').replace(/\/$/, '');
const USER = process.env.PHONE_CHECK_USER;
const PASSWORD = process.env.PHONE_CHECK_PASSWORD;

/** Taller than this is not a two-line row. */
const MAX_ROW_PX = 90;

/** Three characters of 12 px text, about. */
const MIN_CELL_PX = 24;

if (!BASE || !USER || !PASSWORD) {
  console.error('usage: PHONE_CHECK_USER=<test account> PHONE_CHECK_PASSWORD=<its password> node tools/phone-check.mjs <https://host:port>');
  process.exit(2);
}

const screens = (await readdir(APP))
  .filter((f) => f.endsWith('.html') && !f.startsWith('_') && f !== 'index.html')
  .map((f) => f.replace(/\.html$/, ''));

/**
 * Measure what is on the page now. Runs in the page.
 *
 * @returns {{problems: string[], rows: number}}
 */
function measure({ maxRow, minCell }) {
  const problems = [];
  const shown = (el) => el.offsetParent !== null && el.getBoundingClientRect().height > 0;
  const say = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48);
  /* What a reader can see: a state drawn as its dot alone keeps its word in the page, at
     no size, for whoever reads it aloud -- and is not three characters in a narrow cell. */
  const seen = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let out = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent && parent.getClientRects().length && parseFloat(getComputedStyle(parent).fontSize) > 0) out += node.textContent;
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const where = (el) => {
    const table = el.closest('table, .lrows, .tiles');
    return table ? (table.id ? `#${table.id}` : `.${[...table.classList].join('.')}`) : el.tagName.toLowerCase();
  };

  const page = document.documentElement;
  if (page.scrollWidth > innerWidth + 1) problems.push(`the page scrolls sideways: ${page.scrollWidth}px in ${innerWidth}px`);
  const content = document.querySelector('.content');
  if (content && content.scrollWidth > content.clientWidth + 1) {
    problems.push(`the content scrolls sideways: ${content.scrollWidth}px in ${content.clientWidth}px`);
  }

  const rows = [...document.querySelectorAll('table > tbody > tr, .lrow')]
    .filter((row) => shown(row) && !row.classList.contains('runrow-body') && !row.classList.contains('tblmsg'))
    /* A row inside an opened detail belongs to that detail -- an epoch table, a findings
       table -- and the detail is not a list row. The drill's piece table is a list. */
    .filter((row) => !row.parentElement.closest('tr.runrow-body') || row.closest('table.run-pieces'));

  for (const row of rows) {
    const height = Math.round(row.getBoundingClientRect().height);
    if (height > maxRow) problems.push(`${where(row)}: a row ${height}px tall -- "${say(row)}"`);

    const cells = row.matches('tr') ? [...row.children].filter(shown) : [];
    const heads = row.matches('tr') ? [...(row.closest('table').querySelectorAll(':scope > thead th'))] : [];

    for (const cell of cells) {
      const width = cell.getBoundingClientRect().width;
      const text = seen(cell);
      if (text.length >= 3 && width < minCell) problems.push(`${where(row)}: a cell ${Math.round(width)}px wide holding "${text}"`);

      /* A label on a cell -- the card layouts wrote them with ::before -- must name the
         cell's own column. Datasets put CLASSES over the date. */
      const head = heads[cell.cellIndex] ? heads[cell.cellIndex].textContent.replace(/\s+/g, ' ').trim().toLowerCase() : null;
      for (const pseudo of ['::before', '::after']) {
        const raw = getComputedStyle(cell, pseudo).content;
        if (!raw || raw === 'none' || raw === 'normal') continue;
        const label = raw.replace(/^["']|["']$/g, '').trim().toLowerCase();
        if (label && head !== null && !head.includes(label)) {
          problems.push(`${where(row)}: "${label}" beside a value in the "${head}" column`);
        }
      }

      for (const node of cell.querySelectorAll('*')) {
        const style = getComputedStyle(node);
        const own = [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim().length > 1);
        if (own && shown(node) && node.scrollWidth > node.clientWidth + 1
          && ['hidden', 'clip'].includes(style.overflowX) && style.textOverflow !== 'ellipsis') {
          problems.push(`${where(row)}: "${say(node)}" cut off without an ellipsis`);
        }
      }
    }

    // Two cells drawn over each other: overprinted times.
    for (let i = 0; i < cells.length; i += 1) {
      for (let j = i + 1; j < cells.length; j += 1) {
        const a = cells[i].getBoundingClientRect();
        const b = cells[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 2 && h > 2 && say(cells[i]) && say(cells[j])) {
          problems.push(`${where(row)}: "${say(cells[i])}" drawn over "${say(cells[j])}"`);
        }
      }
    }
  }

  return { problems, rows: rows.length };
}

const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['iPhone 13'], ignoreHTTPSErrors: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));

const login = await page.request.post(`${BASE}/api/v2/auth/login`, { data: { username: USER, password: PASSWORD } });
if (!login.ok()) {
  console.error(`could not sign in: ${login.status()}`);
  process.exit(2);
}

let failed = 0;

/** Measure, print, and count. */
async function check(name) {
  const { problems, rows } = await page.evaluate(measure, { maxRow: MAX_ROW_PX, minCell: MIN_CELL_PX });
  if (problems.length) {
    failed += problems.length;
    console.log(`FAIL ${name} (${rows} rows)`);
    for (const problem of [...new Set(problems)]) console.log(`     ${problem}`);
  } else {
    console.log(`ok   ${name} (${rows} rows)`);
  }
}

/** Click the first match, if there is one, and let what it opens draw. */
async function open(selector, wait = 2500) {
  const target = page.locator(selector).first();
  if (!(await target.count())) return false;
  await target.click();
  await page.waitForTimeout(wait);
  return true;
}

for (const screen of screens) {
  await page.goto(`${BASE}/apps/ml-dashboard/${screen}.html`);
  await page.waitForTimeout(6000);
  await check(screen);

  if (screen === 'inference') {
    if (await open('[data-runs-active] .lrow')) await check('inference: a run, its dives');
    if (await open('[data-run-tiles] .tile[data-state="running"], [data-run-tiles] .tile')) await check('inference: a dive, its lines');
    if (await open('[data-run-lines] .lrow')) await check('inference: a line, its pieces');
    if (await open('table.run-pieces tbody > tr.runrow-head .exbtn')) await check('inference: a piece, opened');
  } else if (screen === 'jobs') {
    if (await open('#jobs > tbody > tr[data-run-row] td.jname')) await check('jobs: a run, opened');
  } else if (await open('table > tbody > tr.runrow-head .exbtn')) {
    await check(`${screen}: a row, opened`);
  }
}

await browser.close();

if (errors.length) {
  failed += errors.length;
  console.log(`FAIL page errors:\n     ${errors.join('\n     ')}`);
}

console.log(failed ? `\n${failed} problem(s).` : '\nEvery screen keeps the list standard on a phone.');
process.exit(failed ? 1 : 0);
