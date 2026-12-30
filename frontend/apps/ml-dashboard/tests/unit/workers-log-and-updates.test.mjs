/**
 * A worker's own log on the Workers tab, and offering workers a new version.
 *
 * #424. A worker sends MARP its log, and the Workers tab shows it when a worker is opened,
 * newest first, with a way to see only problems. A version MARP hosts is offered to every worker
 * from the same tab, by somebody who may, and its installer is there to download.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const worker = (id, extra = {}) => ({
  worker_id: id, name: `jest-${id}`, activity: 'idle', state: 'online', slot_count: 1,
  capabilities: { resources: {} }, worker_version: '0.1.39', attempts: [],
  last_seen_at: new Date().toISOString(), enrolled_at: '2026-10-01T10:00:00.000Z',
  dataset_keep_free_bytes: 50e9, dataset_keep_free_is_default: true,
  clear_dataset_cache_requested_at: null, dataset_cache: null, ...extra,
});
const line = (id, level, message) => ({ id, worker_id: 1, worker_name: 'jest-1', at: new Date().toISOString(), level, message });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const jobs = async () => ({ jobs: [], total: 0, limit: 500, offset: 0 });

test('opening a worker shows its log, newest first, as text', async (t) => {
  const asked = [];
  const pages = { all: { lines: [line(9, 'error', 'could not join <b>MARP</b>'), line(8, 'info', 'starting')], next_before: 8 },
    earlier: { lines: [line(3, 'info', 'an earlier line')], next_before: null },
    problems: { lines: [line(9, 'error', 'could not join <b>MARP</b>')], next_before: null } };
  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(1)], listJobs: jobs, workerSeries: async () => ({ at: [] }),
    listWorkerLogs: async (query) => { asked.push(query); return query.problems ? pages.problems : query.before ? pages.earlier : pages.all; },
  });
  t.after(screen.close);
  assert.deepEqual(asked, [], 'nothing is read until a worker is opened');

  screen.document.querySelector('tr[data-worker="1"]').setAttribute('aria-expanded', 'true');
  await settle();
  const log = screen.document.querySelector('[data-worker-log="1"]');
  const said = () => [...log.querySelectorAll('.said')].map((one) => one.textContent);
  assert.deepEqual(said(), ['could not join <b>MARP</b>', 'starting']);
  assert.equal(log.querySelector('.said b'), null, 'what a worker says is never markup');

  log.querySelector('[data-log-more]').click();
  await settle();
  assert.deepEqual(said().at(-1), 'an earlier line');
  assert.equal(asked.at(-1).before, 8);
  assert.equal(log.querySelector('[data-log-more]').hidden, true);

  const box = log.querySelector('[data-log-problems]');
  box.checked = true;
  box.dispatchEvent(new screen.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(said(), ['could not join <b>MARP</b>']);
  assert.equal(asked.at(-1).problems, true);
});

test('a new version is offered to every worker with one press', async (t) => {
  const approved = [];
  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(1), worker(2, { worker_version: '0.1.40' }), worker(3, { last_seen_at: null })], listJobs: jobs,
    whoAmI: async () => ({ user: { permissions: ['admin'] } }),
    newestWorkerRelease: async () => ({ version: '0.1.40', approved: false }),
    approveWorkerRelease: async (version) => { approved.push(version); return { version, releases: [] }; },
  });
  t.after(screen.close);
  await settle();
  screen.window.confirm = () => true;

  const notice = screen.document.querySelector('[data-worker-release]');
  assert.equal(notice.hidden, false);
  notice.querySelector('[data-approve-release]').click();
  await settle();
  assert.deepEqual(approved, ['0.1.40']);
  assert.match(notice.textContent, /1 of 2 reachable workers has it/);
});

test('somebody who may not approve one, and a pool that has it, see nothing', async (t) => {
  for (const [permissions, release] of [[['jobs:read'], { version: '0.1.40', approved: false }], [['admin'], { version: '0.1.39', approved: true }],
    [['admin'], { version: null, approved: false }]]) {
    const screen = await drawScreen('workers.html', {
      listWorkers: async () => [worker(1)], listJobs: jobs, whoAmI: async () => ({ user: { permissions } }), newestWorkerRelease: async () => release,
    });
    t.after(screen.close);
    await settle();
    assert.equal(screen.document.querySelector('[data-worker-release]').hidden, true);
  }
});

test('installers are for anybody, and adding a version is for an administrator', async (t) => {
  const installers = [{ platform: 'windows', version: '0.1.41', name: 'setup.exe', size_bytes: 1 }];
  const copies = { files: 3, bytes: 19.1e9, have: 2, have_bytes: 16.3e9, collecting: false, failed: [{ name: '<b>torch</b>.whl', error: 'x' }] };
  const added = [];
  const draw = async (permissions, more = {}) => {
    const screen = await drawScreen('workers.html', {
      listWorkers: async () => [worker(1)], listJobs: jobs, whoAmI: async () => ({ user: { permissions } }),
      newestWorkerRelease: async () => ({ version: '0.1.41', approved: false, copies }), workerInstallers: async () => installers,
      addWorkerVersion: async (files) => { added.push(...Array.from(files, (one) => one.name)); }, ...more,
    });
    t.after(screen.close);
    await settle();
    return { screen, into: screen.document.querySelector('[data-worker-install]') };
  };

  const reader = await draw(['jobs:read']);
  assert.equal(reader.into.hidden, false);
  assert.equal(reader.into.querySelector('a').getAttribute('href'), '/api/v2/gpu/worker-installers/windows');
  assert.equal(reader.into.querySelector('button'), null);

  const admin = await draw(['admin']);
  assert.match(admin.into.textContent, /2 of the 3 files an install downloads \(16\.3 GB of 19\.1 GB\)/);
  assert.match(admin.into.textContent, /1 file could not be fetched: <b>torch<\/b>\.whl/);
  assert.ok(admin.into.querySelector('[data-copy-worker-files]'));
  const input = admin.into.querySelector('[data-worker-version-files]');
  Object.defineProperty(input, 'files', { value: [{ name: 'release.json' }, { name: 'setup.exe' }] });
  input.dispatchEvent(new admin.screen.window.Event('change'));
  await settle();
  assert.deepEqual(added, ['release.json', 'setup.exe']);

  // Nothing here yet, and nobody who could change that.
  const none = await draw(['jobs:read'], { workerInstallers: async () => [] });
  assert.equal(none.into.hidden, true);
});
