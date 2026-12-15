/**
 * A training run shows its held-out-dive score beside its validation score.
 *
 * Validation and test shared dives with training, so the validation number said how well
 * a model did on dives it had seen. Every run is now also scored on held-out dive-lines no
 * training run ever uses (#268 Step 1), and the worker reports that as its own `test`
 * report. The panel has to show the two side by side, overall and per species, named so
 * neither can be read as the other -- and say "not scored" when a run has none, which is
 * every run from an older worker.
 *
 * The rows are the shape `GET /training_run/:id/metrics` serves: one per class per split,
 * `dataset_split` saying which.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

/** A finished training job, the shape the Training table reads. */
const job = {
  id: 21779,
  kind: 'training',
  name: 'Train run 21779',
  spec: {
    model: { ml_model_id: 7, name: 'rockfish5-2026-10-20' },
    dataset: { dataset_id: 41, name: 'CAMPA group 1' },
  },
  state: 'succeeded',
  priority: 0,
  attempts_made: 1,
  max_attempts: 3,
  created_at: '2026-12-09T09:00:00.000Z',
  updated_at: '2026-12-09T11:00:00.000Z',
  progress_done: null,
  progress_total: null,
};

/** Its run. */
const run = {
  id: 202,
  job_id: 21779,
  model_id: 7,
  dataset_id: 41,
  total_epochs: 1,
  batch_size: 16,
  learning_rate: 0.001,
  optimizer: 'Adam',
  compute_device: 'RTX 4090',
  start_time: '2026-12-09T09:00:00.000Z',
  end_time: '2026-12-09T11:00:00.000Z',
  created_at: '2026-12-09T09:00:00.000Z',
};

/** One epoch, so the run has history to draw. */
const epoch = {
  id: 501, training_run_id: 202, epoch_number: 1,
  box_loss: 1.2, cls_loss: 1.1, dfl_loss: 1.0,
  train_box_loss: null, train_cls_loss: null, train_dfl_loss: null,
  precision: 0.8, recall: 0.7, map50: 0.79, map5095: 0.5,
  duration_seconds: 42, start_offset_s: null, end_offset_s: null,
};

/** A metrics row for one split; `name` null is the aggregate. */
const row = (split, name, map50, extra = {}) => ({
  species_id: name ? 1 : null, class_name: name, metric_family: 'box', dataset_split: split,
  precision: 0.5, recall: 0.5, f1_score: 0.5, map50, map5095: 0.3, support: null, image_count: null, ...extra,
});

/** The validation report: two species and the aggregate. */
const VALIDATION = [
  row('val', 'Red sea urchin', 0.8),
  row('val', 'Red gorgonian', 0.6),
  row('val', null, 0.79),
];

/** The held-out report: one species was on the held-out dives, the other was not. */
const HELD_OUT = [
  row('test', 'Red sea urchin', 0.43, { support: 12 }),
  row('test', null, 0.41),
];

const answers = (metrics, matrices = []) => ({
  listJobs: async () => ({ jobs: [job], total: 1, limit: 500, offset: 0 }),
  listModels: async () => [{ id: 7, name: 'rockfish5', model_type: 'detection', status: 'trained', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z' }],
  listDatasets: async () => [{ id: 41, name: 'CAMPA group 1', status: 'ready' }],
  listSessions: async () => [],
  listTrainingRuns: async () => [run],
  trainingRunEpochs: async () => [epoch],
  trainingRunSamples: async () => ({ matched: 0, returned: 0, strided: false, samples: [] }),
  trainingRunMetrics: async () => ({ metrics, confusion_matrices: matrices }),
  trainingRunCurves: async () => [],
  trainingRunArtifacts: async () => [],
});

/** Open the job's row and let its detail fill. */
async function open(screen) {
  const head = screen.document.querySelector('.training-table tbody tr[data-job="21779"]');

  head.querySelector('.exbtn').click();

  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

  return head.nextElementSibling;
}

/** A headline tile by its label. */
const tile = (detail, label) => [...detail.querySelectorAll('.jobmetric')]
  .find((one) => one.querySelector('span')?.textContent === label);

/** The per-class table's cells for one class, keyed by column header. */
function cellsOf(detail, name) {
  const headers = [...detail.querySelectorAll('.class-metrics thead th')].map((h) => h.textContent);
  const body = [...detail.querySelectorAll('.class-metrics tbody tr')]
    .find((tr) => tr.querySelector('th').textContent.trim() === name);

  return body ? Object.fromEntries(headers.map((h, i) => [h, body.children[i]])) : null;
}

test('R5: the held-out score sits beside validation, overall and per species, each named', async (t) => {
  const screen = await drawScreen('training.html', answers([...VALIDATION, ...HELD_OUT]));

  t.after(screen.close);

  const detail = await open(screen);

  // Overall: the validation headline says it is validation, and the held-out tile is beside it.
  assert.match(tile(detail, 'Best mAP@50').textContent, /validation/);
  assert.match(tile(detail, 'Held-out dives mAP@50').querySelector('b').textContent, /^0\.410$/);

  // Per species: one row per class, not one per class per split.
  assert.equal(detail.querySelectorAll('.class-metrics tbody tr').length, 2);

  const urchin = cellsOf(detail, 'Red sea urchin');

  assert.equal(urchin['Validation AP@50'].textContent.trim(), '0.800', 'validation keeps its own number');
  assert.equal(urchin['Held-out dives AP@50'].textContent.trim(), '0.430');
  assert.match(urchin['Held-out dives AP@50'].getAttribute('title'), /over 12 labelled instances/);

  // A species with nothing on the held-out dives is a dash, not a zero.
  assert.ok(cellsOf(detail, 'Red gorgonian')['Held-out dives AP@50'].querySelector('.dash'));

  // And the aggregate row carries both.
  const foot = detail.querySelector('.class-metrics tfoot tr');

  assert.match(foot.textContent, /0\.790/);
  assert.match(foot.textContent, /0\.410/);
});

test('R5: a run with no held-out report says "not scored" rather than a number or a blank', async (t) => {
  const screen = await drawScreen('training.html', answers(VALIDATION));

  t.after(screen.close);

  const detail = await open(screen);

  assert.match(tile(detail, 'Held-out dives mAP@50').textContent, /not scored/);
  assert.equal(cellsOf(detail, 'Red sea urchin')['Held-out dives AP@50'].textContent.trim(), 'not scored');
  assert.match(detail.querySelector('.class-metrics tfoot tr').textContent, /not scored/);
});

test('the confusion matrix stays the validation one when a held-out matrix arrives too', async (t) => {
  const matrix = (split) => ({
    dataset_split: split, orientation: 'rows_true_cols_predicted',
    labels: ['Red sea urchin', 'background'], rows: [[5, 1], [2, 0]],
  });
  // `/metrics` orders by split name, so test arrives first.
  const screen = await drawScreen('training.html', answers([...VALIDATION, ...HELD_OUT], [matrix('test'), matrix('val')]));

  t.after(screen.close);

  const detail = await open(screen);
  const card = [...detail.querySelectorAll('.evaluation-card')]
    .find((one) => /Confusion matrix/.test(one.querySelector('h5')?.textContent || ''));

  assert.match(card.textContent, /val split/);
  assert.doesNotMatch(card.textContent, /test split/);
});
