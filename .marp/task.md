---
task: MarineAppliedResearch/MARP_API#405
repos: [MARP_API]
status: design
needs: []
---

## Goal

A biologist can do positional processing inside MARP. On a positional processing dashboard
they upload a cruise's raw ROV files and are guided through the steps that today are done
with the standalone Python scripts (`PositionalProcessingScript` 5.8), ArcMap and Access:
reading the files, fixing what was recorded wrong, processing, cleaning tracking errors on
MARP's own dive map, and checking the result. Every step is recorded (what ran, with which
settings, which corrections and cleaning decisions, who and why), so when a step later turns
out to be wrong it can be fixed and everything after it is recalculated, and the
observations placed on the track move with it.

Beagle is the only vehicle built now. The client deliverable (positions with habitat per
second, usable area, subunits and site details) comes later and is not part of this task.

## Requirements

- **R1** — A positional processing dashboard, per project, takes a biologist through the
  steps in order: upload, map columns, corrections, check the dive/line/stop tables,
  process, clean on the map, QA/QC checks, done. Each step shows what it needs and whether
  it is complete.
- **R1a** — The dashboard explains itself. A tutorial mode gives interactive instructions: it shows a
  biologist what to do next on each step and where on the page to do it, for someone with no AI and
  no manual to hand.
- **R2** — Upload accepts a cruise's Beagle files: OSD (one per day, so a dive can span two),
  SM (one per dive) and Hypack raw. Each file's name and SHA-256 are recorded.
- **R3** — Uploaded files are kept in rotating storage holding the last few cruises (a
  setting on the admin dashboard) and backed up to Cloudfish, through one storage interface that can later point at
  a MARP file server. If a redo needs files that have rotated out, MARP asks for them.
- **R4** — Reading the files is a step of its own: the readings are stored in the database
  exactly as recorded, each pointing at its file. Redoing any later step works from the
  stored readings and never needs the files; only redoing the read itself does.
- **R5** — Inputs are set up per vehicle, so another ROV can be added later without changing
  the processing. Screen-width constants belong to a vehicle version with the date it took
  effect (Beagle: 0.85 / 0.51 until July 2024, 1.18 / 0.71 since).
- **R6** — A person maps the columns of each file layout (which field is time, X, Y, depth,
  heading, temperature...), and the mapping is recorded. Layouts differ between cruises and
  even between dives. CTD fields (conductivity, TDS, salinity, specific gravity, DO, O2
  saturation) are optional; the mapping says which field is temperature.
  The starting mapping is the cruise's 5.8 header config file (`OSD_HEADER_CONFIG.txt`,
  `SM_HEADER_CONFIG.txt`) when there is one, otherwise 5.8's own; the biologist changes it from there.
- **R7** — Each dive's position and sensor readings come from SM and OSD. When either was not
  recorded, they are rebuilt from the Hypack raw files (ROV fixes, `POS 1`, and the OSD
  sentences, `MSG 2 $PDOEC`). The source used for each dive is recorded.
- **R8** — Corrections to raw data (for example a dive's clock an hour off) are recorded
  against a file or dive with who, when and why. The stored readings are never altered; the
  correction is applied when processing runs.
- **R9** — The dive, line and stop/pull/off tables are MARP's own dives, transects and
  transect segments. Processing reads its crop windows and labels from them.
- **R9a** — The dashboard takes a new cruise's dive, line and stop/pull/off tables both ways:
  pasted or uploaded as CSV (columns matched loosely, so the biologists' existing CSVs and exports
  of the old Line TCs tables go in as they are; times as date and time, or as 5.8's Sec), and
  typed or edited row by row on the page. CSV is expected during the move to MARP, typing after.
- **R10** — Processing follows the 5.8 main run, per dive: seconds since 2000-01-01; repeated
  seconds dropped, first kept; cropped to the dive's window; missing seconds filled by linear
  interpolation (heading across the 0/360 wrap), whatever the gap's length; distance moved
  per second; seconds that jump more than 3 m, or do not move, removed (a dive's first second
  kept); cropped and filled again; X/Y smoothed with a 21-point centred running average using
  5.8's edge handling; lines and stops/pulls labelled; OSD readings joined by second; UTM
  converted to latitude/longitude in the cruise's zone. It does not reproduce 5.8's
  whole-cruise outlier defect (index labels repeat across dives).
- **R11** — Cleaning happens on its own dive map: the processed track as per-second points
  pointing in the ROV's heading, coloured by line, with stops, pulls and off-transect
  stretches shown, the raw tracking fixes as a layer that can be switched on, and the video
  reachable at that moment. A person selects seconds as tracking errors -- a box, several boxes,
  single points, or first-to-last -- sees a preview of the straight line that will replace it (its
  length and how far it moves from the original track), and confirms. The decision is
  recorded (who, when, which seconds, optional reason); a line's first and last points cannot
  be removed. Removed seconds are filled with a straight line between the good points on
  either side.
- **R11a** — Cleaning uses two windows that stay in step, so a biologist can put one on each screen,
  as they work now with a database on one and the map on the other: the map, and a table of the
  dive's seconds. A stretch selected in either is highlighted in both.
- **R12** — Changing any step, setting, correction or cleaning decision redoes processing from
  that step on. Only the current output is kept, plus a change record saying what changed,
  who changed it, when and why. Cleaning decisions are replayed on a redo, and a line is
  flagged for another look when an earlier step changed after it was cleaned.
- **R13** — Observations follow the positions automatically: they are linked by project and
  timecode, so a redo moves them without copying positions into observations.
- **R14** — Distance moved, screen widths, screen areas and backsides (forward range under
  0.5 m or over 4 m for more than 6 seconds, with gaps of up to 5 seconds between backsides
  filled) are worked out from the current positions, forward range and the vehicle version's
  constants when asked for, never stored, so they cannot go stale.
- **R15** — The QA/QC checks run automatically and report per line and dive: line and dive
  start/end against their tables; seconds per line against the expected duration; no
  duplicate seconds; no duplicate positions; distance moved under about 2 m per second; no
  zero distance except at the start of a dive or line; bottom-screen width and area below
  mid-screen; depth under 700 m; forward range mostly 1-10 m; dates in range; line lengths.
- **R16** — The result is the dive's per-second positions in `position_samples`, which the
  dive map and observations already use, each row pointing at the run that produced it.
- **R17** — Checked against PositionalProcessingScript 5.8 on the test survey (CAMPA 2025), by a
  check script that is checked in and reads the private data from paths it is given: (a) given
  5.8's original outlier rule, MARP's track matches 5.8's own output on the same raw files on at
  least 99.9% of seconds to the millimetre; (b) with the agreed rule, its per-line distance from
  the delivered positions is no worse than 5.8's own, from the same source.
- **R18** — The survey data never reaches GitHub: no raw files, exports or cuts of them in a
  commit, fixture, release or issue. Tests use made-up data. Nothing reports to an outside
  server (5.8 posts the computer name, username and folder on every run).

## Open assumptions

- [x] **A1 · destructive · blocking** — answered 2026-12-21: projects already processed
  (with imported positions, such as CAMPA 2025) are not processed again. The test survey is
  only there to compare before and after, so the R17 check never writes over its imported
  positions; it runs on this machine against a disposable copy.
- [x] **A2 · security/permissions · blocking** — answered 2026-12-21: any signed-in biologist
  may run positional processing and clean. Permissions by project come from a separate issue.
- [x] **A3 · scientific or data-meaning · blocking** — answered 2026-12-21: Beagle's timecode is
  UTC; no per-cruise time base setting.
- [x] **A4 · architectural · blocking** — answered 2026-12-21: the processing runs in MARP_API;
  the GPU worker has nothing to do with it.
- [x] **A5 · behavioural · blocking** — answered 2026-12-21: where the manual and 5.8 disagree,
  5.8 is what is used; the manual is out of date. ArcMap and Access are not used.
- [x] **A6 · behavioural · blocking** — answered 2026-12-21: on a redo, only the current output
  is kept, plus a record of what changed and why.
- [x] **A7 · behavioural · blocking** — answered 2026-12-21: cleaning decisions are replayed on a
  redo and lines whose earlier steps changed after cleaning are flagged.
- [x] **A8 · database/schema · blocking** — answered 2026-12-21: readings are stored as recorded
  beside the positions table; each processed second points at its readings' run.
- [x] **A9 · environment · blocking** — answered 2026-12-21: raw files kept in rotating storage
  (last few cruises), backed up to Cloudfish; a MARP file server comes later.
- [x] **A10 · scientific or data-meaning · blocking** — answered 2026-12-21: not to the millimetre
  against the delivered data; revised the same day to matching 5.8 itself (R17), after the first
  check showed 5.8's own output meets a 0.5 m per-line median on only about half the lines.
- [x] **A11 · product/UI · blocking** — answered 2026-12-21: the dashboard steps in R1.
- [x] **A12 · product/UI · non-blocking** — answered 2026-12-21: how many cruises the rotating
  storage keeps is a setting on the admin dashboard (3 to start).

- [x] **A13 · scientific or data-meaning · blocking** — answered 2026-12-21: each second is
  measured from the last second kept, and dropped when it is more than 3 m per second elapsed
  since then (or did not move at all); a dive's first second is always kept.

## Decisions

- **2026-12-21** — Beagle only now; inputs set up per vehicle so other ROVs can be added.
- **2026-12-21** — Hypack raw is used only when SM or OSD is missing, not as a routine choice.
- **2026-12-21** — Every project uses the same basic steps.
- **2026-12-21** — Gap filling fills whatever gap it is asked to, as 5.8 does.
- **2026-12-21** — Widths, areas, backsides and distance moved are worked out on request.
- **2026-12-21** — Positional and observation processing stay parallel, linked by project and
  timecode.
- **2026-12-21** — Running 5.8 privately on the test survey: built from SM, median 0.57 m from
  the delivered positions on the dive examined; rebuilt from Hypack raw with 5.8's extractor,
  0.33 m. No second matched exactly and the source and settings used are not known, so the
  tolerance in R17 was chosen over an exact match.
- **2026-12-21** — Three places where 5.8's code does not do what was designed, decided with its
  author: OSD gap filling interpolates heading the long way round across north (the unwrapped
  heading is computed and discarded) -- MARP fills across the wrap; OSD gap filling drops each
  dive's last second (`range(first, last)`) -- MARP keeps it; the outlier step drops the good
  second after a spike, because distance is measured from the spike -- MARP fixes it (how: A13).
  5.8's edge smoothing (3-point average for about the first and last 20 seconds of a dive, the
  first and last seconds unsmoothed) is as designed and is copied.
- **2026-12-21** — First check on the test survey: MARP with 5.8's outlier rule matched 5.8's
  output on 99.9% of 259,647 seconds; with the agreed rule it is closer to the delivered positions
  than 5.8 (SM: 47 of 124 lines within a 0.5 m median against 29 of 126; Hypack raw: 61 of 123
  either way). The 0.5 m median was replaced by R17's match-5.8 check.
- **2026-12-21** — The agreed outlier rule left an aborted, badly tracked test dive with one
  position out of 1,718: its first second was off and nothing later came within the limit of it.
  Re-anchoring added, decided with 5.8's author: five fresh fixes in a row that are rejected against
  the last kept second but agree with each other restart the track.
- **2026-12-21** — MARP must work offline. Every library and reference data a page uses is served
  by MARP (`frontend/shared/vendor`, `frontend/shared/data`), checked by `tests/offline-assets.test.js`.
  Two internet uses are accepted: base-map tiles, which MARP keeps once fetched so a viewed area
  works offline afterwards (that is why the tile cache exists), and the one-time downloads at
  install (base model weights, the GPU worker installer).
- **2026-12-21** — Cleaning, decided with 5.8's author: it is its own map page, opened from the
  Cleaning step, not a mode of the Dive map. The raw tracking fixes (as measured, before jumps
  are removed and before smoothing) are a layer that can be switched on and off under the
  track. A stretch is chosen by drawing a box (Ctrl adds another box), by clicking points (Ctrl
  adds one), or by clicking the first and shift-clicking the last -- a box can catch seconds
  from more than one pass, which is wanted when a tangle has no clear first and last. One
  confirmation is one decision, however many stretches it covers. Confirming processes the dive
  again straight away; undo withdraws the decision and processes it again.
- **2026-12-21** — The video at a moment (R11): nothing links a video to a dive, so the video
  is found by time -- a video whose recorded start plus its length in the video server covers
  the second. It opens in a third window beside the map and the seconds table, follows what is
  selected in either (it can be switched off), and can send the second on screen back to them.
- **2026-12-21** — MARP holds the video server's password. Anyone MARP lets read observations
  may watch the video, so nobody signs in to Jellyfin in a browser: the page asks MARP for a
  session and MARP's proxy signs the requests with the login in `.env`. The real token never
  reaches a browser. This reverses #181's "the reviewer signs in with their own account".

## Plan

1. Schema: uploaded files, stored readings, vehicle versions and constants, column mappings,
   corrections, processing runs and their change record, cleaning decisions; `position_samples`
   rows point at their run.
2. Read-in for Beagle's SM, OSD and Hypack raw, with the column mapping.
3. The processing engine (R10) and the cleaning fill (R11), as plain functions with fast tests
   on made-up data.
4. Derived values on request (R14) and the QA/QC checks (R15).
5. The private tolerance check against the test survey (R17), run on this machine only.
6. API for the dashboard: upload, mapping, corrections, tables, run, cleaning, checks.
7. The dashboard's guided steps (R1).
8. Cleaning mode on the dive map (R11).
9. Rotating storage and the Cloudfish backup (R3).

## Acceptance criteria

- A biologist takes a Beagle cruise from upload to checked positions on the dashboard without
  leaving MARP.
- The test survey processed by MARP meets R17.
- Changing a correction, a setting or a cleaning decision redoes the later steps, records the
  change, and moves that dive's observations.
- No survey data is in the repository.

## Test plan

Written at G3.

## Status

- **Gate:** design
- **Notes:** research done with the scripts' designer; every blocking question answered.
