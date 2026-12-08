---
task: MarineAppliedResearch/MARP_API#381
repos: [MARP_API]
status: implementing
needs: []
---

# Promote the R-reviewed training data as Legacy Review

Issue: MarineAppliedResearch/MARP_API#381 · Branch: `381-legacy-review-promotions` from `develop`

## Goal

The observations biologists marked `R` in the note count as approved for training, so a
dataset can be built from them.

## Decisions

- **2026-12-07** (Isaac) — "the R notes are already decided, just put them in as Legacy
  Review." A `Legacy Review` account (no login) is the reviewer of record.
- Same rules as the earlier R migration: training only, the note is kept, an existing
  decision wins, exactly `R` (not `r`).

## Open assumptions

None.

## Requirements

- **R1** — Every observation whose note is exactly `R` and has no training decision gets a
  `promoted` training decision by `Legacy Review`, in the log and the current view.
- **R2** — Observations that already have a training decision are left alone.
- **R3** — `down` removes exactly what `up` wrote, and the account if nothing else uses it.

- **R4** — Observations older GUI builds saved under a Jellyfin item id are renamed to the
  video's file name, in the spelling their session already uses, by a re-runnable script
  (`scripts/name-videos-by-file.js`). `video_source_renames` keeps the old values; `--undo`
  restores them. Isaac, 2026-12-07: "we don't want to run things by jellyfin id, because
  those ids change." Production needs the script run by hand when promoted.

## Verification

On the development database (2026-12-07 production backup): up promoted 4,274; down
returned promoted to 0 and removed the account; up again promoted 4,274.

Rename on the development database: 13,156 observations renamed (190 ids named by Jellyfin,
3 vanished ids by their session's only video, 3 ids left as they are). `--undo` restored
every row exactly (whole-table digest matched), and re-applying gave the same result.
