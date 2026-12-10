/**
 * The Inference page's Projects filter is a dropdown with a search, not an open list.
 *
 * With eighteen projects the filter was every project as a checkbox, open by default
 * and laid out in place, and it broke the layout of the whole screen (#385). Wanted: a
 * dropdown that takes more than one project, searches them by name, and shows the
 * picked ones when closed without pushing the page around.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { APP, drawScreen } from './screen.mjs';

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

const LIBRARIES = ['CAMPA2019', 'CAMPA2024', 'GULF2023', 'SALT7']
  .map((name, index) => ({ id: `p${index}`, name, childCount: 3 }));

/** Draws the page against a four-project library, counting dive loads. */
async function page(t) {
  const loads = [];
  const screen = await drawScreen('inference.html', {
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
    listVideoLibraries: async () => LIBRARIES,
    listVideoChildren: async (id) => {
      loads.push(id);
      return id.startsWith('p') ? [{ id: `d-${id}`, name: `Dive of ${id}`, isFolder: true }] : [];
    },
  });
  t.after(screen.close);
  await settle();

  const { document } = screen;
  const pick = document.querySelector('[data-project-pick]');
  return {
    ...screen,
    loads,
    pick,
    label: pick.querySelector('[data-fills="jf-projects-label"]'),
    search: pick.querySelector('[data-project-search]'),
    rows: () => [...pick.querySelectorAll('[data-fills="jf-projects"] label')],
    box: (name) => pick.querySelector(`input[data-name="${name}"]`),
  };
}

test('it opens closed, and its list sits over the page rather than in it', async (t) => {
  const { pick } = await page(t);

  assert.equal(pick.open, false, 'closed when the page opens, so eighteen projects take no room');

  // Layout is not observable here; this pins the rule that takes the list out of the flow.
  const css = readFileSync(join(APP, 'screens.css'), 'utf8');
  const panel = css.match(/\.drop-pick > \.drop-panel \{([^}]*)\}/);
  assert.ok(panel, 'the open list has a rule of its own');
  assert.match(panel[1], /position: absolute/, 'and it is laid over the page');
  assert.match(css, /\.drop-pick \.drop-panel \.multi-menu \{[^}]*max-height[^}]*overflow-y: auto/,
    'with a list that scrolls inside a fixed height');
});

test('more than one project is picked, and the closed control names them', async (t) => {
  const { window, label, box } = await page(t);

  assert.equal(label.textContent, 'CAMPA2019', 'the first project, as before');

  box('SALT7').checked = true;
  box('SALT7').dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();

  assert.equal(label.textContent, 'CAMPA2019, SALT7', 'by name, not "2 selected"');
  assert.equal(label.title, 'CAMPA2019\nSALT7', 'the whole list in its tooltip');

  box('CAMPA2019').checked = false;
  box('SALT7').checked = false;
  box('SALT7').dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();

  assert.equal(label.textContent, 'None');
});

test('the search narrows the list by name and never changes what is ticked', async (t) => {
  const { window, search, rows, box, pick, loads } = await page(t);
  const before = loads.length;

  search.value = 'campa';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  // A search box also fires change when it loses focus; that must not reload anything.
  search.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();

  const shown = rows().filter((row) => !row.hidden).map((row) => row.textContent.replace(/\d+ dives/, '').trim());
  assert.deepEqual(shown, ['CAMPA2019', 'CAMPA2024'], 'case does not matter');
  assert.equal(box('CAMPA2019').checked, true, 'still ticked');
  assert.equal(loads.length, before, 'typing reloaded no dives');

  const none = pick.querySelector('[data-project-none]');
  assert.equal(none.hidden, true);

  search.value = 'zzz';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));

  assert.equal(rows().filter((row) => !row.hidden).length, 0);
  assert.equal(none.hidden, false, 'an empty search result says so');
  assert.match(none.textContent, /No project matches .zzz./);

  search.value = '';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(rows().filter((row) => !row.hidden).length, LIBRARIES.length, 'cleared, every project is back');
  assert.equal(none.hidden, true);
});

test('it closes on a click outside it and on Escape, and not on a tick inside it', async (t) => {
  const { document, window, pick, box } = await page(t);

  pick.open = true;
  box('GULF2023').click();
  assert.equal(pick.open, true, 'ticking a project keeps it open for the next one');

  document.querySelector('[data-video-query-panel], .video-query-panel .panel-hd').click();
  assert.equal(pick.open, false, 'a click elsewhere closes it');

  pick.open = true;
  pick.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(pick.open, false, 'and so does Escape');
});
