---
task: MarineAppliedResearch/MARP_API#379
repos: [MARP_API]
status: implementing
needs: []
---

# Remove model rows with no weights, and fix video pictures over https

Issue: MarineAppliedResearch/MARP_API#379 · Branch: `379-model-rows-and-video-pictures` from `develop`

## Goal

After restoring production into the development database: only models MARP can run appear,
and the Inference screen's video pictures load at MARP's https address.

## Decisions

- **2026-12-07** (Isaac) — A model with no weights should not be in the database. Removed by
  migration, archived in `legacy_model_archive` so the migration can be undone.
- **2026-12-07** — Video pictures go through the `/jellyfin/...` pass-through MARP already
  serves for the video player, so they are same-origin.

## Open assumptions

None.

## Requirements

- **R1** — Every `ml_models` row with no `artifact_sha256` is removed with its species rows,
  training runs, epochs, summaries and curves; each is archived first, and `down` restores it.
- **R2** — No model an observation points at is ever removed.
- **R3** — `GET /api/v2/jellyfin/items/:id/images/:imageType` redirects to a same-origin path
  under `/jellyfin`.

## Status

- **Gate:** implementing
- **Notes:** R1 run up, down and up on the development database (production copy): 65 models
  to 2, everything restored exactly on `down`. R3 covered by `tests/jellyfin.test.js`.
