/**
 * Inference opens on what is running, then the runs, and a run opens downwards (#268).
 *
 * Isaac: *"Queuing up a job and having 2,360 things to look at is ridiculously too much. I
 * need to see the current running jobs first at the top, and then under it a list of the
 * things that are happening."* The screen opens on the pieces on a GPU now, then one row
 * per survey by model, live first with the finished folded away; a run opens onto its dives
 * as tiles, a dive onto its lines, a line onto its pieces, and a piece onto what it found.
 *
 * The stand-ins for `GET /gpu/runs` and its levels group and count as the repository does,
 * over a corpus of two surveys and four models where the one running run is a dozen dives
 * buried under twelve hundred queued and cancelled pieces of the other survey.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const MIN = 60000;
const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * MIN).toISOString();

const SURVEYS = { 75: 'CAMPA 2026-B', 419: 'CAMPA 2026-A' };
const MODELS = {
  178: 'habitat-feasibility-seed2', 244: 'CAMPA-three-species', 247: 'CAMPA-generic-starfish', 255: 'rockfish5-mixed',
};

/** A session per survey, dive and line, as `GET /sessions` lists them. */
const SESSIONS = [];
const sessionOf = new Map();
function session(project, dive, line) {
  const key = `${project}/${dive}/${line}`;
  if (!sessionOf.has(key)) {
    const row = { session_id: 5000 + SESSIONS.length, project_id: project, dive: String(dive), line: String(line), type: 'Invert' };
    SESSIONS.push(row);
    sessionOf.set(key, row);
  }
  return sessionOf.get(key);
}

let nextId = 1;
const JOBS = [];

/** One piece of 7,500 frames on a survey's dive and line, run by a model. */
function piece(project, model, dive, line, index, state, { createdAgo = 600, finishedAgo = null, done = null } = {}) {
  const where = session(project, dive, line);
  const job = {
    id: nextId++, kind: 'inference', state, batch_id: `b-${project}-${model}-${dive}-${line}`, submission_id: null,
    name: `${MODELS[model]} · ${SURVEYS[project]} dive ${dive} line ${line}`,
    spec: {
      model: { ml_model_id: model, name: MODELS[model] }, session: { session_id: where.session_id },
      range: { start_frame: index * 7500, end_frame: (index + 1) * 7500 },
    },
    created_at: at(createdAgo), updated_at: at(finishedAgo ?? createdAgo),
    finished_at: finishedAgo === null ? null : at(finishedAgo),
    leased_at: ['leased', 'succeeded', 'failed'].includes(state) ? at(createdAgo - 10) : null,
    priority: 0, attempts_made: state === 'queued' ? 0 : 1, max_attempts: 3,
    progress_done: done, progress_total: done === null ? null : 7500, progress_unit: done === null ? null : 'frames',
    last_heartbeat_at: state === 'leased' ? at(0.5) : null,
    worker_name: state === 'leased' ? 'ABYSS' : null, worker_id: state === 'leased' ? 3 : null,
  };
  JOBS.push(job);
  return job;
}

/* CAMPA 2026-B by generic-starfish, running: twelve dives of six lines, two pieces a line.
   Dives 1-7 finished, dive 8 under way -- lines 1-2 done, line 3 on the GPU, the rest
   waiting -- and dives 9-12 waiting. */
for (let dive = 1; dive <= 12; dive += 1) {
  for (let line = 1; line <= 6; line += 1) {
    for (const index of [0, 1]) {
      let state = 'queued';
      let opts = {};
      if (dive < 8 || (dive === 8 && line < 3)) { state = 'succeeded'; opts = { createdAgo: 900, finishedAgo: 400 - dive * 10 }; }
      if (dive === 8 && line === 3) state = index === 0 ? 'leased' : 'queued';
      if (state === 'leased') opts = { createdAgo: 900, done: 3000 };
      piece(75, 247, dive, line * 10, index, state, opts);
    }
  }
}

/* Twelve hundred newer pieces of the other survey: three-species waiting on all sixty
   dives, rockfish cancelled on all sixty. */
for (let dive = 1; dive <= 60; dive += 1) {
  for (let line = 1; line <= 5; line += 1) {
    for (const index of [0, 1]) {
      piece(419, 244, dive, line, index, 'queued', { createdAgo: 60 });
      piece(419, 255, dive, line, index, 'cancelled', { createdAgo: 50, finishedAgo: 49 });
    }
  }
}

// CAMPA 2026-B by rockfish, finished; CAMPA 2026-A by habitat, finished with a failure.
for (let dive = 1; dive <= 3; dive += 1) piece(75, 255, dive, 10, 0, 'succeeded', { createdAgo: 2000, finishedAgo: 1500 });
piece(419, 178, 1, 1, 0, 'succeeded', { createdAgo: 3000, finishedAgo: 2500 });
piece(419, 178, 2, 1, 0, 'failed', { createdAgo: 3000, finishedAgo: 2400 });

/** What the repository calls a group of pieces' state. */
function partState(pieces) {
  const has = (...states) => pieces.some((one) => states.includes(one.state));
  if (has('leased')) return 'running';
  if (has('queued')) return 'queued';
  if (has('succeeded') && has('failed', 'expired')) return 'issues';
  if (has('failed', 'expired')) return 'failed';
  if (has('succeeded')) return 'done';
  return 'cancelled';
}

const keyOf = (job) => `${SESSIONS.find((one) => one.session_id === job.spec.session.session_id).project_id}:${job.spec.model.ml_model_id}`;
const where = (job) => SESSIONS.find((one) => one.session_id === job.spec.session.session_id);

/** A group of pieces counted as `partRow` counts it. */
function part(pieces) {
  const states = { queued: 0, leased: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, expired: 0 };
  for (const one of pieces) states[one.state] += 1;
  const stamps = (field) => pieces.map((one) => one[field]).filter(Boolean).map(Date.parse);
  return {
    state: partState(pieces), pieces: pieces.length, states,
    frames_total: pieces.length * 7500,
    frames_done: pieces.reduce((sum, one) => sum + (one.state === 'succeeded' ? 7500 : (one.state === 'leased' ? one.progress_done : 0)), 0),
    frames_left: pieces.reduce((sum, one) => sum + (one.state === 'queued' ? 7500 : (one.state === 'leased' ? 7500 - one.progress_done : 0)), 0),
    created_at: new Date(Math.min(...stamps('created_at'))).toISOString(),
    started_at: stamps('leased_at').length ? new Date(Math.min(...stamps('leased_at'))).toISOString() : null,
    finished_at: states.queued + states.leased ? null : new Date(Math.max(...stamps('finished_at'))).toISOString(),
    last_activity_at: new Date(Math.max(...stamps('created_at'), ...stamps('finished_at'), ...stamps('last_heartbeat_at'))).toISOString(),
    running_on: states.leased ? ['ABYSS'] : [],
  };
}

/** Dives or lines counted by their state, `failed` with issues. */
function counts(groups) {
  const states = [...groups.values()].map(partState);
  const n = (...wanted) => states.filter((state) => wanted.includes(state)).length;
  return { total: states.length, done: n('done'), running: n('running'), queued: n('queued'), failed: n('failed', 'issues'), cancelled: n('cancelled') };
}

function groupBy(list, by) {
  const groups = new Map();
  for (const one of list) groups.set(by(one), [...(groups.get(by(one)) || []), one]);
  return groups;
}

/** Every run, as `GET /gpu/runs` answers one. */
function runs() {
  return [...groupBy(JOBS, keyOf)].map(([key, pieces]) => {
    const [project, model] = key.split(':').map(Number);
    return {
      key, kind: 'inference', is_run: true, project_id: project, survey: SURVEYS[project], ml_model_id: model, model: MODELS[model],
      ...part(pieces),
      dives: counts(groupBy(pieces, (one) => where(one).dive)),
      lines: counts(groupBy(pieces, (one) => `${where(one).dive}/${where(one).line}`)),
      job: pieces[0],
    };
  });
}

let runReads = 0;

/** `GET /gpu/runs`: live order, the active or the finished, a page. */
async function listRuns({ active, limit = 50, offset = 0 } = {}) {
  runReads += 1;
  const all = runs();
  const live = (one) => one.states.queued + one.states.leased > 0;
  const rank = (one) => (one.states.leased ? 0 : (one.states.queued ? 1 : 2));
  const chosen = all.filter((one) => (active === undefined ? true : live(one) === active))
    .sort((a, b) => rank(a) - rank(b) || Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at));
  return {
    runs: chosen.slice(offset, offset + limit), total: chosen.length,
    active_total: all.filter(live).length, finished_total: all.filter((one) => !live(one)).length, limit, offset,
  };
}

/** `GET /gpu/runs/dives|lines|pieces`. */
async function runPart(level, { run, dive, line }) {
  const pieces = JOBS.filter((job) => keyOf(job) === run);
  const summary = runs().find((one) => one.key === run);
  const natural = (a, b) => (parseInt(a, 10) - parseInt(b, 10)) || String(a).localeCompare(String(b));

  if (level === 'dives') {
    return {
      run: summary,
      dives: [...groupBy(pieces, (one) => where(one).dive)].sort(([a], [b]) => natural(a, b))
        .map(([label, group]) => ({ dive: label, ...part(group), lines: counts(groupBy(group, (one) => where(one).line)) })),
    };
  }

  const onDive = pieces.filter((one) => where(one).dive === dive);
  if (level === 'lines') {
    return {
      run: summary, dive,
      lines: [...groupBy(onDive, (one) => where(one).line)].sort(([a], [b]) => natural(a, b))
        .map(([label, group]) => ({ line: label, ...part(group), session_ids: [where(group[0]).session_id] })),
    };
  }

  return {
    run: summary, dive, line,
    jobs: onDive.filter((one) => where(one).line === line).sort((a, b) => a.spec.range.start_frame - b.spec.range.start_frame),
  };
}

/** `GET /gpu/jobs`, filtered by state, newest first. */
async function listJobs({ state, kind, limit = 50, offset = 0 } = {}) {
  const rows = JOBS.filter((job) => (!state || job.state === state) && (!kind || job.kind === kind))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  return { jobs: rows.slice(offset, offset + Math.min(limit, 500)), total: rows.length, limit, offset };
}

const ANSWERS = {
  listRuns,
  runPart,
  listJobs,
  listSessions: async () => SESSIONS,
  jobObservations: async (id) => ({ job_id: id, observations: 4, species: [] }),
  batchObservations: async (id) => ({ batch_id: id, observations: 12, pieces: 2, states: {}, species: [] }),
  jobTimeline: async () => ({ video: { name: 'v.mp4', duration_s: 1960 }, pieces: [], species: [], bucket_s: 60, span: { from_s: 0 } }),
  batchTimeline: async () => ({ video: { name: 'v.mp4', duration_s: 1960 }, pieces: [], species: [], bucket_s: 60, span: { from_s: 0 } }),
};

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
/** An element's children's text, one space apart: what a reader sees as separate words. */
const words = (el) => [...el.children].map(text).filter(Boolean).join(' ');

/** Walk to a place in the drill the way the address does, and let it draw. */
async function go(window, hash) {
  window.location.hash = hash;
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await settle();
}

test('Inference opens on what is on a GPU, then the runs still going, the finished folded away', async () => {
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    const drill = document.querySelector('[data-run-drill]');
    assert.equal(drill.hidden, false, 'the run drill is showing');
    assert.equal(document.querySelector('.inference-recent').hidden, true, 'and the batch table is not');

    // The one piece on a GPU: where it is, how far, and on what.
    const running = [...drill.querySelectorAll('[data-running-now] .lrow')];
    assert.equal(running.length, 1);
    assert.equal(text(drill.querySelector('[data-running-now] h3')), 'Running now 1 section');
    assert.equal(text(drill.querySelector('[data-running-now] .nowsurvey')), 'CAMPA 2026-B', 'under the survey it is in');
    assert.equal(words(running[0].querySelector('.l1')), 'Dive 8 · Line 30 CAMPA-generic-starfish');
    assert.match(words(running[0].querySelector('.l2')), /^40% 1 section/);
    assert.equal(running[0].getAttribute('href'), '#run=75%3A247&dive=8&line=30', 'it opens its own line');

    /* Two runs still going, the running one first although every queued piece is newer:
       two rows rather than the 1,344 pieces behind them. */
    const active = [...drill.querySelectorAll('[data-runs-active] .lrow')];
    assert.deepEqual(active.map((row) => row.dataset.runRow), ['75:247', '419:244']);
    assert.equal(words(active[0].querySelector('.l1')), 'CAMPA 2026-B CAMPA-generic-starfish');
    assert.equal(active[0].dataset.state, 'running');
    assert.match(words(active[0].querySelector('.l2')), /^7\/12 dives 88\/144 sections 663k\/1.1M frames ≈ /);
    assert.equal(active[0].querySelector('.l2 .bar').getAttribute('aria-valuenow'), '61');
    assert.equal(words(active[1].querySelector('.l1')), 'CAMPA 2026-A CAMPA-three-species');
    assert.match(words(active[1].querySelector('.l2')), /^0\/60 dives 0\/600 sections/);

    // The finished: counted, folded, and drawn inside the fold.
    const fold = drill.querySelector('[data-runs-finished]');
    assert.equal(fold.open, false);
    assert.equal(text(fold.querySelector('summary')), 'Finished (3)');
    const finished = [...fold.querySelectorAll('[data-runs-done] .lrow')];
    assert.deepEqual(finished.map((row) => row.dataset.state), ['cancelled', 'done', 'issues'],
      'newest activity first: cancelled 49 minutes ago, rockfish 25 hours, habitat 40');
    assert.match(words(finished[2].querySelector('.l2')), /1 failed/);
  } finally {
    close();
  }
});

test('a run opens onto its dives as tiles, a dive onto its lines, a line onto its pieces', async () => {
  const { window, document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    const drill = document.querySelector('[data-run-drill]');

    await go(window, '#run=75:247');
    assert.deepEqual([...drill.querySelectorAll('[data-run-crumbs] .crumb')].map(text),
      ['Runs', 'CAMPA 2026-B · CAMPA-generic-starfish']);
    const tiles = [...drill.querySelectorAll('[data-run-tiles] .tile')];
    assert.deepEqual(tiles.map(text), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'], 'every dive, in order');
    assert.deepEqual(tiles.map((tile) => tile.dataset.state),
      ['done', 'done', 'done', 'done', 'done', 'done', 'done', 'running', 'queued', 'queued', 'queued', 'queued']);
    assert.equal(tiles[7].querySelector('i').style.width, '33%', 'dive 8: two of its six lines done');
    assert.equal(words(drill.querySelector('.tilekey')), '7 done 1 running 4 waiting 0 failed');
    const facts = [...drill.querySelectorAll('.runfacts .fact')].map(words);
    assert.deepEqual(facts.slice(0, 4), ['Sections 88/144', 'Dives 7/12', 'Frames 663k/1.1M', 'Failed 0']);

    await go(window, tiles[7].getAttribute('href').slice(1));
    assert.deepEqual([...drill.querySelectorAll('[data-run-crumbs] .crumb')].map(text),
      ['Runs', 'CAMPA 2026-B · CAMPA-generic-starfish', 'Dive 8']);
    const lines = [...drill.querySelectorAll('[data-run-lines] .lrow')];
    assert.deepEqual(lines.map((row) => text(row.querySelector('.l1 .t'))),
      ['Line 10', 'Line 20', 'Line 30', 'Line 40', 'Line 50', 'Line 60']);
    assert.deepEqual(lines.map((row) => row.dataset.state), ['done', 'done', 'running', 'queued', 'queued', 'queued']);
    assert.match(words(lines[2].querySelector('.l2')), /^0\/2 sections/);
    assert.equal(lines[2].querySelector('.bar').getAttribute('aria-valuenow'), '20', '3,000 of 15,000 frames');

    await go(window, lines[2].getAttribute('href').slice(1));
    assert.equal(text(drill.querySelector('[data-run-crumbs] [aria-current]')), 'Line 30');
    const pieces = [...drill.querySelectorAll('table.run-pieces tbody > tr.runrow-head')];
    assert.equal(pieces.length, 2, 'a line is a handful of pieces');
    assert.deepEqual(pieces.map((row) => row.querySelector('.jstatus .st').dataset.state), ['running', 'queued']);
    assert.match(text(pieces[0].querySelector('.jscope')), /frames 0–7,500/);

    // A piece opens onto what it found, as an Inference job row always has.
    const detail = pieces[0].nextElementSibling;
    pieces[0].querySelector('.exbtn').click();
    await settle();
    assert.equal(detail.hidden, false);
    assert.equal(detail.querySelector('[data-inference-findings]').dataset.inferenceFindings, String(pieces[0].dataset.job));

    // The back trail walks back up.
    await go(window, drill.querySelectorAll('[data-run-crumbs] a.crumb')[0].getAttribute('href').slice(1));
    assert.ok(drill.querySelector('[data-runs-active]'), 'Runs is the list of runs again');
  } finally {
    close();
  }
});

test('the drill keeps itself current: a piece that finishes leaves Running now', async () => {
  const { window, document, close } = await drawScreen('inference.html', ANSWERS);
  const leased = JOBS.find((job) => job.state === 'leased');
  try {
    assert.equal(document.querySelectorAll('[data-running-now] .lrow').length, 1);

    leased.state = 'succeeded';
    leased.finished_at = at(0);
    await window.pollScreenNow();
    await settle();

    assert.equal(document.querySelectorAll('[data-running-now] .lrow').length, 0);
    assert.equal(text(document.querySelector('[data-running-now] h3')), 'Running now 0');
    assert.equal(document.querySelector('[data-runs-active] .lrow').dataset.state, 'queued',
      'the run now waits for its next piece');
  } finally {
    leased.state = 'leased';
    leased.finished_at = null;
    close();
  }
});

test('where MARP does not group runs, Inference keeps its batch table', async () => {
  const { listRuns: _runs, runPart: _part, ...rest } = ANSWERS;
  const { document, close } = await drawScreen('inference.html', rest);
  try {
    assert.equal(document.querySelector('[data-run-drill]').hidden, true);
    assert.equal(document.querySelector('.inference-recent').hidden, false);
  } finally {
    close();
  }
});

test('Jobs draws a run to a row, and a run opens in place onto its dives', async () => {
  const before = runReads;
  const { document, close } = await drawScreen('jobs.html', ANSWERS);
  try {
    assert.ok(runReads > before, 'Jobs asked for runs');
    const body = document.querySelector('#jobs tbody');
    const heads = [...body.querySelectorAll(':scope > tr[data-run-row]')];
    assert.equal(heads[0].dataset.runRow, '75:247', 'the running run first');
    assert.equal(text(heads[0].querySelector('.jname .a')), 'CAMPA 2026-B · CAMPA-generic-starfish');
    assert.equal(text(heads[0].querySelector('.jprog .pct')), '7/12');

    heads[0].querySelector('.jname').click();
    await settle();
    const host = heads[0].nextElementSibling.querySelector('[data-run-host]');
    assert.equal(heads[0].nextElementSibling.hidden, false);
    assert.equal(host.querySelectorAll('.tile').length, 12);
    assert.deepEqual([...host.querySelectorAll('[data-run-crumbs] .crumb')].map(text),
      ['CAMPA 2026-B · CAMPA-generic-starfish'], 'no Runs crumb inside a row');

    // A tile moves this row's drill, not the page.
    host.querySelectorAll('.tile')[7].click();
    await settle();
    assert.equal(host.querySelectorAll('[data-run-lines] .lrow').length, 6);
    assert.equal(document.defaultView.location.hash, '');
  } finally {
    close();
  }
});
