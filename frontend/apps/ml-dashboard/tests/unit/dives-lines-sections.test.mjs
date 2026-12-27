/**
 * Finished, failed and cancelled inference counted in lines too, on every page (#268).
 *
 * Isaac, 2026-12-27: *"dives, lines, and then sections should be the unit everywhere."*
 * Running and waiting already were. This holds the rest to it: Completed and Needs
 * attention, the donuts, the Dashboard's Outcomes and the sidebar badge.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const NOW = Date.now();
const PLACES = {
  waiting: { surveys: 2, dives: 70, lines: 359, pieces: 2735 },
  running: { surveys: 1, dives: 2, lines: 2, pieces: 10 },
  finished: { surveys: 1, dives: 24, lines: 139, pieces: 2000, frames: 16637292 },
  attention: { surveys: 1, dives: 2, lines: 3, pieces: 5 },
  cancelled: { surveys: 1, dives: 9, lines: 40, pieces: 190 },
  since: new Date(NOW - 24 * 3600e3).toISOString(),
};

let nextId = 1;
const job = (state, kind = 'inference') => ({
  id: nextId++, kind, state, batch_id: null, submission_id: null, name: `${kind} ${state}`,
  spec: kind === 'inference' ? { model: { ml_model_id: 1, name: 'm' }, range: { start_frame: 0, end_frame: 7500 } } : {},
  created_at: new Date(NOW - 3600000).toISOString(), updated_at: new Date(NOW).toISOString(), finished_at: null,
  priority: 0, attempts_made: state === 'queued' ? 0 : 1, max_attempts: 3,
  progress_done: null, progress_total: null, progress_unit: null, last_heartbeat_at: null, worker_name: null,
});

const JOBS = [...Array.from({ length: 10 }, () => job('leased')), ...Array.from({ length: 5 }, () => job('queued'))];

/** Every `places_after` the screens asked for. */
const asked = [];

const ANSWERS = {
  listJobs: async ({ state, kind } = {}) => {
    const rows = JOBS.filter((one) => (!state || one.state === state) && (!kind || one.kind === kind));
    return { jobs: rows, total: state === 'queued' && kind === 'inference' ? 2735 : rows.length, limit: 500, offset: 0 };
  },
  listRuns: async (query = {}) => {
    if (query.places_after) asked.push(query.places_after);
    return { runs: [], total: 0, active_total: 0, finished_total: 0, limit: 1, offset: 0, places: PLACES };
  },
  runPart: async () => ({ dives: [] }),
  listSessions: async () => [],
  listWorkers: async () => [],
  listModels: async () => [],
  listDatasets: async () => [],
};

const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
const read = (card) => [text(card.querySelector('.stat-lab')), text(card.querySelector('.stat-num')),
  [...card.querySelectorAll('.stat-sub > span')].map(text).join(' ')];
const legend = (document) => [...document.querySelectorAll('.job-mix-key > span')].map(text);
const middle = (document) => [text(document.querySelector('.job-donut > span > b')), text(document.querySelector('.job-donut > span > small'))];

test('Inference counts finished and failed work in lines, and its donut in lines', async () => {
  asked.length = 0;
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    await settle();
    const card = (state) => document.querySelector(`.inference-stats .stat[data-state="${state}"]`);
    assert.deepEqual(read(card('done')), ['Lines finished, last 24 hours', '139', '24 dives 2,000 sections 16.6M frames']);
    assert.deepEqual(read(card('failed')), ['Lines needing attention', '3', '5 sections failed 0 sections with issues']);

    // 2 running + 359 waiting + 139 finished + 3 needing attention.
    assert.deepEqual(middle(document), ['503', 'lines']);
    assert.deepEqual(legend(document), ['2 Lines running', '359 Lines waiting', '139 Lines finished, last 24 hours', '3 Lines needing attention']);

    const badge = document.querySelector('[data-nav-badge="inference"]');
    assert.equal(text(badge), '2', 'the sidebar counts lines running, not 10 sections');

    // Asked over the range the menu has on: about 24 hours back.
    assert.ok(asked.length > 0, 'the places were read with a range');
    const back = (NOW - Date.parse(asked[asked.length - 1])) / 3600e3;
    assert.ok(back > 23.9 && back < 24.1, `asked ${back} hours back`);
  } finally {
    close();
  }
});

test('Jobs counts finished and needing attention in lines, training beneath, and its donut too', async () => {
  const { document, close } = await drawScreen('jobs.html', ANSWERS);
  try {
    await settle();
    const card = (priority) => document.querySelector(`.stat[data-job-priority="${priority}"]`);
    assert.deepEqual(read(card('done')), ['Lines finished, last 24 hours', '139', '2,000 sections 0 training']);
    assert.deepEqual(read(card('attention')), ['Needs attention', '3', '3 lines 5 sections failed 0 training']);
    assert.deepEqual(middle(document), ['503', 'lines']);
    assert.deepEqual(legend(document), ['2 Lines running', '0 Training running', '359 Lines waiting', '139 Lines finished', '3 Lines needing attention']);
  } finally {
    close();
  }
});

test('the Dashboard says how inference ended in lines over 30 days, not 190 failed of 190', async () => {
  asked.length = 0;
  const { document, close } = await drawScreen('dashboard.html', ANSWERS);
  try {
    await settle();
    assert.deepEqual(legend(document), ['139 Lines finished', '40 Lines cancelled', '3 Lines failed']);
    assert.deepEqual(middle(document), ['182', 'lines']);
    assert.equal(text(document.querySelector('[data-outcomes-window]')), 'How inference ended over the last 30 days');

    // The sidebar badge asks for its own 24 hours; the Outcomes read asks for 30 days.
    const days = asked.map((one) => (NOW - Date.parse(one)) / 86400e3);
    assert.ok(days.some((d) => d > 29.9 && d < 30.1), `asked ${days.join(", ")} days back`);
  } finally {
    close();
  }
});
