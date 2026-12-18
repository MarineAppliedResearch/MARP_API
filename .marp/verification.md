# Verification plan — MarineAppliedResearch/MARP_API#393

Gate G3: for review **before** anything below is run as the verification. Nothing in
"To run" has been run as verification yet. "Already seen during the build" is what the
building turned up, recorded so it is not mistaken for this plan's results.

## To run

| # | Proves | Test | Tier |
| --- | --- | --- | --- |
| V1 | R4, R9: the loader reads the files' clock, dates, quoting and segment types correctly | `tests/position-data-loader.test.js` — `npm run test:core` | unit |
| V2 | R1–R4, R7: both migrations build on an **empty** database and undo cleanly | CI's own build (baseline + migrations), plus `db:migrate:undo` twice and `db:migrate` again on a scratch database | schema |
| V3 | R7: the project merge loses nothing on **real** data and reverses exactly | `node scripts/verify-migrations-on-copy.js --undo` on a fresh copy of this workspace's database | data |
| V4 | R8: a second `--apply` of each file adds nothing | the loader, re-run on all three files | data |
| V5 | R9: loaded counts equal the files | per-import counts vs the Access row counts; every source position id present | data |
| V6 | R4, R5: stored values equal the source, to the last digit | first, last and 100 random rows per file compared column by column with the export | data |
| V7 | R6: no session is linked to a transect on another dive | query: sessions whose linked transect's dive differs from their own dive, where their dive exists | data |
| V8 | the shipped suite is unchanged | `npm run test:core` and `npm run test:subsystems` (the new suite belongs to one group) | unit |
| V9 | R18–R21: the archive parsing — tc, real UTC time, habitat ranges, patch cover, snag, file names, processor names | `tests/position-data-loader.test.js` (9 new tests) | unit |
| V10 | R17: the folder export and the package import run end to end from the biologists' folder | `export-access-tables.ps1 -Folder` into a fresh folder, then `load-position-data.js --package` dry and applied | data |
| V11 | R19, R22: observations loaded equal the files' rows, table by table, and a second `--apply` adds nothing | `observation_imports` counts per import and table vs the CSV row counts; the package re-applied | data |
| V12 | R20: species matched by code or name, unmatched ones kept | counts per match kind; every unmatched code listed | data |
| V13 | R19: every imported session sits on a transect of its own dive, where the file has lines | query: imported sessions with no transect, and any linked to another dive | data |
| V14 | R23: no import data is tracked | `git ls-files` for `.marp/local`, CSVs and the processor list | repo |

## Not covered, and why

- **No API, no screen.** Nothing reads these tables yet except SQL. There is nothing to test
  in a browser until something displays them.
- **The 39 sessions without a transect** are reported, not tested: 21 are SALT 7's transit
  sessions, lines 7–11, which need a decision (see Status in `task.md`).
- **Production.** V3 runs on a copy of the development database, which is a production copy
  from 2026-12-07 plus development work. The real production run is a separate step.
- **The Access export on another machine.** It needs Access installed; only this machine
  has run it.

## Already seen during the build

Recorded as evidence of the build, not as this plan's results.

- `tests/position-data-loader.test.js`: 9 passed, run with `npx jest` (one file).
- Both migrations up, `db:migrate:undo` twice, up again, on this workspace's database. The
  merge's `down` restored the five projects' session lists exactly (identical checksums).
- Loaded: CAMPA 2024 111,602 positions, 20 dives, 90 transects, 17 segments; CAMPA 2025
  179,284, 40, 132, 66; SALT_MERCI 1,600,791, 261, 315, 388. A second `--apply` of CAMPA
  2024 added nothing.
- First version of the time-matching linked marine-debris sessions to transects on other
  days. Fixed: matching stays inside the session's own dive, and marine debris is not linked.

## Results — run 2026-12-15, after review

| # | Result | Output |
| --- | --- | --- |
| V1 + V8 | **pass** | `npm run test:core`: `Test Suites : 16 passed, 0 failed, 16 total` / `Tests : 269 passed, 0 failed, 0 skipped, 269 total`. `npm run test:subsystems`: `ok   every suite belongs to exactly one subsystem` |
| V2 | **pass** | Empty scratch database: `init-database.js`, then 109 migrations. `db:migrate:undo` twice reverted both new migrations and left 0 of their tables; `db:migrate` again created all 12 tables, 5 area kinds and `site_areas_all`. The merge on an empty database: `projects=0 … no rows deleted, dereferenced or orphaned` |
| V3 | **pass** on re-run, after the check was taught to prove a merge (decided 2026-12-15) | See below |
| V4 | **pass** | Second `--apply` of each file: `positions added 0`, every dive, transect, segment and site `already present`; links recomputed to the same 2,222 |
| V5 + V6 | **pass** | Every row, every column, not a sample: CAMPA 2024 `111602 / 111602 present / 0 differing`; CAMPA 2025 `179284 / 179284 / 0`; SALT_MERCI `1600791 / 1600791 / 0`. Lines 90/90 and 132/132, Gulf transects 315/315, dives 261/261, transect times 315 with 0 differing. Stops: CAMPA 2024 17/17, Gulf 384/384, **CAMPA 2025 60/61** — stop 58 on line `37_940` is not loaded (see `task.md`) |
| V7 | **pass** | `cross_dive_links 0`, `linked_debris 0`, `linked_to_other_project 0` |

### V3, verbatim

`node scripts/verify-migrations-on-copy.js --db marp_scratch_393 --port 5463 --undo`, on this
morning's backup of the development database restored into a scratch database (116 migrations,
2 pending):

```
After: {"observations":498296,"keyframes":135288,"dataset_observations":10694,"datasets":52,"sessions":4309,"projects":47,"ml_models":8,"model_species":32,"species":865}
  ok   observations: 498296 -> 498296
  ok   keyframes: 135288 -> 135288
  ok   dataset_observations: 10694 -> 10694
  ok   datasets: 52 -> 52
  ok   sessions: 4309 -> 4309
  FAIL projects: 50 -> 47
  ok   ml_models: 8 -> 8
  ok   model_species: 32 -> 32
  ok   species: 865 -> 865
  ok   observations' scientific fields unchanged (0650067c823bb844f3aae0e4683d3e02 over 498296)
Undoing back to where the copy started ...
  ok   observations checksum back to the start
  ok   projects back to 50
  (every other count back to its start)
1 check(s) FAILED
```

The three projects are the merge's deliberate removals (`CAMPA 2025` id 77, `2025 CAMPA` id 78,
`Salt 4` id 44), each kept in `project_aliases` with its rows' moves in `project_merge_moves`,
and the undo restored all of it. But the pre-production check counts `projects` as a table that
must not shrink, so as written it would stop this migration before production. Not changed to
pass; needs a decision.

### V3 re-run, after teaching the check (decided 2026-12-15)

`scripts/verify-migrations-on-copy.js` now treats a drop in `projects` as right only when it can
prove a merge: every removed project in `project_aliases` under its old name, pointing at a
survivor that exists; no referring table holding fewer references than before; each survivor
holding exactly its own references plus those merged into it; every other project untouched;
and, after `--undo`, every project back under its own id and name. The referring tables are
read from the database's foreign keys.

On a fresh restore of the same backup:

```
  ....  projects: 50 -> 47, which is only right as a recorded merge:
  ok     project 44 "Salt 4" recorded as an alias of 41 "SALT 4"
  ok     project 77 "CAMPA 2025" recorded as an alias of 72 "CAMPA 2025"
  ok     project 78 "2025 CAMPA" recorded as an alias of 72 "CAMPA 2025"
  ok     held_out_dive_lines.project_id: 8 -> 8 rows pointing at a project
  ok     observations.project_id: 144 -> 144 rows pointing at a project
  ok     sessions.project_id: 4306 -> 4306 rows pointing at a project
  ok     dives.project_id: 0 -> 0 rows pointing at a project
  ok     3 project(s) merged; 10 row(s) that pointed at them now point at their survivor
  ...
  ok   projects back to 50
  ok   every project back under its own id and name

Every check passed.
```

**It still refuses a merge that is not recorded.** A throwaway migration that moved `test`'s
sessions to `TEST` and deleted `test` without an alias, run through the same check:

```
  FAIL   project 31 "test" recorded as an alias of nothing
  FAIL   project 27 "TEST": sessions.project_id holds 80, expected 62
  FAIL   4 project(s) merged; 28 row(s) that pointed at them now point at their survivor
3 check(s) FAILED
```

Exit code 1. The throwaway migration was deleted and the scratch database dropped afterwards.
That refusal was shown by hand, once; the check has no automated test of its own.

## Results — run 2026-12-16, the whole folder with observations

| Check | Result | Evidence |
| --- | --- | --- |
| V9 | **pass** | `tests/position-data-loader.test.js`: 22 passed (9 new) |
| V10 | **pass** | `export-access-tables.ps1 -Folder` exported 17 files and skipped the manifest's 4; every checksum equals the earlier exports except CAMPA 2024, re-saved 2026-12-15 14:44, whose nine tables are byte-for-byte identical to the loaded export. `--package` dry, then applied: every file loaded |
| V11 | **pass** | 44 tables, each `file = MARP`; 526,570 observations. A second `--apply`: 0 positions, 0 CTD, no session, observation, user or project added |
| V12 | **pass** | 447,337 by code; 40,101 by name where the code was renumbered (file's code kept in `extra`); 35,260 habitat classes by name; 3,872 with no MARP species, kept with the file's code and name: GULF `Ellisella` 52285 (3,040), squid eggs (534), `UI Jelly` (132), CIAP 2014A's asphalt and net classes (76), and a few dozen others |
| V13 | **pass** | 0 imported sessions linked to another dive. Without a transect: CIMPA 2006's 209 (the file has no line times), CIMPA 2005's 34 and 2009's 1, and 6 others |
| V14 | **pass** | `git ls-files`: no `.marp/local`, no export, no Access file, no processor list; no processor's name in the diff |
| V8 | **pass** | `npm run test:core`: 282 tests passed. `project.test.js` failed its corpus guard once because this workspace's running API server was sweeping `observation_thumbnails`; with the server stopped: 5/5 |
| V2 | **pass** | Empty scratch database: 111 migrations; `observation-imports` undone and re-applied |

