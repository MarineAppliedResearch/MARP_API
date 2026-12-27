/**
 * Inference and Jobs list a batch to a row, and a batch opens onto its pieces (#268).
 *
 * Isaac: *"I thought I would give one job and that one job would be broken up into a bunch
 * of sub pieces ... there's literally thousands of records there that I can't go through.
 * I like that we have those records there, but we need to group them."* A run split into
 * pieces is one row, saying how far along it is; opening it lists the pieces, and each
 * piece opens as a job row always did.
 *
 * The stand-in for `GET /gpu/batches` groups and orders as MARP does -- running first,
 * then queued, then latest activity, a page at a time -- over a corpus where the one
 * running batch is the oldest, under eighty newer batches of queued and cancelled pieces.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const MIN = 60000;
const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * MIN).toISOString();

/** A piece of 7,000 frames as `GET /gpu/jobs` returns one. */
function piece(id, batch, index, state, { createdAgo, leasedAgo = null, finishedAgo = null, done = null, name }) {
  return {
    id, kind: 'inference', state, name, batch_id: batch, submission_id: null,
    spec: {
      model: { name: 'rockfish5-mixed' }, session: { session_id: 501 },
      range: { start_frame: index * 7000, end_frame: (index + 1) * 7000 },
    },
    created_at: at(createdAgo), updated_at: at(finishedAgo ?? createdAgo),
    finished_at: finishedAgo === null ? null : at(finishedAgo),
    leased_at: leasedAgo === null ? null : at(leasedAgo),
    created_by: 19, priority: 0, attempts_made: leasedAgo === null ? 0 : 1, max_attempts: 3,
    progress_done: done, progress_total: done === null ? null : 7000, progress_unit: done === null ? null : 'frames',
    last_heartbeat_at: state === 'leased' ? at(0.5) : null,
    worker_name: leasedAgo === null ? null : 'ABYSS', worker_id: leasedAgo === null ? null : 3, workers_used: leasedAgo === null ? 0 : 1,
  };
}

/** A batch of seven pieces, each in the state `states[i]` says. */
function batch(id, n, states, createdAgo, name) {
  return states.map((state, i) => piece(id * 100 + i, `b-${id}`, i, state, {
    createdAgo, name,
    leasedAgo: ['leased', 'succeeded', 'failed'].includes(state) ? 60 - i : null,
    finishedAgo: ['succeeded', 'failed'].includes(state) ? 30 - i : (state === 'cancelled' ? createdAgo - 1 : null),
    done: state === 'leased' ? 3500 : (state === 'succeeded' ? 7000 : null),
  }));
}

const RUNNING = batch(1, 7, ['succeeded', 'succeeded', 'succeeded', 'leased', 'leased', 'queued', 'queued'], 600,
  'rockfish5-mixed · CAMPA 2026-A dive 60 line EXP_9');
const ISSUES = batch(2, 6, ['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded', 'failed'], 500,
  'rockfish5-mixed · CAMPA 2026-A dive 61 line 4');
const QUEUED = Array.from({ length: 40 }, (_, i) => batch(10 + i, 7, Array(7).fill('queued'), 300 - i, `queued run ${i}`)).flat();
const CANCELLED = Array.from({ length: 40 }, (_, i) => batch(60 + i, 7, Array(7).fill('cancelled'), 100 - i, `cancelled run ${i}`)).flat();
const SOLO = [
  piece(99001, null, 0, 'succeeded', { createdAgo: 400, leasedAgo: 390, finishedAgo: 380, done: 7000, name: 'single piece done' }),
  piece(99002, null, 0, 'queued', { createdAgo: 50, name: 'single piece waiting' }),
];

const JOBS = [...RUNNING, ...ISSUES, ...QUEUED, ...CANCELLED, ...SOLO];

/** `GET /gpu/jobs`: filtered, newest first, one page. */
async function listJobs({ state, kind, batch_id: batchId, finished_after: after, sort, limit = 50, offset = 0 } = {}) {
  const by = sort === 'finished_at' ? 'finished_at' : 'created_at';
  const rows = JOBS
    .filter((j) => (!state || j.state === state) && (!kind || j.kind === kind) && (!batchId || j.batch_id === batchId))
    .filter((j) => !after || (j.finished_at && j.finished_at >= after))
    .sort((a, b) => Date.parse(b[by]) - Date.parse(a[by]) || b.id - a.id);
  const size = Math.min(Number(limit), 500);
  return { jobs: rows.slice(offset, offset + size), total: rows.length, limit: size, offset };
}

/** `GET /gpu/batches`: grouped and counted as the repository does, live order, one page. */
async function listBatches({ limit = 50, offset = 0 } = {}) {
  const groups = new Map();
  for (const job of JOBS) {
    const key = job.batch_id || `job-${job.id}`;
    groups.set(key, [...(groups.get(key) || []), job]);
  }

  const batches = [...groups].map(([key, pieces]) => {
    const states = { queued: 0, leased: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, expired: 0 };
    for (const one of pieces) states[one.state] += 1;
    const sum = (f) => pieces.reduce((total, one) => total + f(one), 0);
    const stamps = (f) => pieces.map(f).filter(Boolean).map(Date.parse);
    const first = pieces.reduce((low, one) => (one.id < low.id ? one : low));
    const live = states.queued + states.leased;
    return {
      key, batch_id: first.batch_id, pieces: pieces.length, states,
      frames_total: sum(() => 7000),
      frames_done: sum((one) => (one.state === 'succeeded' ? 7000 : (one.state === 'leased' ? one.progress_done : 0))),
      frames_left: sum((one) => (one.state === 'queued' ? 7000 : (one.state === 'leased' ? 7000 - one.progress_done : 0))),
      created_at: new Date(Math.min(...stamps((one) => one.created_at))).toISOString(),
      started_at: stamps((one) => one.leased_at).length ? new Date(Math.min(...stamps((one) => one.leased_at))).toISOString() : null,
      finished_at: live ? null : new Date(Math.max(...stamps((one) => one.finished_at))).toISOString(),
      last_activity_at: new Date(Math.max(...stamps((one) => one.created_at), ...stamps((one) => one.finished_at),
        ...stamps((one) => one.last_heartbeat_at))).toISOString(),
      running_on: states.leased ? ['ABYSS'] : [],
      job: first,
    };
  });

  const rank = (one) => (one.states.leased ? 0 : (one.states.queued ? 1 : 2));
  batches.sort((a, b) => rank(a) - rank(b) || Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at));
  return { batches: batches.slice(offset, offset + limit), total: batches.length, limit, offset };
}

const ANSWERS = {
  listJobs,
  listBatches,
  listSessions: async () => [{ session_id: 501, dive: '60', line: 'EXP_9', type: 'Fish' }],
  jobObservations: async (id) => ({ job_id: id, session_id: 501, observations: 4, species: [] }),
  batchObservations: async (id) => ({ batch_id: id, session_id: 501, observations: 12, pieces: 6, states: {}, species: [] }),
  jobTimeline: async () => ({ video: { name: 'v.mp4', duration_s: 1960 }, pieces: [], species: [], bucket_s: 60, span: { from_s: 0 } }),
  batchTimeline: async () => ({ video: { name: 'v.mp4', duration_s: 1960 }, pieces: [], species: [], bucket_s: 60, span: { from_s: 0 } }),
};

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

/** The number on the card whose label reads `label`. */
function card(document, label) {
  const lab = [...document.querySelectorAll('.stat .stat-lab')].find((el) => el.textContent.trim() === label);
  assert.ok(lab, `a card labelled ${label}`);
  return lab.closest('.stat').querySelector('.stat-num').textContent.trim();
}

test('Inference lists a batch to a row, the running one first, with how far it has got', async () => {
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    const body = document.querySelector('.inference-table tbody');
    const rows = [...body.querySelectorAll(':scope > tr:not(.runrow-body)')];
    const first = rows[0];

    // 84 runs: one running, one with issues, 40 queued, 40 cancelled, and two single pieces.
    assert.equal(text(document.querySelector('.inference-recent .panel-hd h2')), 'Recent inference jobs (84)');
    assert.equal(rows.length, 18, 'one page of rows, each a run, not 600 sections');

    assert.equal(first.dataset.batchRow, 'b-1', 'the running batch leads, though eighty batches are newer');
    const status = text(first.querySelector('.jstatus'));
    assert.match(status, /^Running/);
    assert.match(status, /3 \/ 7/, 'pieces done of the whole');
    assert.match(status, /2 running/);
    assert.match(status, /2 queued/);
    assert.match(status, /3 done/);
    assert.match(status, /28k \/ 49k frames/, 'frames done: three whole pieces and two halves');
    assert.equal(first.querySelector('.jstatus .bar').getAttribute('aria-valuenow'), '57');
    assert.equal(text(first.querySelector('.jname .b')), '7 sections');
    assert.match(text(first.querySelector('.jscope')), /Dive 60 · Line EXP_9/);

    /* Started an hour ago, 28,000 frames done and 21,000 left: 45 minutes at that pace. */
    assert.equal(text(first.querySelector('.jtook .a')), '1h 00m');
    assert.equal(text(first.querySelector('.jtook .b')), '≈ 45m left');

    // Then the queued runs, newest first, and no cancelled run on page 1.
    const states = rows.slice(1).map((row) => row.querySelector('.jstatus .st').dataset.state);
    assert.deepEqual([...new Set(states)], ['queued'], `rows 2-18: ${states.join(', ')}`);
    assert.equal(rows[1].dataset.job, '99002', 'a job with no batch is a row of its own, in the same order');

    // The cards still count pieces.
    assert.equal(card(document, 'Running inference'), '2');
    assert.equal(card(document, 'Queued inference'), String(2 + 280 + 1));
  } finally {
    close();
  }
});

test('opening a batch on Inference lists its pieces, and a piece opens onto what it found', async () => {
  const { window, document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    const body = document.querySelector('.inference-table tbody');
    const row = body.querySelector(':scope > tr[data-batch-row="b-1"]');

    row.querySelector('[data-batch-open]').click();
    await settle();

    assert.equal(row.getAttribute('aria-expanded'), 'true');
    const pieces = [...body.querySelectorAll(':scope > tr.runrow-head[data-piece-of="b-1"]')];
    assert.deepEqual(pieces.map((one) => Number(one.dataset.job)), [100, 101, 102, 103, 104, 105, 106],
      'every piece, in the order it sits in the video');
    assert.deepEqual(pieces.map((one) => one.querySelector('.jstatus .st').dataset.state),
      ['done', 'done', 'done', 'running', 'running', 'queued', 'queued']);
    assert.equal(row.nextElementSibling, pieces[0], 'straight under their batch');

    // A piece is the job row it always was: its expander opens its findings.
    const detail = pieces[3].nextElementSibling;
    assert.ok(detail.classList.contains('runrow-body') && detail.hidden);
    pieces[3].querySelector('.exbtn').click();
    await settle();
    assert.equal(detail.hidden, false);
    assert.equal(detail.querySelector('[data-inference-findings]').dataset.inferenceFindings, '103');
    assert.match(text(detail), /This section/);

    // Closing the batch takes its pieces away.
    row.querySelector('[data-batch-open]').click();
    await settle();
    assert.equal(body.querySelectorAll('[data-piece-of="b-1"]').length, 0);
    assert.equal(window.document.querySelector('[data-batch-row="b-1"]').getAttribute('aria-expanded'), 'false');
  } finally {
    close();
  }
});

test('Jobs lists a batch to a row, and its pieces are the job rows they always were', async () => {
  const { document, close } = await drawScreen('jobs.html', ANSWERS);
  try {
    const body = document.querySelector('#jobs tbody');
    const first = body.querySelector(':scope > tr');

    assert.equal(first.dataset.batchRow, 'b-1');
    assert.equal(text(first.querySelector('.jstatus .st')), 'Running');
    assert.equal(text(first.querySelector('.jstatus .batchcounts')), '2 running 2 queued 3 done');
    assert.equal(text(first.querySelector('.jprog .pct')), '3 / 7');
    assert.equal(text(first.querySelector('.jprog .b')), '28k / 49k frames · ≈ 45m left');
    assert.equal(text(first.querySelector('.jworker .a')), 'ABYSS');
    assert.match(text(first.querySelector('.jworker .b')), /^started \d\d:\d\d$/);
    assert.equal(text(document.querySelector('.panel-hd .count')), '(84)');

    first.click();
    await settle();

    const pieces = [...body.querySelectorAll(':scope > tr[data-piece-of="b-1"]')];
    assert.equal(pieces.length, 7);
    // Each opens the job where it lives, as a job row on Jobs does.
    assert.equal(pieces[0].querySelector('.jname a.t').getAttribute('href'), './inference.html?job=100');
    assert.ok(pieces[3].querySelector('[data-cancel-job="103"]'), 'a running piece keeps its own Cancel');
  } finally {
    close();
  }
});
