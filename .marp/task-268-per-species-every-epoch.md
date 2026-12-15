---
task: MarineAppliedResearch/MARP_API#268
repos: [MARP_API, marp-inference-worker]
status: implementing
needs: []
---

## Goal

A training run shows each species' score at every epoch, not only the overall numbers.
The overall mAP is a mean over classes, so a rare species collapsing while the common
ones hold barely moves it: job 17 (CAMPA group 1 from TEST6) lost red gorgonian from 0.76
to 0.35 AP@50 by epoch 8 while its overall curve only sagged, and that was found only by
scoring checkpoints by hand. Isaac asked for per-species numbers every epoch before the
next training run, so that run can be read while it goes.

## Requirements

- **R1** — The worker sends each epoch's per-class validation scores (precision, recall,
  F1, AP50, AP50-95, instance and frame counts) with that epoch's metrics, in the same
  blocks as its end-of-run report. Worker 0.1.29.
- **R2** — MARP stores them as one row per epoch per class per metric family, in a new
  table `epoch_class_metrics`; a replayed event writes nothing twice, and an older worker
  that sends none writes nothing.
- **R3** — `GET /api/v2/training_run/:id/epochs/classes` serves them as flat rows ordered
  by family, class and epoch; a class not scored in an epoch has no row, and nulls stay
  null.
- **R4** — The run panel on the ML Dashboard draws "AP@50 by species" and "Recall by
  species", one line per class, fixed 0-1 axis, a gap where a class was not scored. A run
  with no per-class epochs draws neither card.

## Open assumptions

- [x] **A1 · schema · non-blocking** — A new table rather than an epoch column on `metrics_summary`:
  every reader of `metrics_summary` takes it to mean the end-of-run figures. Follows the
  established per-class row shape.
- [x] **A2 · schema · non-blocking** — Rows keep the model's class name and no species id; species
  resolution stays at the end of the run in `metrics_summary`.
- [x] **A3 · product/UI · non-blocking** — Two charts, AP@50 and recall, because recall is what the review
  workflow prefers to keep high.

## Notes

- Isaac asked for this on 2026-12-07 ("we want per species numbers every epoch"), and
  chose to build it before the next training run.
- The fixed-learning-rate run (TEST6, 1280, AdamW 0.0001, no warm-up) waits for worker
  0.1.29 to be installed.
- `tests/gpu-training-run-record.test.js` could not clean up on a database that had run a
  real training job: it deleted shared `inference_settings` names that the real job's
  attempt still referenced. Its teardown now deletes the attempt first and only the names
  nothing references.
