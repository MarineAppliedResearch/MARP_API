# Releasing `develop` to production, with the survey import

How the release that brings the position data, the Dive map and the survey import
(MARP_API#393) goes onto production, and how it is shown that no data already on
production was damaged. The decisions behind it, and the first rehearsal's results,
are in `.marp/task-393-rollout.md` on the `393-release-check` branch.

## How "nothing was damaged" is shown

Three checks, each a script in this repository:

| Check | What it shows | Runs on |
| --- | --- | --- |
| `scripts/compare-existing-rows.js` | Every row that was already in the database, in every table, is unchanged; it names any row that changed or went, and the columns that changed. It only reads. | production and the rehearsal |
| `scripts/verify-migrations-on-copy.js` | The migrations lose nothing and can be undone back to production's exact state. | the rehearsal (it refuses anything else) |
| `scripts/replay-gui-calls.js` | The annotation GUI gets the same answers from the new code as from production's code. It writes test rows. | the rehearsal only |

The row check is run twice, with a snapshot before each risky step:

1. **Across the migrations,** against `docs/release/expected-migration-changes.json`. That
   file lists the changes the migrations mean to make to existing rows, each with its reason:
   duplicate projects merged, and the old models with no weights moved to
   `legacy_model_archive`. Anything not on that list fails the check.
2. **Across the import,** against `docs/release/expected-import-changes.json`. The import
   adds rows, and in rows already there it only fills two kinds of column this release adds
   empty: a session's transect, and a project's cruise id and vessel. The check holds it to
   that: a value written over one already recorded fails, and so does any other change.

## The import package

The import reads a folder holding one export per Access file, plus the Stingray and Beagle
per-second files, as `seed-data/position-data/import-manifest.json` lists them.
`scripts/export-access-tables.ps1 -Folder` makes it from the biologists' Access files.

**It is private survey data. It never goes through GitHub,** as a commit or a release. It is
copied straight to the machine that loads it. It is about 4 GB.

## Rehearsal: on a copy of production, on this side

Run it on a production backup **taken the same day**, so production's data is the data the
checks were proven on. Commands are for Git Bash; `marp db up --port <port>` gives a
database server to restore into.

```bash
# 1. Restore the backup into a throwaway database, named so it cannot be mistaken for production.
createdb -h 127.0.0.1 -p <port> -U postgres mare_v1
pg_restore -h 127.0.0.1 -p <port> -U postgres -d mare_v1 --no-owner --no-acl <backup.dump>
psql -h 127.0.0.1 -p <port> -U postgres -d mare_v1 -c "UPDATE \"metaInfos\" SET name = 'rollout-rehearsal'"

# .env in this checkout names that database (DB_PORT=<port>, DB_NAME=mare_v1), and nothing real.

# 2. The annotation GUI's answers from production's code: start production's code against the
#    copy, then (token from scripts/create-application-token.js --preset annotation-gui):
GUI_TOKEN=<token> node scripts/replay-gui-calls.js replay <production code's URL> .marp/local/gui-plan.json gui-before.json

# 3. Migrations, checked.
node scripts/compare-existing-rows.js snapshot --out 1-before.json.gz
npx sequelize-cli db:migrate
node scripts/compare-existing-rows.js compare --before 1-before.json.gz --expect docs/release/expected-migration-changes.json --out 2-after-migrate.md

# 4. The import, checked. A dry run first: it does everything, rolls it back, and reports.
node scripts/compare-existing-rows.js snapshot --out 3-before-import.json.gz
node scripts/load-position-data.js --package <package> > 4-import-dry.txt
node scripts/load-position-data.js --package <package> --apply > 5-import.txt
node scripts/compare-existing-rows.js compare --before 3-before-import.json.gz --expect docs/release/expected-import-changes.json --out 6-after-import.md
node scripts/load-position-data.js --package <package> > 7-import-again.txt    # must add nothing

# 5. The annotation GUI against the new code.
GUI_TOKEN=<token> node scripts/replay-gui-calls.js replay <new code's URL> .marp/local/gui-plan.json gui-after.json
node scripts/replay-gui-calls.js compare gui-before.json gui-after.json

# 6. The migrations forward and back, on a second fresh restore.
node scripts/verify-migrations-on-copy.js --port <port> --db <a second restore> --undo

# 7. The way back: every row after the undo, against the first snapshot.
node scripts/compare-existing-rows.js compare --db <the undone copy> --before 1-before.json.gz
```

**Passes when:** both row checks pass; the second import adds nothing; the GUI comparison
shows only the differences already judged (below); the migration check passes both ways;
and after the undo the only changed row is project 72's `updatedAt`.

**The GUI differences already judged** (rehearsal of 2026-12-21):

- **Projects:** "Salt 4", "CAMPA 2025" (77) and "2025 CAMPA" go from the list, and
  "CAMPA-2025" is now "CAMPA 2025". The list grows by the imported surveys. Annotators see it.
- **Sessions:** the merged projects' sessions are listed under the project they merged into.
- **Species lists:** each list's count is one higher, for its Highlight item
  (`20261218120000`). The item has no tab and no home order, so the GUI draws no button for it.
- **New fields** in sessions and observations, which the GUI ignores.
- A GUI still sending the old name "CAMPA-2025" creates its session in project 72.

## Decide before the day: the picture backfill

The new code makes a picture for every observation that has none, in the background, by
cutting the frame from Jellyfin: 200 observations a pass, a pass at most every 5 minutes, and
only while no page is waiting for a picture. After the release production has about 1.37
million observations with no picture, so this runs for weeks against production's Jellyfin.
An observation whose video is not in Jellyfin fails as having no video.

To start with it off, put `THUMBNAIL_SWEEP_INTERVAL_MS=0` in production's `.env`. Pictures
for pages people open are still made either way.

## Production day

1. **Annotators close the GUI and the API is stopped.** Nothing may change while it runs.
2. **Back up production:** `pg_dump -Fc`. Copy the backup off the server.
3. **Rehearse on that backup** (above). It proves the backup restores, and that today's data
   passes. Do not go on unless it passes.
4. **Deploy the code** (`develop`), then `npm ci`.
5. **Snapshot, migrate, compare:**
   ```bash
   npx sequelize-cli db:migrate:status > 0-migration-status.txt     # what "down" names: the way back
   node scripts/compare-existing-rows.js snapshot --out 1-before.json.gz
   npx sequelize-cli db:migrate
   node scripts/compare-existing-rows.js compare --before 1-before.json.gz --expect docs/release/expected-migration-changes.json --out 2-after-migrate.md
   ```
   Stop if it fails.
6. **Copy the import package to the server**, privately.
7. **Snapshot, dry run, import, compare, dry run again:**
   ```bash
   node scripts/compare-existing-rows.js snapshot --out 3-before-import.json.gz
   node scripts/load-position-data.js --package <package> > 4-import-dry.txt
   node scripts/load-position-data.js --package <package> --apply > 5-import.txt
   node scripts/compare-existing-rows.js compare --before 3-before-import.json.gz --expect docs/release/expected-import-changes.json --out 6-after-import.md
   node scripts/load-position-data.js --package <package> > 7-import-again.txt
   ```
   The dry run's counts must be the rehearsal's. The compare must pass against the expected
   import changes. The last dry run must add nothing.
8. **Start the API and look:** the GUI opens a project, a session and its observations; the
   Dive map opens a survey.
9. **Annotators back in.**

Keep the report files: they are the record of what the release did to production.

## Moving files to the file server

Separate from the release, and after it: the release works without one, and MARP then keeps its
files on its own disk as before. `deployment/README.md` in the MARP umbrella repository says how
to set the file server up. Then, on the MARP machine:

1. **Put `MARP_FILES_URL` and `MARP_FILES_KEY` in `.env` and restart the API.** New files go to
   the file server from then on. Files already here are still found, so nothing is missing.
2. **Wait for MARP to send the rest over.** It does so by itself, in the background, and the admin
   page's File storage section says how far each kind is. Each file is checked on arrival.
   Originals are copied and their old folders left alone; pictures and map tiles are moved. It
   carries on after a restart. To have the originals over sooner:
   ```bash
   node scripts/copy-files-to-file-server.js
   ```
3. **Look:** the admin page's File storage section says Running, a Mosaic page draws, a species
   picture opens, and a GPU worker fetches a dataset.
4. **Delete the old folders under `storage/` only later,** by hand, once second copies of the
   originals are being made. Keep `storage/dataset-staging` and `storage/file-cache`.

To go back, take the two settings out again. Files stored since are then only on the file server,
so copy them back first, or put the settings back.

## If a check fails

- **After step 5:** undo the migrations this release applied, one at a time, newest first:
  `npx sequelize-cli db:migrate:undo --name <file>` for each one `0-migration-status.txt`
  lists as `down`. **Never `db:migrate:undo:all --to`:** it also undoes migrations production
  already had (production took a 5.0.1 hotfix out of order). This is what
  `verify-migrations-on-copy.js --undo` does, and the rehearsal proves it returns every row.
  Or restore the step 2 backup.
- **After step 7:** restore the step 2 backup.

Either way, nothing goes back to annotators until the reason is understood.
