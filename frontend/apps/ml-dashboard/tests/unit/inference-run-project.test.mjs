/**
 * A run group's Project picker is a searchable dropdown of one, titled "Project" (#387).
 *
 * It was a plain list labelled "MARP project", with no way to search it, beside the
 * Projects and Dives filters that had just become searchable dropdowns (#385). Isaac:
 * searchable like the others, not multi-select, and titled "Project".
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

const PROJECTS = [
  { project_id: 44, name: 'CAMPA2019' },
  { project_id: 45, name: 'CAMPA2024' },
  { project_id: 46, name: 'SALT7' },
];

/** The page with three projects and one video, ready to submit but for its project. */
async function page(t) {
  const sent = [];
  const screen = await drawScreen('inference.html', {
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
    listProjects: async () => PROJECTS,
    listRunnableModels: async () => [{
      id: 91, name: 'CAMPA_GR1_TEST6-mixed', status: 'active', model_type: 'detection', artifact_sha256: 'a'.repeat(64),
    }],
    listModelSpecies: async () => [],
    listModelVersions: async () => [],
    listVideoLibraries: async () => [{ id: 'p1', name: 'CAMPA2019', childCount: 1 }],
    listVideoChildren: async (id) => (id === 'p1'
      ? [{ id: 'd1', name: 'Dive 1', isFolder: true, childCount: 1 }]
      : [{ id: 'v1', name: '20190712_204529_Fwd', isFolder: false, path: '/a.mp4' }]),
    submitJob: async (body) => { sent.push(body); return { jobs: [{ id: sent.length }] }; },
  });
  t.after(screen.close);
  await settle();

  const { document, window } = screen;
  document.querySelector('[data-add-targets]').click();
  const line = document.querySelector('[data-target] [data-target-line]');
  line.value = '780';
  line.dispatchEvent(new window.Event('input', { bubbles: true }));
  if (!document.querySelector('[data-model-config]')) {
    document.querySelector('[data-add-model]').click();
    await settle();
  }
  return { ...screen, sent };
}

/** The pieces of one run group's Project field. */
const field = (group) => ({
  pick: group.querySelector('[data-one-pick]'),
  label: group.querySelector('[data-one-label]'),
  search: group.querySelector('[data-one-search]'),
  select: group.querySelector('[data-marp-project]'),
  shown: () => [...group.querySelectorAll('[data-one-menu] .one-row')].filter((row) => !row.hidden).map((row) => row.textContent),
  row: (name) => group.querySelector(`[data-one-menu] .one-row[data-name="${name}"]`),
});

test('it is titled Project, starts closed and unchosen, and the plain list is gone', async (t) => {
  const { document } = await page(t);
  const one = field(document.querySelector('[data-run-group]'));

  assert.equal(one.pick.querySelector('summary span').textContent, 'Project', 'not "MARP project"');
  assert.ok(!document.querySelector('.run-plan-panel').textContent.includes('MARP project'), 'nowhere in the run plan');
  assert.equal(one.pick.open, false);
  assert.equal(one.label.textContent, 'Choose a project', 'nothing picked for anyone by default');
  assert.equal(one.select.hidden, true, 'the list box is not what is shown');
  assert.deepEqual(one.shown(), ['CAMPA2019', 'CAMPA2024', 'SALT7']);
});

test('the search narrows it, and choosing one sets the project the run is sent', async (t) => {
  const { document, window, sent } = await page(t);
  const one = field(document.querySelector('[data-run-group]'));

  one.pick.open = true;
  one.search.value = 'campa';
  one.search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.deepEqual(one.shown(), ['CAMPA2019', 'CAMPA2024'], 'case does not matter');

  one.search.value = 'zzz';
  one.search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.deepEqual(one.shown(), []);
  assert.match(one.pick.querySelector('[data-one-none]').textContent, /No project matches .zzz./);

  one.search.value = 'salt';
  one.search.dispatchEvent(new window.Event('input', { bubbles: true }));
  one.row('SALT7').click();

  assert.equal(one.pick.open, false, 'one choice, so choosing closes it');
  assert.equal(one.label.textContent, 'SALT7');
  assert.equal(one.select.value, '46');
  assert.equal(one.row('SALT7').getAttribute('aria-selected'), 'true');

  // Choosing another replaces it: one project only.
  one.pick.open = true;
  one.row('CAMPA2024').click();
  assert.equal(one.label.textContent, 'CAMPA2024');
  assert.equal(one.row('SALT7').getAttribute('aria-selected'), 'false');

  document.getElementById('runBtn').click();
  await settle();
  assert.equal(sent.length, 1, 'the run went');
  assert.equal(sent[0].spec.session.project_id, 45, 'filed under the project chosen in the dropdown');
});

test('a new run group gets its own working dropdown, unchosen', async (t) => {
  const { document, window } = await page(t);
  const first = field(document.querySelector('[data-run-group]'));
  first.pick.open = true;
  first.row('SALT7').click();

  document.querySelector('[data-new-group]').click();
  const second = field(document.querySelectorAll('[data-run-group]')[1]);

  assert.equal(second.label.textContent, 'Choose a project', 'a copy does not inherit the first group\'s project');
  assert.equal(second.select.value, '');

  second.pick.open = true;
  second.search.value = 'campa2019';
  second.search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.deepEqual(second.shown(), ['CAMPA2019'], 'its search works, though a copy carries no listeners of its own');
  second.row('CAMPA2019').click();

  assert.equal(second.label.textContent, 'CAMPA2019');
  assert.equal(first.label.textContent, 'SALT7', 'the first group is left alone');
  assert.deepEqual(first.shown(), ['CAMPA2019', 'CAMPA2024', 'SALT7']);
});

test('it closes on a click outside it and on Escape', async (t) => {
  const { document, window } = await page(t);
  const one = field(document.querySelector('[data-run-group]'));

  one.pick.open = true;
  document.querySelector('.run-plan-panel .panel-hd').click();
  assert.equal(one.pick.open, false);

  one.pick.open = true;
  one.search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(one.pick.open, false);
});
