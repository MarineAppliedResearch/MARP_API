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

const BASE = Date.parse('2026-12-23T23:00:00.000Z');

/** A job as the route returns one, `minutes` after the base. */
function job(id, state, minutes) {
  const at = new Date(BASE + minutes * 60000).toISOString();
  return {
    id, kind: 'inference', state, name: `piece ${id}`, batch_id: null,
    spec: { model: { name: 'rockfish5-mixed' }, range: { start_frame: 0, end_frame: 7500 } },
    created_at: at, updated_at: at, finished_at: null, created_by: 19,
    progress_done: null, progress_total: null, worker_name: 'ABYSS', workers_used: 1,
  };
}

// Ten running, then 600 queued and 200 cancelled, every one of them newer.
const JOBS = [
  ...Array.from({ length: 10 }, (_, i) => job(1 + i, 'leased', i)),
  ...Array.from({ length: 600 }, (_, i) => job(100 + i, 'queued', 100 + i)),
  ...Array.from({ length: 200 }, (_, i) => job(1000 + i, 'cancelled', 1000 + i)),
];

/** `GET /gpu/jobs`: filtered, newest first, one page. */
async function listJobs({ state, kind, limit = 50, offset = 0 } = {}) {
  const rows = JOBS
    .filter((j) => (!state || j.state === state) && (!kind || j.kind === kind))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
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
