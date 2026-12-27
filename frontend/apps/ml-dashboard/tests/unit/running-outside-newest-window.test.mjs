/**
 * Running work is counted even when 500 newer jobs bury it.
 *
 * Isaac, with ten rockfish pieces on ABYSS: "The ml dashboard says there are 0 inference
 * jobs running right now?" The screens counted inside the newest 500 jobs, and 3,280
 * queued pieces plus a batch of cancellations were all newer than the work in flight.
 * The queue card had the same fault the other way: it said 310 of 3,280.
 *
 * The stand-in answers as `GET /gpu/jobs` does -- newest first, `limit` honoured,
 * `total` the whole match -- because a stub that hands back everything cannot see this.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

// Two days ago, so the newest jobs here still sit before the screen's clock.
const BASE = Date.now() - 2 * 86400000;
const HOUR = 3600000;

/** A job as the route returns one, `minutes` after the base, finished `finishedHoursAgo`. */
function job(id, state, minutes, finishedHoursAgo = null) {
  const at = new Date(BASE + minutes * 60000).toISOString();
  const finished = finishedHoursAgo == null ? null : new Date(Date.now() - finishedHoursAgo * HOUR).toISOString();
  return {
    id, kind: 'inference', state, name: `piece ${id}`, batch_id: null,
    spec: { model: { name: 'rockfish5-mixed' }, range: { start_frame: 0, end_frame: 7500 } },
    created_at: at, updated_at: finished || at, finished_at: finished, created_by: 19,
    progress_done: null, progress_total: null, worker_name: 'ABYSS', workers_used: 1,
  };
}

/* Ten running and twelve finished in the last hours, then 600 queued and 600 cancelled
   in the last hour, every one of them created later. */
const JOBS = [
  ...Array.from({ length: 10 }, (_, i) => job(1 + i, 'leased', i)),
  ...Array.from({ length: 12 }, (_, i) => job(20 + i, 'succeeded', i, 2)),
  ...Array.from({ length: 600 }, (_, i) => job(100 + i, 'queued', 100 + i)),
  ...Array.from({ length: 600 }, (_, i) => job(1000 + i, 'cancelled', 1000 + i, 0.5)),
];

/** `GET /gpu/jobs`: filtered, newest first, one page. */
async function listJobs({ state, kind, finished_after: after, sort, limit = 50, offset = 0 } = {}) {
  const by = sort === 'finished_at' ? 'finished_at' : 'created_at';
  const rows = JOBS
    .filter((j) => (!state || j.state === state) && (!kind || j.kind === kind))
    .filter((j) => !after || (j.finished_at && j.finished_at >= after))
    .sort((a, b) => Date.parse(b[by]) - Date.parse(a[by]) || b.id - a.id);
  const size = Math.min(Number(limit), 500);
  return { jobs: rows.slice(offset, offset + size), total: rows.length, limit: size, offset };
}

/** The number on the card whose label reads `label`. */
function card(document, label) {
  const lab = [...document.querySelectorAll('.stat .stat-lab')].find((el) => el.textContent.trim() === label);
  assert.ok(lab, `a card labelled ${label}`);
  return lab.closest('.stat').querySelector('.stat-num').textContent.trim();
}

test('Inference counts every running and queued job, not the newest 500', async () => {
  const { document, close } = await drawScreen('inference.html', { listJobs });
  try {
    assert.equal(card(document, 'Running inference'), '10');
    assert.equal(card(document, 'Queued inference'), '600');
    assert.equal(card(document, 'Completed, last 24 hours'), '12');

    // The ten on a GPU lead the table, ahead of the queue.
    const states = [...document.querySelectorAll('.inference-table tbody tr[data-job]')]
      .slice(0, 10).map((row) => row.querySelector('.jstatus .st')?.textContent.trim());
    assert.deepEqual([...new Set(states)], ['Running'], `first ten rows: ${states.join(', ')}`);
  } finally {
    close();
  }
});

test('the Dashboard counts every running and queued job, not the newest 500', async () => {
  const { document, close } = await drawScreen('dashboard.html', { listJobs, listWorkers: async () => [], listModels: async () => [], listDatasets: async () => [] });
  try {
    assert.equal(card(document, 'Inference'), '10');
    assert.equal(card(document, 'Jobs'), '610');
  } finally {
    close();
  }
});
