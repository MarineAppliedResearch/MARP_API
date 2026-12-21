# #393: Rolling the position data, Dive map and live view out to production

Refs MarineAppliedResearch/MARP_API#393.

**The goal:** when this goes out, it works, it does not damage the projects people are
annotating, and it brings the new abilities with it. Permissions are parked
(`task-393-accounts-and-hardening.md`).

## How this was checked: a rehearsal on a copy of production

Rehearsed on 2026-12-17 on production's backup of 2026-12-07
(`mare_v1_backup_20261207_115846.dump`). The backup was restored into a throwaway database
on this machine, and every step was run that production will run.

1. **"Before" picture.** Production's own code was started against the copy, and every
   API call the annotation GUI makes was replayed against it:
   - opening projects, sessions and observations, and the species lists;
   - creating a session, an observation and a keyframe, editing them, then deleting them.
2. **Migrations.** This branch's migrations were run on the same starting point.
3. **Import.** The full survey import was run, then run a second time.
4. **"After" picture.** The new code was started and the same GUI calls replayed. Each response
   was compared field by field with the "before" picture.
5. **New abilities.** The Dive map was opened on the result, and the live stream connected.

**Scripts.** On 2026-12-17 these were kept only in `.marp/local/`, so the checks the release
depends on could not have been run on production. Since 2026-12-21 they are in the repository,
and `docs/release/README.md` is the runbook that uses them:
- `scripts/compare-existing-rows.js`: every existing row in every table, before and after
  a step, with the expected changes in `docs/release/`. Read-only, so it runs on production;
- `scripts/replay-gui-calls.js`: the GUI replay and its comparison (rehearsal only: it writes);
- `scripts/verify-migrations-on-copy.js`: unchanged.

## Rehearsal of 2026-12-21

Run with the checked-in scripts on the same 2026-12-07 backup, with what has landed since:
four more migrations, and the Stingray and Beagle per-second files in the package.

- **Migrations:** pass against `expected-migration-changes.json`. Checking every table, not
  the eight the first snapshot read, shows the #379 removal also empties `training_runs`,
  `epochs`, `metrics_curves` and `metrics_summary` (62, 3,594, 289,000 and 387 rows, with the 307
  model rows). Every removed row's id is in `legacy_model_archive`.
- **Import:** it did change existing rows, which the first rehearsal could not see because it
  read only production's original columns. It fills `sessions.transect_id` on 2,379 existing
  sessions and `cruise_id`/`vessel` on 10 existing projects, all columns this release adds
  empty. The check now proves every one was empty before (`expected-import-changes.json`,
  rule `filled`). Nothing else changed. Added: 52 projects, 8,428 sessions, 869,408
  observations, 7,242,073 positions. A second run adds nothing.
- **GUI:** all 43 calls succeed; the differences are the ones judged in the runbook. The first
  replay sent a timecode rate the GUI never sends ("29.97"); it now sends "29.97DF".
- **Undo:** passes, and every row of every table comes back except project 72's `updatedAt`.
- **Pictures:** the background sweeper would backfill about 1.37 million observations from
  production's Jellyfin, 200 per pass. A decision for before the day, in the runbook.

## What production is actually running

- **Production runs 5.0, not 5.0.1.** The 2026-12-07 backup's migration ledger ends at
  `20261007120000`. It does not have 5.0.1's `20261109120000-a-session-says-how-its-timecode-counts`.
  5.0.1's code asks for that column. It failed on the copy at the first session create, yet
  sessions were being created on production that morning. Production's server is therefore 5.0
  (8 Oct), or 5.0.1 without its migration.
- **Production's PostgreSQL is 14.24, on Ubuntu.** Everything here runs 18.6.

## Results

### Existing data: nothing lost, nothing silently changed

The production copy started with:

| Observations | Sessions | Keyframes | Species | Users | Projects |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 498,152 | 4,303 | 133,843 | 865 | 38 | 50 |

| Step | Time | What changed in rows that existed before |
| --- | --- | --- |
| 68 migrations | 14 s | **Projects:** 3 duplicates merged. **Sessions:** the 10 sessions that pointed at the duplicates now point at the survivor, and no other session changed. **Everything else:** identical. |
| Survey import | 255 s | Nothing. Every observation, session, keyframe, species, user, picture and project row is identical. |
| Import again | 141 s | Nothing, and nothing added. A failed import can be re-run. |

**The migrations, one by one:**

- **Duplicate projects.** "Salt 4" (44) goes into "SALT 4" (41). "CAMPA 2025" (77) and
  "2025 CAMPA" (78) go into project 72, which is renamed from "CAMPA-2025" to "CAMPA 2025".
  Every old name is recorded in `project_aliases`.
- **Models.** The 63 old desktop-trained models with no weights go, with their 244 species rows
  and training curves. All of them are copied into `legacy_model_archive` first (#379, decided
  2026-12-07).
- **Species.** 176 species are added. The archived surveys' species are added retired, so the
  GUI's species buttons are unchanged. Hawaii, BVI and Rugosity get lists of their own. Every
  existing list returns exactly what it did.
- **The pre-production check** (`scripts/verify-migrations-on-copy.js`) passes forward and
  back. The 68 migrations undo cleanly, and every table returns to production's state.
  - The only difference after the undo is project 72's "last updated" time.
  - The check had to be fixed first: three of its expectations predated #379 and the species
    additions, and its undo also tried to undo a migration that production already had.

**What the import adds:**

- 51 projects, 28 of them with sessions; the rest hold positions only.
- 8,428 sessions and 869,408 observations.
- Imported sessions in two existing projects: 157 in SALT 2 and 64 in SALT 3.
- 35 processors, as accounts that cannot sign in.

### The annotation GUI against the new code

All 43 GUI calls succeed on both versions. Compared with production's code:

| What | Result |
| --- | --- |
| Observations in every session tried | **Identical.** Only a new field, `observed_at`, is added. |
| Every species list the GUI loads | Identical. |
| Writing an observation and keyframe, editing it, deleting it | Identical. |
| Sessions | New fields only. Each session's video list holds the same files in a different order. The GUI only displays it. |
| Projects | The merged projects are gone and project 72 has its new name. **Visible to annotators.** |
| Project list | Grows from 50 to 98 projects. **Visible to annotators.** |
| Processor list | **Unchanged: production's 38 names.** The list now leaves out disabled and deleted accounts (efca79f83), so the import's 35 archive processors stay out. So does `Legacy Review`, the reviewer of record a migration adds, which is now disabled. |
| Creating a session by an old project name | **Was broken, now fixed.** See below. |

**Fixed during the rehearsal (d59a2b58b).** The GUI creates sessions by project *name*.

- **What went wrong:** a GUI left open across the rollout still sends "CAMPA-2025". The new code
  found no project by that name, so it created a new "CAMPA-2025", which brought back the very
  duplicate the merge removes.
- **The fix:** a name lookup now falls back to the project's former names.
- **The test:** `tests/project-aliases.test.js` fails without the fix and passes with it.
- **Re-run:** the session lands in project 72.

### The new abilities on production's data

- **The Dive map** lists 64 surveys with positions. Two were opened:
  - **CAMPA 2025:** 40 dives and 179,284 positions. Production's own annotations are linked to
    their transects: dive 32 line 1760 shows 4,329 of production's observations along the
    track.
  - **CIAP 2014A, SALT 2, Hawaii 2021:** each draws its tracks.
- **CAMPA 2026 is not on the map.** It is the project being annotated now, and it has no
  position file yet. It appears once its Access file is delivered and imported.
- **The live stream** connects and sends its updates. No worker ran against the copy, so live
  reporting itself was not exercised there; it was on the development database.

## The runbook

**Superseded by `docs/release/README.md`,** which adds the row checks around each step.

0. **Rehearse again, on a backup taken that day.** Production keeps changing, so this rehearsal
   is a week stale before rollout. The scripts make it about 15 minutes.
1. **Back up production.** Use `pg_dump -Fc`, as the 2026-12-07 one was made.
2. **Stop the API.** Tell annotators to close the GUI. A GUI left open now works, thanks to the
   former-name fix, but its project list is stale until it restarts.
3. **Deploy the code** (`develop` with this branch merged), then run `npm ci`.
4. **Migrate:** `npx sequelize-cli db:migrate`, which takes about 15 s. Check the ledger is
   complete.
5. **Copy the survey package to the server privately.** It is 4 GB of CSV exports, from
   `.marp/local/position-data`. **Never through GitHub.**
6. **Import:** `node scripts/load-position-data.js --package <dir> --apply`, which takes about
   4–5 minutes. It is safe to re-run.
7. **Start the API, and check it:**
   - the GUI opens a project, a session and its observations;
   - the Dive map opens CAMPA 2025;
   - the live view connects.
8. **Workers.** Build the installer from `develop` once the worker branch merges, and enrol it
   against production.
   - An older worker still works; it just does not report live.

## Production's setup

- **Production serves MARP directly from Node** (Isaac, 2026-12-17). The live view needs nothing
  more there: it is one process, so every worker's live report reaches every open map.
- **nginx comes later.** When it does, the live stream (`/api/v2/position/live`) needs:
  - `proxy_http_version 1.1` and `proxy_set_header Connection ""`, so the stream stays open;
  - nothing for buffering, because the stream already sends `X-Accel-Buffering: no`;
  - nothing for timeouts either: it writes to every open map every 3 seconds, so nginx's 60-second
    read timeout is never reached;
  - **still one Node process behind it.** Live state is held in memory, so a second process would
    see only the reports sent to it.

**Rollback:**
- Before step 6: undo the migrations; the rehearsal shows they come back clean.
- After step 6: restore the backup taken in step 1.

## Not verified yet

- **PostgreSQL 14.** The code was scanned for SQL that needs 15 or newer, and none was found.
  The rehearsal ran on 18. Rehearsing on 14 itself was declined as not worth it (Isaac,
  2026-12-17).
- **Thumbnails in map popups.** They need production's thumbnail storage and Jellyfin access;
  that is general to `develop` and was not checked here.
- **The full test suite** on the merged branch. The rehearsal ran the session, project and
  alias tests only.
