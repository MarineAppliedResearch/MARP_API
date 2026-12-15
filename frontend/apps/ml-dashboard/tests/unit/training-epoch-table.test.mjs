/**
 * A training run's epochs: held-out beside eval, the suggested one marked, any recorded
 * one registrable as a model (MARP_API#391).
 *
 * The worker now scores every epoch on the held-out dive-lines and records every epoch's
 * weights. The panel shows each epoch's eval and held-out scores side by side, marks the
 * epoch the API suggests, and offers Register on each epoch whose weights are recorded --
 * through the same registration the end-of-run weights take.
 *
 * The rows are the shapes `GET /training_run/:id/epochs` and
 * `GET /training_run/:id/epochs/weights` serve.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

/** A running training job, the shape the Training table reads. */
const job = {
  id: 21901,
  kind: 'training',
  name: 'Train run 21901',
  spec: {
    model: { ml_model_id: 7, name: 'rockfish5-2026-10-20' },
    dataset: { dataset_id: 41, name: 'CAMPA group 1' },
  },
  state: 'succeeded',
  priority: 0,
  attempts_made: 1,
  max_attempts: 3,
  created_at: '2026-12-15T09:00:00.000Z',
  updated_at: '2026-12-15T11:00:00.000Z',
  progress_done: null,
  progress_total: null,
};

const run = {
  id: 303, job_id: 21901, model_id: 7, dataset_id: 41, total_epochs: 3, batch_size: 16,
  learning_rate: 0.001, optimizer: 'Adam', compute_device: 'RTX 4090',
  start_time: '2026-12-15T09:00:00.000Z', end_time: '2026-12-15T11:00:00.000Z', created_at: '2026-12-15T09:00:00.000Z',
};

/** An epoch; `test` holds the held-out figures, absent for a worker that did not score them. */
const epoch = (number, map50, map5095, test = {}) => ({
  id: 600 + number, training_run_id: 303, epoch_number: number,
  box_loss: 1.2, cls_loss: 1.1, dfl_loss: 1.0, train_box_loss: null, train_cls_loss: null, train_dfl_loss: null,
  precision: 0.8, recall: 0.7, map50, map5095,
  test_precision: test.precision ?? null, test_recall: test.recall ?? null,
  test_map50: test.map50 ?? null, test_map5095: test.map5095 ?? null,
  duration_seconds: 42, start_offset_s: null, end_offset_s: null,
});

const EPOCHS = [
  epoch(1, 0.5, 0.30, { precision: 0.41, recall: 0.32, map50: 0.211, map5095: 0.102 }),
  epoch(2, 0.6, 0.40, { precision: 0.45, recall: 0.36, map50: 0.333, map5095: 0.144 }),
  epoch(3, 0.9, 0.35, { precision: 0.47, recall: 0.38, map50: 0.444, map5095: 0.155 }),
];

/** Epoch 1 rotated out; epoch 2 suggested and not registered; epoch 3 registered. */
const WEIGHTS = {
  suggested_epoch: 2,
  epochs: [
    { epoch_number: 2, sha256: 'b'.repeat(64), bytes: 40, recorded_at: '2026-12-15T10:00:00.000Z', model: null },
    { epoch_number: 3, sha256: 'c'.repeat(64), bytes: 40, recorded_at: '2026-12-15T10:30:00.000Z', model: { id: 512, name: 'CAMPA-group-1-2026-12-15-epoch-3' } },
  ],
};

const answers = (epochs, weights, registered = []) => ({
  listJobs: async () => ({ jobs: [job], total: 1, limit: 500, offset: 0 }),
  listModels: async () => [{ id: 7, name: 'rockfish5', model_type: 'detection', status: 'trained', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z' }],
  listDatasets: async () => [{ id: 41, name: 'CAMPA group 1', status: 'ready' }],
  listSessions: async () => [],
  listTrainingRuns: async () => [run],
  trainingRunEpochs: async () => epochs,
  trainingRunEpochWeights: async () => weights(),
  registerTrainingEpoch: async (runId, number) => {
    registered.push([runId, number]);
    return { model: { id: 513, name: 'CAMPA-group-1-2026-12-15-epoch-2' }, existing: false };
  },
  trainingRunSamples: async () => ({ matched: 0, returned: 0, strided: false, samples: [] }),
  trainingRunMetrics: async () => ({ metrics: [], confusion_matrices: [] }),
  trainingRunCurves: async () => [],
  trainingRunArtifacts: async () => [],
});

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); };

/** Open the job's row and let its detail fill. */
async function open(screen) {
  const head = screen.document.querySelector('.training-table tbody tr[data-job="21901"]');

  head.querySelector('.exbtn').click();
  await settle();

  return head.nextElementSibling;
}

/** The epochs table's cells for one epoch, keyed by column header. */
function rowOf(detail, number) {
  const table = detail.querySelector('.epoch-table table');
  const headers = [...table.querySelectorAll('thead th')].map((h) => h.textContent);
  const body = [...table.querySelectorAll('tbody tr')]
    .find((tr) => tr.querySelector('th').textContent.trim().startsWith(String(number)));

  return body ? { tr: body, ...Object.fromEntries(headers.map((h, i) => [h, body.children[i]])) } : null;
}

test('#391: each epoch shows its held-out score beside its eval score, each named', async (t) => {
  const screen = await drawScreen('training.html', answers(EPOCHS, () => WEIGHTS));
  t.after(screen.close);

  const detail = await open(screen);
  const second = rowOf(detail, 2);

  assert.equal(second['Eval mAP@50'].textContent.trim(), '0.600');
  assert.equal(second['Held-out mAP@50'].textContent.trim(), '0.333');
  assert.equal(second['Eval mAP@50–95'].textContent.trim(), '0.400');
  assert.equal(second['Held-out mAP@50–95'].textContent.trim(), '0.144');
  assert.match(second['Held-out mAP@50'].getAttribute('title'), /held-out dive-lines/);
  assert.equal(detail.querySelectorAll('.epoch-table tbody tr').length, 3);
});

test('#391: the suggested epoch is marked, and only that one', async (t) => {
  const screen = await drawScreen('training.html', answers(EPOCHS, () => WEIGHTS));
  t.after(screen.close);

  const detail = await open(screen);

  // Epoch 3 has the best eval mAP@50 and the best held-out score; the API suggested 2.
  assert.ok(rowOf(detail, 2).tr.hasAttribute('data-suggested'));
  assert.match(rowOf(detail, 2).Epoch.textContent, /Suggested/);
  assert.equal(detail.querySelectorAll('.epoch-table [data-suggested]').length, 1);
  assert.match(detail.querySelector('.epoch-table header').textContent, /epoch 2 suggested/);
});

test('#391: a recorded epoch offers Register, a registered one links its model, a rotated one has nothing', async (t) => {
  const registered = [];
  let weights = WEIGHTS;
  const screen = await drawScreen('training.html', answers(EPOCHS, () => weights, registered));
  t.after(screen.close);

  const detail = await open(screen);

  assert.ok(rowOf(detail, 1).Weights.querySelector('.dash'), 'rotated out: a dash, no button');
  assert.equal(rowOf(detail, 3).Weights.querySelector('a').getAttribute('href'), './models.html?model=512');

  // The panel of a run redraws itself on a poll; the button must survive that and act once.
  await detail.redraw();
  await detail.redraw();

  const button = rowOf(detail, 2).Weights.querySelector('button[data-register-epoch]');
  assert.ok(button);

  // Once registered, the redraw shows the model where the button was.
  weights = {
    ...WEIGHTS,
    epochs: WEIGHTS.epochs.map((one) => (one.epoch_number === 2
      ? { ...one, model: { id: 513, name: 'CAMPA-group-1-2026-12-15-epoch-2' } } : one)),
  };
  button.click();
  await settle();

  assert.deepEqual(registered, [[303, 2]], 'one call, for this run and epoch, after the panel has redrawn');
  assert.equal(rowOf(detail, 2).Weights.querySelector('a').getAttribute('href'), './models.html?model=513');
});

test('#391: a run with no held-out scores says "not scored", and one with no recorded weights has no Weights column', async (t) => {
  const plain = EPOCHS.map((one) => ({ ...one, test_precision: null, test_recall: null, test_map50: null, test_map5095: null }));
  const screen = await drawScreen('training.html', answers(plain, () => ({ suggested_epoch: 3, epochs: [] })));
  t.after(screen.close);

  const detail = await open(screen);

  assert.equal(rowOf(detail, 1)['Held-out mAP@50'].textContent.trim(), 'not scored');
  assert.ok(![...detail.querySelectorAll('.epoch-table thead th')].some((th) => th.textContent === 'Weights'));
  assert.equal(detail.querySelectorAll('[data-register-epoch]').length, 0);
});

test('#391: the per-epoch files stay out of the training output gallery', async (t) => {
  const files = [
    { name: 'epoch_weights', url: '/x/1', sha256: 'b'.repeat(64), bytes: 40, content_type: 'application/octet-stream' },
    { name: 'resume', url: '/x/2', sha256: 'd'.repeat(64), bytes: 40, content_type: 'application/octet-stream' },
    { name: 'results', url: '/x/3', sha256: 'e'.repeat(64), bytes: 40, content_type: 'text/csv' },
  ];
  const screen = await drawScreen('training.html', { ...answers(EPOCHS, () => WEIGHTS), trainingRunArtifacts: async () => files });
  t.after(screen.close);

  const detail = await open(screen);
  const gallery = [...detail.querySelectorAll('.evaluation-card')]
    .find((card) => /Training output/.test(card.querySelector('h5')?.textContent || ''));

  assert.match(gallery.textContent, /1 file this run produced/);
  assert.doesNotMatch(gallery.textContent, /epoch_weights|resume/);
});
