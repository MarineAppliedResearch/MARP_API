/**
 * Running now reads as what is happening, not as pieces (#268).
 *
 * Isaac: *"It's still really hard to intuitively tell what is running."* Ten pieces were on
 * the GPU -- two models on CAMPA 2026-B dive 77 line 940, each split five ways -- and the
 * strip drew ten rows all reading "Dive 77 · Line 940", with no survey. They are two
 * things: one line, two models. So the strip is a survey heading, then one row per line
 * and model, its pieces as one bar cut where they meet.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const NOW = Date.now();
const SESSION = { session_id: 9001, project_id: 75, dive: '77', line: '940', type: 'Invert' };
const MODELS = { 244: 'CAMPA-three-species', 247: 'CAMPA-generic-starfish' };

let nextId = 1;
/** A running piece of the line: frames from `start`, `done` of its 7,500 so far. */
function piece(model, start, done) {
  return {
    id: nextId++, kind: 'inference', state: 'leased', batch_id: `b-${model}`, submission_id: null,
    name: `${MODELS[model]} · CAMPA 2026-B dive 77 line 940`,
    spec: { model: { ml_model_id: model, name: MODELS[model] }, session: { session_id: SESSION.session_id },
      range: { start_frame: start, end_frame: start + 7500 } },
    created_at: new Date(NOW - 3600000).toISOString(), updated_at: new Date(NOW).toISOString(), finished_at: null,
    priority: 0, attempts_made: 1, max_attempts: 3,
    progress_done: done, progress_total: 7500, progress_unit: 'frames',
    last_heartbeat_at: new Date(NOW - 20000).toISOString(), worker_name: 'ABYSS', worker_id: 3,
  };
}

// Three-species just started on all five; starfish about half way on all five.
const RUNNING = [0, 7500, 15000, 22500, 30000].flatMap((start, i) => [
  piece(244, start, [375, 450, 975, 1350, 2700][i]),
  piece(247, start, [3600, 3750, 3750, 4650, 5625][i]),
]);

const run = (model) => ({
  key: `75:${model}`, kind: 'inference', is_run: true, project_id: 75, survey: 'CAMPA 2026-B', ml_model_id: model,
  model: MODELS[model], state: 'running', pieces: 700,
  states: { queued: 260, leased: 5, succeeded: 435, failed: 0, cancelled: 0, interrupted: 0, expired: 0 },
  frames_total: 4800000, frames_done: 3000000, frames_left: 1800000,
  created_at: new Date(NOW - 86400000).toISOString(), started_at: new Date(NOW - 86400000).toISOString(),
  finished_at: null, last_activity_at: new Date(NOW).toISOString(), running_on: ['ABYSS'], pace: null,
  dives: { total: 28, done: 17, running: 1, queued: 10, failed: 0, cancelled: 0 },
  lines: { total: 140, done: 90, running: 1, queued: 49, failed: 0, cancelled: 0 },
  job: RUNNING.find((one) => one.spec.model.ml_model_id === model),
});

const ANSWERS = {
  listRuns: async ({ active } = {}) => {
    const runs = active === false ? [] : [run(244), run(247)];
    return {
      runs, total: runs.length, active_total: 2, finished_total: 0, limit: 50, offset: 0,
      places: { waiting: { surveys: 2, dives: 72, lines: 369, pieces: 2750 }, running: { surveys: 1, dives: 1, lines: 1, pieces: 10 } },
    };
  },
  runPart: async () => ({ run: run(244), dives: [] }),
  listJobs: async ({ state } = {}) => {
    const jobs = !state || state === 'leased' ? RUNNING : [];
    return { jobs, total: jobs.length, limit: 100, offset: 0 };
  },
  listSessions: async () => [SESSION],
};

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const words = (el) => [...el.children].map(text).filter(Boolean).join(' ');

test('ten pieces of two models on one line read as two rows under their survey', async () => {
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    await settle();
    const now = document.querySelector('[data-running-now]');
    const rows = [...now.querySelectorAll('.lrow')];

    assert.equal(text(now.querySelector('h3')), 'Running now 1 line · 10 sections');
    assert.equal(text(now.querySelector('.nowsurvey')), 'CAMPA 2026-B', 'the survey is named');
    assert.equal(rows.length, 2, 'one row per line and model, not one per piece');

    assert.equal(words(rows[0].querySelector('.l1')), 'Dive 77 · Line 940 CAMPA-generic-starfish');
    assert.equal(words(rows[1].querySelector('.l1')), 'Dive 77 · Line 940 CAMPA-three-species');

    // Each piece a part of one bar, in video order, filled as far as it has got.
    const parts = (row) => [...row.querySelectorAll('.segbar .seg i')].map((i) => i.style.width);
    assert.deepEqual(parts(rows[1]), ['5%', '6%', '13%', '18%', '36%']);
    assert.deepEqual(parts(rows[0]), ['48%', '50%', '50%', '62%', '75%']);

    // The line's share done across its running pieces, the count, and the machine.
    assert.equal(words(rows[1].querySelector('.l2')), '16% 5 sections ABYSS');
    assert.equal(words(rows[0].querySelector('.l2')), '57% 5 sections ABYSS');
    assert.equal(rows[0].getAttribute('href'), '#run=75%3A247&dive=77&line=940', 'a row opens its line');
  } finally {
    close();
  }
});

/* Isaac: "I'm just irritated that there is 2700 queued sections -- maybe if we showed how
   many dives and lines are queued instead." */
test('the cards count dives and lines, with the pieces underneath', async () => {
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    await settle();
    const card = (state) => document.querySelector(`.inference-stats .stat[data-state="${state}"]`);
    const read = (state) => [card(state).querySelector('.stat-lab'), card(state).querySelector('.stat-num'), card(state).querySelector('.stat-sub')].map(text);

    assert.deepEqual(read('queued'), ['Dives waiting', '72', '369 lines2,750 sections']);
    assert.deepEqual(read('running'), ['Lines running', '1', '1 dive10 sections']);
  } finally {
    close();
  }
});
