---
task: MarineAppliedResearch/MARP_API#393
repos: [MARP_API]
status: implementing
needs: []
---

## Goal

MARP holds the ROV's position and sensor record for every dive, one reading per second,
beside the annotations made from that dive's video. CAMPA and the Gulf projects (SALT,
MERCI) use the same tables. The position data already processed for CAMPA 2024, CAMPA 2025
and SALT/MERCI loads through a checked-in loader, so the same steps run on the testing
database now and on production later.

The findings behind the structure, tested against the data, are in #393.

## Requirements

- **R1** — Sites, and the areas they belong to (region, locality, location, MPA group,
  implementation region, long-term region), are tables. A site can belong to more than one
  area; implementation year is stored on the implementation region.
- **R2** — Vehicles, dives and transects are tables. A transect belongs to one dive and one
  site; a dive has a site only when it has no transects.
- **R3** — Stops, pulls, offs and samples are rows in `transect_segments`, one row per
  type; a combined type in the source (`Pull/Off`) becomes one row per type.
- **R4** — `position_samples` holds one row per dive per second (UTC), with every
  navigation and sensor reading the sources carry, stored as recorded, plus a marker for a
  bad reading.
- **R5** — Every loaded row records the import it came from (file, checksum) and, where the
  source has one, the source row's id.
- **R6** — Sessions link to their transect: by project + dive + line first, then by the
  time of their observations for those that do not match. What still does not match is
  reported, not guessed.
- **R7** — The duplicate projects are merged: `CAMPA-2025`, `CAMPA 2025` and `2025 CAMPA`
  become one project named `CAMPA 2025`; `Salt 4` merges into `SALT 4`. The old names stay
  on record, and the merge reverses.
- **R8** — The loader is dry by default, writes only with `--apply`, and can run twice
  without duplicating anything.
- **R9** — The loaded counts match the source files.

## Open assumptions

- [x] **A1 · database/schema · blocking** — One structure for both programs — answered
  2026-12-15: yes; the biologists' tables are not normalized and both programs go into the
  same tables (#393).
- [x] **A2 · data-meaning · blocking** — Labels written under another site — answered
  2026-12-15: they are sites of their own. All other site-review proposals accepted; where
  CAMPA years disagree, the latest year is used.
- [x] **A3 · data-meaning · blocking** — Duplicate projects — answered 2026-12-15: they are
  the same project entered twice by accident; merge them.
- [x] **A4 · data-meaning · blocking** — CAMPA's vehicle — answered 2026-12-15: the ROV
  Beagle.
- [x] **A5 · data-meaning · blocking** — `lineId` — answered 2026-12-15: it is dive_line put
  together, not needed when dive and line are stored; where it disagrees, dive and line are
  right.
- [x] **A6 · data-meaning · blocking** — `Down_Range` and `Height Off Bottom` — answered
  2026-12-15: both are the altitude sensor.
- [x] **A7 · environment · blocking** — Where to build — answered 2026-12-15: this
  workspace's own database; the shared development database is in use for model training.
  Both reach production later.
- [ ] **A8 · data-meaning · non-blocking** — Whether the ten cruise-ID projects
  (`PS2523` … `MT2201`, holding Substrate60Second sessions) merge into their SALT/MERCI
  project. Not merged here; the loader records each cruise's ID on its SALT/MERCI project.
- [ ] **A9 · data-meaning · non-blocking** — What counts as a bad reading. The marker
  exists and is left unset.

## Decisions

- **2026-12-15** — Merged project keeps the name `CAMPA 2025` (the CAMPA files' own
  spelling, and CAMPA 2024's pattern).
- **2026-12-15** — `lineId` is not removed in this change: the report views and the
  annotation GUI read it. Removing it, with a calculated replacement, is its own step.
- **2026-12-15** — Observation UTC time is #76 and not part of this change.
- **2026-12-15** — The pre-production check (`scripts/verify-migrations-on-copy.js`) accepts a
  drop in `projects` only as a proven merge: recorded aliases, every reference moved to its
  survivor, nothing else touched, and the undo restoring every project's id and name.
- **2026-12-15** — SALT 7's transit sessions (dive `trans`), lines 1–6, are `Transit_1`–`Transit_6`.
  Recorded in `seed-data/position-data/session-links.json`, which the loader applies on every
  run. 1,993 of their 1,997 observations fall inside the transit's window; the other 4 sit
  seconds outside its edges.

## Plan

1. Migration: the new tables, `sessions.transect_id`, `projects.cruise_id` / `vessel`.
2. Migration: merge the duplicate projects, keeping old names in `project_aliases`.
3. `seed-data/position-data/sites.json`: the reviewed site list and every source spelling.
4. `scripts/export-access-tables.ps1`: Access → CSV at full precision (a plain export
   rounds to the display format).
5. `scripts/load-position-data.js`: CSV → the tables, dry by default.
6. Load all three files into this workspace's database; compare counts.

## Acceptance criteria

- Counts match the files: 111,602 + 179,284 CAMPA seconds and 1,600,791 Gulf seconds
  (less exact duplicate seconds, reported); 90 + 132 + 315 transects; 261 Gulf dives.
- A second `--apply` adds nothing.
- Every migration runs up and down on an empty database and on a copy of the corpus.

## Test plan

Written at G3.

## Status

- **Gate:** verified — results in `.marp/verification.md`; every check passes.
- **Notes:** Built and loaded into this workspace's database: 120 sites, 83 areas, 321
  dives, 537 transects, 471 segments, 1,891,677 position seconds; 2,222 sessions linked.
  Still to decide:
  - SALT 7's transit sessions, lines 7–11 (21 sessions, 1,107 observations): numbered
    differently from the file. Lines 8–10 fall inside `Transit_6`'s window, line 11 matches
    `Transit_7`. Lines 1–6 are linked (decided 2026-12-15).
  - Session 3828 (dive 50, line 1990, 155 fish) was filed under CAMPA 2025; its video is
    2026-06-27 and CAMPA 2026 has the same dive and line.
  - Stop 58 in CAMPA 2025 names line `37_940`, which the line table records as `37_780`
    ("Title slide says 37_940"). Not loaded.
