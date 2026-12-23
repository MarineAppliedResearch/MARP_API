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
  recorded, or is broken, they are rebuilt from the Hypack raw files (ROV fixes, `POS 1`, and the
  OSD sentences, `MSG 2 $PDOEC`). The source is chosen per dive, per stretch of a dive and per
  file, and per reading as well as for the position (heading from the SM log's compass while
  depth stays from OSD, for example); sources can be combined within one dive. Where the source
  changes partway through a dive, any jump at the seam is left as it is and shown, and the
  biologist decides (2026-12-22). The source used for every second is recorded.
- **R8** — Fixing the data is general, not a list of named corrections (2026-12-22). Data
  arrives broken in ways nobody can list in advance, and a biologist who cannot fix something
  in MARP takes the data out, it never comes back, and the provenance is lost. So anything a
  biologist would leave MARP to do, they can do inside MARP, recorded. Fixes are steps on a
  dive, each with who, when and why, applied in order every time the dive is processed; the
  stored readings are never altered. A fix works on any source (SM, OSD, Hypack raw, the
  processed result) and any column, and is one of:
  - **find rows** by a rule on any column, including comparisons with neighbouring readings
    (moved more than N m in a second, unchanged for N seconds, outside a range);
  - **change columns** with a formula that can use other columns, the readings either side, or
    another source at the same second (a clock shift, heading + 30 wrapping at 360);
  - **mark rows bad and fill** them by interpolation, holding the last good value, or smoothing;
  - **choose the source** for a stretch (R7);
  - **edit cells** by hand;
  - **add or delete rows**, including cropping the start or end of a dive;
  - **replace a stretch from a file**, so a stretch rebuilt outside MARP comes back as one step,
    shown against what it replaces.
  A fix that selects rows by a rule finds them again on every run; each run records what every
  fix changed, and warns when a fix catches a different number of rows than the run before
  (2026-12-22). Editing a fix keeps the old version; a run records the versions it used.
  Today's clock correction (a file or dive's time offset) becomes one of these.
- **R8a** — Saved queries for a project, built in a designer like Access's rather than typed
  as SQL (2026-12-22). They are stored as definitions that MARP turns into SQL itself, limited
  to the one project and to a fixed list of functions, so they are safe to run again on every
  reprocess. Three kinds: look-up queries (tables, columns, conditions, sorting, totals per
  line or dive, joins between the project's tables; they change nothing); fix queries (a
  look-up plus one of R8's actions, saved as a step); and checks (a look-up with an
  expectation, such as "no rows", run after every reprocess and reported with R15's).
- **R8b** — A column mapping (R6) can be set for a single file as well as for a cruise, for a
  file whose columns are out of place (a 2014 dive's SM had Y and heading swapped).
- **R9** — The dive, line and stop/pull/off tables are MARP's own dives, transects and
  transect segments. Processing reads its crop windows and labels from them.
- **R9b** — Every row of the dive, line and stop/pull/off tables can carry a reason, and every
  edit to a row keeps who, when and why (2026-12-22). The old Line TCs tables hold many such
  notes: an end time taken from the video, a logbook time judged a mis-writing, a line cut short
  and why.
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
  **Changed 2026-12-22:** readings keep their full timestamp, and each second's value is
  interpolated from the readings either side of that exact second, instead of 5.8's cutting the
  fraction off and keeping the first reading in each second. 5.8's way stays available only for
  R17's comparison with 5.8.
  Off-transect periods, stops and pulls are processed the same way as the rest of the dive
  (2026-12-22): older finished data sometimes has straight lines drawn through them, which was a
  shortcut when processing by hand, not the method.
- **R10a** — Where the SM log records the ship's position, heading, satellites and GPS mode, MARP
  keeps them beside the ROV's (2026-12-22, when the ability is there). Every SM log from the
  2008-2016 cruises carries them; the reader drops them today.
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
- **R15a** — Outliers are found automatically and shown to the processor, who corrects them
  (2026-12-22): position jumps over a limit in one second, heading outside 0-360, heading
  jumping or stuck for several seconds, long filled gaps. They are marked on the cleaning map and
  in the seconds table and listed per line, so the processor goes to the worst lines first and
  corrects them with cleaning (R11) or a fix (R8). Every past cruise compared has hundreds to
  thousands of one-second position jumps over 10 m in its raw readings, concentrated on a few
  noisy acoustic lines.
- **R16** — The result is the dive's per-second positions in `position_samples`, which the
  dive map and observations already use, each row pointing at the run that produced it.
- **R17** — Checked against PositionalProcessingScript 5.8 on the test survey (CAMPA 2025), by a
  check script that is checked in and reads the private data from paths it is given: (a) given
  5.8's original outlier rule, MARP's track matches 5.8's own output on the same raw files on at
  least 99.9% of seconds to the millimetre; (b) with the agreed rule, its per-line distance from
  the delivered positions is no worse than 5.8's own, from the same source, both with 5.8's timing
  (the fraction of a second cut off), as the delivered positions were made. MARP's own track, with
  every reading interpolated to the exact second, is reported beside it, as it is and looked at the
  delivered data's sub-second lag later; it is not held to (b), because the delivered positions
  carry that lag (decided 2026-12-22).
- **R18** — The survey data never reaches GitHub: no raw files, exports or cuts of them in a
  commit, fixture, release or issue. Tests use made-up data. Nothing reports to an outside
  server (5.8 posts the computer name, username and folder on every run).
- **R19** — Places to look (2026-12-22): MARP marks seconds where independent evidence
  disagrees with the processed track, for a biologist to check on the cleaning map. A mark never
  changes the data; it is worked out again on every processing, like R15's checks. Kinds:
  - **compass and speed against track** (no video): the track's direction of travel more than
    60° off the compass, or the track slower than 0.15 m/s, for 10 s or more, outside stops,
    pulls and offs. Scored against CAMPA 2025's hand cleaning: it catches most of the large
    cleaned stretches, with some flags on stretches nobody cleaned;
  - **video motion**, on demand ("read the video" for a dive or a cruise): where the video and
    the track disagree by more than 4 m over 10 s, on textured bottom. A second opinion: it
    roughly halved the false flags among large moving errors and is no help on bare sand or off
    the bottom;
  - **lost bottom**: the altimeter reading 0 is shown as information, not as a place to clean;
    it did not predict cleaning (no better than chance on either dive).
  Shown as a layer and a list on the cleaning map, counted on the Process page and the Check
  page, and tuned against cruises already cleaned by hand (CAMPA 2025's finished track, project
  72, against its uncleaned processing). Feasibility study: video-flow-feasibility/report.md in the
  local positional processing folder (private: CAMPA video and values).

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

- [x] **A14 · behavioural · blocking** — answered 2026-12-22: R8's seven kinds of fix and R8a's
  three kinds of saved query are the design.
- [x] **A15 · scientific or data-meaning · blocking** — answered 2026-12-22: R10's sub-second
  interpolation applies to every reading, the OSD readings as well as the position (heading
  interpolated across north).
- [ ] **A16 · database/schema · non-blocking** — a cruise with two ROVs (one 2009 cruise keeps
  separate DFG and MARE readings) does not fit one vehicle per project. Not needed for Beagle now.
- [ ] **A17 · product/UI · non-blocking** — R15a's limits (how far a jump, how long a stuck
  heading). Proposed: R10's 3 m per second and 10 seconds to start, changeable per project.
- [x] **A18 · architectural · blocking** — answered 2026-12-22: not the GPU worker, which is for
  machine learning only. The video is read by MARP_API itself, as background work alongside
  processing (it already runs ffmpeg for thumbnails).
- [x] **A19 · product/UI · blocking** — answered 2026-12-22: as automatic as possible, part of
  processing a dive; nobody should need to know about it or how to run it. The marks (video,
  compass and speed, lost bottom) appear on the cleaning map and are counted on the Process and
  Check pages. Proposed detail, under A24: processing a dive reads its video the first time, in
  the background, and every later processing reuses what was read.
- [x] **A20 · database/schema · blocking** — answered 2026-12-22: as proposed. Per second, the
  video's turning rate, forward and sideways speed over height, the height used, how many points
  it followed and how well they fitted, and whether the second is usable; the marks are worked out
  on every processing, not stored.
- [x] **A21 · scientific or data-meaning · blocking** — answered 2026-12-22: as proposed. An
  altimeter reading of 0 is kept as recorded and read as "lost the bottom"; it is marked for a look,
  and screen widths and areas skip it.
- [x] **A22 · behavioural · blocking** — answered 2026-12-22: only what can be done
  automatically. Reading the burned-in clock is not relied on. Proposed under A24: each
  recording's offset found automatically by matching the video's turning to the compass (the
  study found 0.7-1.2 s this way), and the file name's time used when that cannot be found.
- [ ] **A24 · architectural · blocking** — how MARP_API reads the video (R19, A18). Proposed:
  ffmpeg (already used for thumbnails) decodes the video, and OpenCV's JavaScript build follows
  the points, in a background thread so the server stays responsive. That is a new dependency.
  The alternative is writing the point-following in plain JavaScript: no new dependency, but more
  code and slower.
- [ ] **A25 · performance/concurrency · blocking** — how much video goes through the video
  server (R19). Downloaded at full size, a dive's video is about 4 GB an hour, roughly 700 GB for a
  40-dive cruise, read once. Alternatively, ask the video server for a small copy (640 px wide,
  which is enough): far less to download, but the video server does the shrinking, as it does
  for playback at a lower quality.
- [ ] **A23 · product/UI · non-blocking** — R19's thresholds. Proposed: set from the scoring
  against CAMPA 2025's hand cleaning, changeable per cruise like the check numbers.

## Decisions

- **2026-12-21** — Beagle only now; inputs set up per vehicle so other ROVs can be added.
- **2026-12-21** — Hypack raw is used only when SM or OSD is missing, not as a routine choice.
  Widened 2026-12-22: also where SM or OSD is broken, per stretch, file or reading (R7).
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
- **2026-12-22** — The fixes step was too narrow: one clock shift per file or dive, plus
  cleaning. Biologists have fixed data in Access because it lets them change anything, and data
  taken out of MARP does not come back. Fixing becomes general (R8, R8a).
- **2026-12-22** — No list of fixes exists to build from. Of 64 past Access databases, 6 had
  saved queries (18 in all, mostly unnamed summaries; two checks: duplicate positions and CTD
  coverage per line) and none fixed positions.
- **2026-12-22** — MARP's processing compared offline with 15 past MPA cruises (2009-2016),
  raw tables against finished positions, on local copies of the Cloudfish completed projects.
  Heading and depth match on every second for nearly every cruise; positions are typically
  0-0.7 m from the finished track, 83-98% of seconds within 3 m; no change of smoothing window
  or outlier rule closes the rest. The rest is hand work, and each kind became a requirement:
  whole dives and stretches from another source (R7), heading from the other compass (R7),
  swapped columns in one file (R8b), the start of a dive deleted (R8), noisy lines cleaned by
  hand (R15a), straight lines through off-transect periods (R10), reasons on line times (R9b).
  The raw tables in the old processing databases were almost never edited in place; the
  changes happened between raw and finished, where nothing recorded them. Details are on #405.
- **2026-12-22** — A fix that selects rows by a rule looks again on every run, and the run warns
  when it catches a different number of rows than before.
- **2026-12-22** — Where the source changes partway through a dive, a jump at the seam is left
  and shown; MARP does not line the sources up.
- **2026-12-22** — Sub-second times are interpolated to each exact second, not truncated or
  rounded (R10).
- **2026-12-22** — Fix steps (R8), decided with 5.8's author: one ordered list per cruise, each
  step saying what it applies to (the whole cruise, some dives, one file, later a time range). A
  run records the version of every step it used, how many readings each caught and when; the full
  before and after of a step is worked out again when somebody asks, which is exact because the
  stored readings never change. The clock corrections already recorded become the first steps,
  with their reasons, people and times; the corrections table is no longer read.
- **2026-12-22** — On the test survey, interpolation moved MARP's SM track from 0.610 m to 0.736 m
  (median of line medians) from the delivered positions; looked at each dive's typical fraction of
  a second later, it is 0.586 m. The delivered positions carry the lag of the truncated fraction,
  so R17(b) compares the outlier rules with 5.8's timing and reports MARP's interpolated track.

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
- For past cruises with known hand rebuilds (a dive rebuilt from Hypack raw, heading taken from
  the other compass, swapped columns, a trimmed dive start), a biologist can get from the raw
  files to the finished data inside MARP using only R7 and R8, with every change recorded.
- Changing a correction, a setting or a cleaning decision redoes the later steps, records the
  change, and moves that dive's observations.
- No survey data is in the repository.

## Test plan

Written at G3.

## Status

- **Gate:** design
- **Notes:** back in design on 2026-12-22 for general fixing (R7, R8, R8a, R8b, R9b, R10
  interpolation, R10a, R15a). A14 and A15 answered the same day; nothing blocking is open.
