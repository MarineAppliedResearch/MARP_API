---
task: MarineAppliedResearch/MARP_API#268
repos: [MARP_API, marp-inference-worker]
status: implementing
needs: []
---

## Goal

Every detection training run is judged on dives no model has ever trained on, and the
ML Dashboard shows that score, per species, at the end of the run. Today validation and
test share dives with training, the model is chosen and reported on the same split, and
the test split is built but never scored -- so the numbers on the dashboard overstate how
well a model will do on a new dive, and cannot tell a better run from a worse one.

Step 1 of the training-quality plan agreed on 2026-12-09 (more boxed tracks and short
comparison runs come after it, and are judged with it).

## Requirements

- **R1** -- MARP keeps a permanent list of held-out dive-lines. A detection build never puts an
  observation from a held-out line into `train` or `eval`; it puts all of them in `test`.
- **R2** -- A detection build splits the remaining data by whole dive, never inside one:
  every observation of a dive lands in the same split.
- **R3** -- `balance_classes` adds frames to `train` only. `eval` and `test` keep the
  natural species mix, one sampling per track as requested.
- **R4** -- At the end of a training run the worker scores the registered weights on the
  `test` split, overall and per species, and reports it as its own result, separate from
  validation.
- **R5** -- The ML Dashboard shows the held-out-dive score beside the validation score for
  a training run, overall and per species, labelled so the two cannot be confused.
- **R6** -- A build whose selection has no observations from a held-out dive says so,
  rather than producing an empty `test` that reads as a score of nothing.

## Open assumptions

- [x] **A1 · scientific/data-meaning · blocking** — What one held-out unit is. **Answered by Isaac 2026-12-09: each line separately** -- every dive-line (dive 9 line 860 and dive 9 line 1140 are two units) can go to its own split. Because dive and line numbers repeat across years in `CAMPA 2025 ML Annotations`, a line is identified by project + year of its video + dive number + line; every session and video of that line moves together.
- [x] **A2 · database/schema · blocking** — Where the held-out list lives. **Answered by Isaac 2026-12-09: a small database table.** Recommended: a small
  table, one row per held-out dive (project, year, dive number, when and why), written by a
  migration with the first list, so every build and every machine use the same dives.
- [ ] **A3 · product/UI · non-blocking** — Which dive-lines are held out. Recommended: chosen once so every species of the
  current CAMPA group 1 is present and they hold roughly 15-20% of its approved tracks;
  listed in the PR for review; changeable only by a new migration.
- [ ] **A4 · behavioural · non-blocking** — `eval` is chosen by whole dive-line from the lines that are not held out,
  at the requested share; with ~16 dive-lines it will be coarse.
- [ ] **A5 · behavioural · non-blocking** — The worker scores `best.pt` (the file MARP registers) on `test` at the
  build's image size, with the same per-species blocks the per-epoch report sends.
- [ ] **A6 · cross-repository · non-blocking** — New worker result field for the test score; an older worker
  simply sends none and the dashboard says "not scored".

## Out of scope

More boxed tracks, comparison runs, augmentation settings, background frames, track-level
scoring.

- [ ] **A7 · cross-repository · non-blocking** — How the test score travels. A second
  `final_metrics` artifact would collapse into the validation one (the worker keys
  published artifacts by role, `job_process.py:261`; MARP ingests the first
  `final_metrics` artifact only, `training-metrics.service.js:77-79`). Decided: a new
  artifact role `final_metrics_test`, the same report shape with `split: 'test'`; MARP
  ingests it beside `final_metrics`, stored per `(training_run_id, dataset_split)`. An older
  worker sends none. A run stopped early is not ingested today, test or val; unchanged here.
- [ ] **A8 · behavioural · non-blocking** — What `test` holds when a build also asks for
  test. Decided in implementation (the coordinator delegated how R1/R2 meet `subsets`):
  `test` holds the held-out dive-lines and nothing else, so every run is scored on the same
  dives. A held-out line goes to `test` whatever its subset asked; other lines asked for
  `test` (a subset's `split: 'test'` or a `test` share) go to validation, which keeps "do
  not train on these", and the dataset's `notes` say so. Alternative: honour test requests
  on other lines too, which makes the test score differ from build to build.
- [ ] **A9 · behavioural · non-blocking** — Two dive-lines cut from one video (dive 11
  lines 1270 and 2070 share `20240731_183051 Fwd.mp4`) move together, since every video of
  a line moves with it (A1). The first held-out list holds both. An observation with no
  session is grouped by its video.
- [x] **A10 · behavioural · decided by the coordinator 2026-12-09** — How validation lines
  are chosen. Rarest-first frame balancing over a dozen lines sent two small lines to eval
  on the real group-1 selection and left four of seven species without validation. Now:
  eval is still whole dive-lines, chosen from the lines not held out so that every species
  on at least two of those lines gets some eval tracks, aiming at the requested eval share
  of each species' tracks (default 20%), never taking a species' last training line. A
  species on only one line (423, on 2024 dive 10 line 1220) gets none, and the build notes
  and the estimate name each such species ("No validation tracks: Fragile pink urchin, all
  on one line."). Deterministic. Test stays the held-out lines only. The build flow shows
  the held-out lines and these notes before a build is started.
