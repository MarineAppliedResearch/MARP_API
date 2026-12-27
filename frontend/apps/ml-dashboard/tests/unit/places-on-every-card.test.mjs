/**
 * Every card that counts inference counts dives and lines, with the pieces under it (#268).
 *
 * Isaac: *"I'm just irritated that there is 2700 queued sections -- maybe if we showed how
 * many dives and lines are queued instead."* Then: *"You only changed it on one of the
 * pages? And you got rid of the how many sections part, which I was wanting to be the
 * sub-small text on the cards."* So Jobs, the Dashboard and Workers read the same places
 * Inference does, and the pieces stay as the small text.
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
};

let nextId = 1;
const job = (state, kind = 'inference') => ({
  id: nextId++, kind, state, batch_id: null, submission_id: null, name: `${kind} ${state}`,
  spec: kind === 'inference' ? { model: { ml_model_id: 1, name: 'm' }, range: { start_frame: 0, end_frame: 7500 } } : {},
  created_at: new Date(NOW - 3600000).toISOString(), updated_at: new Date(NOW).toISOString(), finished_at: null,
  priority: 0, attempts_made: state === 'queued' ? 0 : 1, max_attempts: 3,
  progress_done: null, progress_total: null, progress_unit: null, last_heartbeat_at: null, worker_name: null,
});

// Ten pieces running and a few queued in the window; the totals come from the places.
const JOBS = [...Array.from({ length: 10 }, () => job('leased')), ...Array.from({ length: 5 }, () => job('queued'))];

const ANSWERS = {
  listJobs: async ({ state, kind } = {}) => {
    const rows = JOBS.filter((one) => (!state || one.state === state) && (!kind || one.kind === kind));
    return { jobs: rows, total: state === 'queued' && kind === 'inference' ? 2735 : rows.length, limit: 500, offset: 0 };
  },
  listRuns: async () => ({ runs: [], total: 0, active_total: 0, finished_total: 0, limit: 1, offset: 0, places: PLACES }),
  runPart: async () => ({ dives: [] }),
  listSessions: async () => [],
  listWorkers: async () => [],
  listModels: async () => [],
  listDatasets: async () => [],
};

const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
/** A card's label, number and small text, its parts a space apart as they are drawn. */
const read = (card) => [text(card.querySelector('.stat-lab')), text(card.querySelector('.stat-num')),
  [...card.querySelectorAll('.stat-sub > span')].map(text).join(' ')];

test('Jobs counts lines running and dives waiting, pieces and training beneath', async () => {
  const { document, close } = await drawScreen('jobs.html', ANSWERS);
  try {
    await settle();
    const card = (priority) => document.querySelector(`.stat[data-job-priority="${priority}"]`);
    assert.deepEqual(read(card('running')), ['Lines running', '2', '10 sections 0 training']);
    assert.deepEqual(read(card('queued')), ['Dives waiting', '70', '359 lines 2,735 sections 0 training']);
  } finally {
    close();
  }
});

test('the Dashboard counts inference in lines and dives, pieces beneath', async () => {
  const { document, close } = await drawScreen('dashboard.html', ANSWERS);
  try {
    await settle();
    const byLabel = (label) => [...document.querySelectorAll('.stat')].find((one) => text(one.querySelector('.stat-lab')) === label);
    assert.deepEqual(read(byLabel('Inference')), ['Inference', '2', 'lines running 10 sections 70 dives waiting']);
    assert.deepEqual(read(byLabel('Jobs')), ['Jobs', '2', '2 lines 0 training 70 dives waiting']);
  } finally {
    close();
  }
});

test('Workers counts lines running and dives waiting, pieces beneath', async () => {
  const { document, close } = await drawScreen('workers.html', ANSWERS);
  try {
    await settle();
    const cards = document.querySelectorAll('.workers-stats .stat');
    assert.deepEqual(read(cards[2]), ['Lines running', '2', '10 sections 0 training']);

    const [label, num, sub] = read(cards[3]);
    assert.equal(label, 'Dives waiting');
    assert.equal(num, '70');
    assert.match(sub, /^359 lines 2,735 sections longest waiting 1h 00m$/, 'the wait in hours, not 60m or 4313m');
  } finally {
    close();
  }
});
