---
task: MarineAppliedResearch/MARP_API#384
repos: [MARP_API]
status: implementing
needs: []
---

## Goal

The ML Dashboard shows the learning rate and optimizer a training run actually used. Today
both are blank on every recent run, although the worker reports them.

## What was found

- `openTrainingRun` creates the `training_runs` row at the first metric event (#295) and
  copies `resolved` `lr0`/`optimizer` from `gpu_attempt_settings` only at that moment.
  `recordAttemptSettings` never touches `training_runs`.
- On the development database the worker's resolved report has a *lower* `seq` than the
  first metric (e.g. attempt 248: settings at seq 11, first metric at seq 12), yet the run
  row was created 13 ms before the settings rows (`created_at` 19:56:03.948 against
  `recorded_at` 19:56:03.961, each `NOW()` of its own transaction). So the two arrive in
  separate event batches and the metric's batch is committed first. Order cannot be relied
  on; the fix has to work either way round.
- `appendEvents` locks the attempt row `FOR UPDATE`, so two batches for one attempt are
  serialised: whichever commits second sees the other's rows. Writing from the settings
  side is therefore enough, with no race.
- Every training run in the development database has both columns null while each attempt
  has `lr0 = 0.0001` and `optimizer = AdamW` recorded as `resolved`.

## Requirements

- **R1** — When an attempt's resolved `lr0` or `optimizer` is recorded and its job already
  has a training run, the run's `learning_rate` / `optimizer` are filled from it.
- **R2** — Only `source = 'resolved'` values reach those columns, never the requested ones
  (unchanged rule).
- **R3** — The existing order (settings first, then the run opens) still carries them.
- **R4** — No backfill of existing runs.

## Open assumptions

- [ ] **A1 · behavioural · non-blocking** — A later attempt of the same job (a retry or a
  resume; there is one run per job) reports resolved values when the run already has them.
  **Recommended: fill only an empty column, never overwrite.** In practice the values are
  identical across attempts (same data, same settings, and a resume rebuilds the optimizer
  from the checkpoint's own arguments), and each attempt's own values stay in
  `gpu_attempt_settings`. Overwriting with the latest would be the other reasonable answer.
- [ ] **A2 · behavioural · non-blocking** — `compute_device` and `train_script_commit`
  are also copied only when the run opens. They come in the worker's *first* settings
  report, sent before the model is loaded, and every run in the development database has
  `compute_device` set, so they are left as they are. Say if they should follow the same
  path.

## Decisions

- **2026-12-09** — Written from `recordAttemptSettings`, in the same transaction, after the
  settings rows: one `UPDATE` of the job's run using `COALESCE`, reading back the stored
  resolved rows rather than the report, so the stored merge rule is what decides.

## Plan

1. Test: metrics first, settings second, run carries the rate and optimizer. Red first.
2. Fill from `recordAttemptSettings`.
3. `npx jest tests/gpu-training-run-record.test.js`, then `npm run test:gpu` once.

## Acceptance criteria

- The new test fails on the current code and passes after.
- The existing settings-first test still passes.

## Test plan

`tests/gpu-training-run-record.test.js`, new test *a run opened before the resolved settings
arrive still gets them* (R1, R3 via the existing test, R2 by sending a requested value the
column must not take). Then the `gpu` group once.

## Status

- **Gate:** verifying
- **Notes:** no assumption is blocking. The new test failed before the fix
  (`Expected: "AdamW"`, `Received: null`) and passes after; all 17 tests in the file and
  all 466 in `npm run test:gpu` pass. The corpus guard fails 12 files in the group, every
  one on rows the live training (job 467) and the live API's thumbnail work wrote to the
  same database while the suite ran -- none on rows a test created.
