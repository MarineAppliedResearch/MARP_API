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
- **R10** — *Experimental (asked for 2026-12-15).* A **Dive map** page in the dashboard app
  draws a project's dives and transects on a Leaflet map: pick a project, see every dive's
  track; pick a dive, see its track with each transect drawn over it and its sites.
- **R11** — Read-only API routes serve it: projects that have dives, a project's dives with
  their transects, a dive's or a project's track as GeoJSON, thinned to one point every
  *n* seconds so a whole cruise draws in one request, and a dive's observations placed on its track.
- **R12** — The routes read only; they change nothing.
- **R13** — Three more files load through the same loader: `MBNMS2013.mdb`, `NOAA_EXPRESS_2018_Submit.mdb`,
  `OCNMS_2019_submit.mdb`. A project the file names that MARP does not have is created by the loader.
- **R14** — A transect can sit inside a *line*: a longer pass on the same dive (NOAA Express, OCNMS). A line
  that runs across dives is one line pass per dive, sharing its name. Sessions link to transects, never to a
  line.
- **R15** — CTD readings are their own table, one row per dive per second, with the CTD's own depth and
  temperature beside the ROV's.
- **R16** — Wrong positions are corrected: OCNMS 2019's latitude and longitude are recalculated from its UTM
  coordinates in zone 10. The file's values stay recoverable from the stored easting and northing, and the
  correction is written on the import.

- **R17** — *Asked for 2026-12-15.* Every Access file in the biologists' folder imports through one
  command, driven by a checked-in manifest that names each file's layout and project(s), or why it is
  skipped. A file the manifest does not know is reported, never guessed at; a file whose checksum has
  changed since it was imported is reported.
- **R18** — The archived surveys load their positions, CTD, lines, stops and pulls and sites into the same
  tables: CCMPA 2007, 2008, 2009; CIAP 2014A, 2014B, 2014C, 2015D, 2016E; NCMPA 2014 and 2015 (one file,
  split by its `Project` column).
- **R19** — *Asked for 2026-12-15: "import all observations as well! that is kinda the point".* Their
  observations load as MARP sessions and observations: fish, invertebrates, habitat, and invertebrate
  patches. One session per project, dive, line, kind and processor, linked to its transect. Also CIMPA
  2005 and 2006 invertebrates, the CIMPA gorgonian video (2005-2014), SALT 2 and SALT 3's fish and
  invertebrates and SALT 2's substrate, from the Gulf file; nothing MARP already has.
- **R20** — An observation's species is matched by its code in its kind's MARP species list, then by
  common name in that list (codes renumbered since); one still unmatched keeps the file's code and name
  with no species link. The file's own code is kept either way.
- **R21** — Each observation's real time is stored (`observed_at`, UTC) from the file's seconds.
- **R22** — Each observation records the file and source row it came from, and a second run adds nothing.
- **R23** — The import data is never published: no data in a commit or a GitHub release. Production gets
  the export copied to the server privately and runs the same command.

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
- [ ] **A10 · security/permissions · non-blocking** — The map routes ask for `projects:read`,
  the permission that already reads survey data. No new permission key.
- [ ] **A11 · environment · non-blocking** — The map draws OpenStreetMap, Esri, GEBCO and NOAA
  tiles and CDFW's MPA boundaries fetched from the internet, as the dashboard's mockup map already
  fetches its tiles, and Leaflet from a CDN as that page already loads it. No offline basemap.

## Decisions

- **2026-12-15** — Merged project keeps the name `CAMPA 2025` (the CAMPA files' own
  spelling, and CAMPA 2024's pattern).
- **2026-12-15** — `lineId` is not removed in this change: the report views and the
  annotation GUI read it. Removing it, with a calculated replacement, is its own step.
- **2026-12-15** — Observation UTC time is #76 and not part of this change.
- **2026-12-15** — The pre-production check (`scripts/verify-migrations-on-copy.js`) accepts a
  drop in `projects` only as a proven merge: recorded aliases, every reference moved to its
  survivor, nothing else touched, and the undo restoring every project's id and name.
- **2026-12-15** — MBNMS 2013 and OCNMS 2019 become MARP projects, created by the loader; their annotations
  were never in MARP, so they hold position data only. Wrong locations are fixed (R16).
- **2026-12-15** — Lines over transects (R14) and a CTD table (R15), as proposed in the conversation and
  accepted. Whether CAMPA 2025's water-quality columns move to the CTD table is still open; they stay put.
- **2026-12-15** — SALT 7's transit sessions (dive `trans`), lines 1–6, are `Transit_1`–`Transit_6`.
  Recorded in `seed-data/position-data/session-links.json`, which the loader applies on every
  run. 1,993 of their 1,997 observations fall inside the transit's window; the other 4 sit
  seconds outside its edges.
- **2026-12-15** — Processors who are not MARP users become MARP users, disabled, with no password and no
  login, so who recorded what stays queryable. A name differing only in case or spacing is the same
  person; a misspelling of a MARP user is merged by a list that travels with the private export
  (`processors.json`), so no one's name is written into this repository.
- **2026-12-15** — Habitat recorded in a different scheme is not imported: CIAP and NCMPA's primary,
  secondary and rugosity tables. Habitat in MARP's own substrate classes is.
- **2026-12-15** — CIMPA's invertebrate and gorgonian records go into one project per year, `CIMPA <year>`.
- **2026-12-15** — The derived tables are not imported: `*1sec`, `Data_ROVanalysis*`, summaries and map
  tables, and the roll-up files (`CIAP_PositionCTD_Data_All`, `CIAP_Ana_Hab_Bio_with_cruise_info`,
  `CIAP_Video_Data_All`) and the duplicate `NCMPA2014_15_Archived`.

- **2026-12-16** — A species the files record and MARP lacks is added to MARP, not left unmatched.
  Added retired (`is_active = false`) by `migrations/20261216160000-species-from-the-archived-surveys.js`,
  so the old observations have a species and nothing new is offered for annotation. Where MARP has
  the species under another name, the loader's `SPECIES_ALIASES` names it, and an alias wins over the
  file's code: rock scallop is the giant rock scallop, and NCMPA's market squid codes are swapped
  (106 adults, 82371 eggs, the other way round from MARP).
- **2026-12-16** — CCMPA 2007's surname-only processor is the earlier of the two people with that
  surname; recorded in the private `processors.json`.
- **2026-12-16** — A line number is a transect. Where the observations name a dive and line the file
  has no record of (all of CIMPA 2006, part of 2005), the `cimpa` loader builds the transect, and the
  dive if MARP has none, running from the line's first observation to its last; its note says so. A
  recorded line always replaces one built this way.
- **2026-12-16** — Only CAMPA's files record a site's MPA/reference designation. On the Dive map a site
  with none is coloured MPA, with a white ring, when it sits inside a CDFW MPA boundary; nothing is
  stored. A boundary is today's, and cannot identify a reference site, so the record stays empty.
- **2026-12-16** — CIMPA is not imported: its files have no position data (106 dives, 79,869
  observations, 2005-2014). Both files are `skip` in the manifest and were removed from this workspace's
  database. The `cimpa` layout stays, for when the CIMPA Nav Processing databases are found.
- **2026-12-16** — The biologists' second delivery (42 more files) includes CIMPA 2005-2015 archives with
  positions. Those seven, NCCMPA 2011 and PGE 2012 load through the `archive` layout. `CIMPAold_Invert`
  is an earlier copy of 2005/2006's invertebrates and stays skipped; `CIMPA_GORGvideo` (a gorgonian-only
  second pass over the same lines) is not imported: the archives' gorgonians are the record. UI carpet
  worm joins the Habitat list (patches), by migration.
- **2026-12-16** — The 20 position-only surveys load through a new `tracks` layout: one header-driven
  reader for their dives, lines, transects, stops, positions and CTD. Time is a file's seconds since
  2000 where it has them (OSUWE 2011 and SCMPA 2011 count from midnight instead); otherwise date and time
  of day, a dive running past midnight rolling to the next day, and a line or stop given only a time of
  day placed on the day its dive's positions were recorded. SCMPA 2011 has X/Y only, converted in zone
  11. A file with no line times builds each line from the positions that name it. Labels ending in t are
  transits. Site spellings reviewed by position into `sites.json` (see its notes for the renamed
  clashes: CI-AN1, CA-RB, CA-CB, OR-SC). Project Recover 2022's times are UTC (decided), though it is in the Mariana Islands. A dive takes its site only where no transect says where it was.
- **2026-12-16** — A position's `utm_zone` is the zone its easting and northing are in, checked against
  its own latitude and longitude: CIMPA and CINMS keep zone 11 west of 120 W, NOAA 2018 zone 10 east of
  it. The CIMPA, CIAP 2014A and NOAA 2018 positions were reloaded with the corrected zone.
- **2026-12-16** — Six of the nine surveys with observations in their own layouts load through `tracks`
  with its observation tables: Dudek 2022, DSC A 2018, NOAA SK 2014, WSCA 2018, PRNS 2009, OCEANA 2016.
  X/Y-only files are converted in the zone that puts them at their named sites (WSCA 11, NOAA SK and
  PRNS 10). A session naming a line with transects inside it, and nothing finer, links to the line. 18
  species added retired (migration 20261216180000). All nine now load (see below).
- **2026-12-16** — Hawaii 2021 and BVI 2021 number their species with codes of their own, so each region
  has lists of its own, as the Gulf does: HAWAII_Fish, HAWAII_Inverts, HAWAII_Habitat, BVI_Inverts,
  BVI_Habitat (migration 20261216190000), built from what the files record, active. Their sessions are
  typed by those names, which resolve to the lists with no code change (#223).
- **2026-12-16** — Church Rock 2011's TC is UTC; its TC_GPS, an hour later, is not used. Its lines are
  its LineID without the dive, in lower case (its observations write 11A and 11a). A blank position date
  continues the dive's last one. A processor with no letters ("1", a timecode) is not a person: no user,
  and the row keeps the value as `extra.file_processor`.
- **2026-12-16** — A processor written as two people ("Centoni/Nativo") is the first-named person's; the row
  keeps the pair as `extra.file_processor`. Surname-only first names are matched in the private processors.json.
- **2026-12-16** — The last three tables. NOAA SK 2014's VideoHabitatPrimary: a stretch's primary substrate
  is a Habitat observation (secondary, other feature and code kept in `extra`); its rugosity stretches read
  against a new Rugosity list (None, Low, Medium, High). Dudek 2022's debris rows are MarineDebris
  observations, mapped to the debris list by note (the note kept), their dive from site and line. Its still
  photos go to a new `still_photos` table: size and area as columns, the survey's counts as jsonb
  (migration 20261216200000).
- **2026-12-16** — The Dive map opens a site or a project as it opens a dive: every transect, from its own
  dive's track, listed by project and dive, with observations when zoomed in. GET
  /api/v2/position/transects/track (projects, optional site) and /transects/observations (the same, in a
  box of at most a degree: only what is placed inside it). Depth colours follow what is in view.

## Plan

1. Migration: the new tables, `sessions.transect_id`, `projects.cruise_id` / `vessel`.
2. Migration: merge the duplicate projects, keeping old names in `project_aliases`.
3. `seed-data/position-data/sites.json`: the reviewed site list and every source spelling.
4. `scripts/export-access-tables.ps1`: Access → CSV at full precision (a plain export
   rounds to the display format).
5. `scripts/load-position-data.js`: CSV → the tables, dry by default.
6. Load all three files into this workspace's database; compare counts.
7. *(R17-R23)* `seed-data/position-data/import-manifest.json`: every file in the folder, its layout and
   project, or why it is skipped. `export-access-tables.ps1 -Folder` exports what the manifest imports;
   `load-position-data.js --package <dir>` imports it, one transaction per file.
8. Migration: `observation_imports` (file, table and row of each imported observation, and what the
   file records that MARP has no column for); `snag` as a segment type.
9. Layouts `archive` and `cimpa`; the Gulf file's SALT 2/3 observations. Load into this workspace's
   database; compare counts table by table.
10. Production: run the folder export on a machine with Access, copy the package to the server
    privately, and run `--package` there after the migrations. No data in git; no release.

## Acceptance criteria

- Counts match the files: 111,602 + 179,284 CAMPA seconds and 1,600,791 Gulf seconds
  (less exact duplicate seconds, reported); 90 + 132 + 315 transects; 261 Gulf dives.
- A second `--apply` adds nothing.
- Every migration runs up and down on an empty database and on a copy of the corpus.

## Test plan

Written at G3.

## Status

- **Species, 2026-12-16:** 10 species added retired (7 Habitat, 2 Inverts, 1 GULF_Inverts) and
  `--rematch` run: 3,869 of the 3,872 unmatched observations now have a species, and NCMPA's 35 adult
  market squid moved off the eggs. Left: 3 fish rows with no name and a code that is not a fish.
- **Sessions without a transect, 2026-12-16:** 250 imported sessions, now 6. CIMPA lines built from
  the observations: 31 in 2005, 158 in 2006 (28 dives added), 1 in 2009 (a single observation); every
  CIMPA session is linked, and a second run adds nothing. Verified on this database only: the loader
  has no database-tier test. Left: 6 sessions (80 observations) in CCMPA 2008, CIAP 2015D and 2016E
  naming a line their dive's record does not have, and SALT 2's 2 rows with no line.
- **Whole folder with observations (R17-R23), 2026-12-16:** loaded into this workspace's database with
  `--package`. 16 files imported, 4 skipped as the manifest says. 526,570 observations in 16 projects
  (CCMPA 2007-2009, CIAP 2014A-2016E, NCMPA 2014 and 2015, CIMPA 2005, 2006, 2009 and 2014, and SALT 2
  and 3's observations); 4,316 sessions, all but 254 on a transect of their own dive; 20 processors added
  as disabled users. 1,373,085 more position seconds and 1,677,602 CTD seconds. Not imported, reported instead: 3,872
  observations whose species MARP's lists lack, kept with the file's code and name.
- **Gate:** implementing R10–R16 (the experimental map, and three more files). R1–R9 verified — results in `.marp/verification.md`.
- **Three more files (R13–R16), 2026-12-15:** loaded into this workspace's database. MBNMS 2013: 12 dives, 14
  transects, 100,211 positions, 122,654 CTD. NOAA Express 2018: 37 dives, 35 lines, 150 transects (all inside
  their line), 390,144 positions, 463,777 CTD; all 157 of its MARP sessions linked. OCNMS 2019: 5 dives, 20
  lines, 19 transects (17 inside a line), 82,252 positions recalculated from UTM zone 10 (now 48.10-48.17 N,
  125.03-125.18 W), 87,339 CTD. The UTM conversion reproduces MBNMS's stored lat/lon and OCNMS's wrong ones
  (zone 11) to under a centimetre. Reported, not loaded: two NOAA lines with no name (dives 9, 26), one OCNMS
  stop and one sample outside any transect. MBNMS site codes AA, DV, PL, PP, PS have no names yet.
- **Map (R10–R12), 2026-12-15:** `frontend/apps/dashboard/dive-map.html`, linked from the
  dashboard; routes in `routes/position.routes.js` over `repository/position.repository.js`.
  Checked by hand in a browser on this workspace's server: CAMPA 2024 and SALT 7 draw, a dive
  opens with its transects, transits draw dashed, and a click on a transect reads the ROV's time,
  position, depth and altitude at that second. Added the same day: GEBCO bathymetry as a base map,
  NOAA NCEI's DEM hillshade as a relief overlay, and CDFW's California MPA boundaries (ds582, as of
  2019-01-01) as an overlay coloured by type, fetched from those services in the browser. Then: a
  depth layer colouring tracks by the ROV's own depth (viridis, 2nd–98th percentile scale);
  observations drawn on an open dive once zoomed in (zoom 16+), placed by a new
  `GET /api/v2/position/dives/:diveId/observations` (`observations:read`) at the transect's date +
  `tc`, nearest position within 5 s; and several projects shown at once (all 12: 321 dives,
  1,891,677 seconds, drawn together). Each observation's popup links to the Mosaic's video page
  (`marp-mosaic-review/inspect.html`, the same window the Mosaic uses) opened at that observation;
  checked to resolve the right dive, line and session, not watched playing — that needs a Jellyfin
  sign-in. Habitat is drawn as a range, not a point (decided 2026-12-15): from `tc` to `etc` along the
  ROV's track, coloured by substrate; `D.HH:MM:SS` past midnight is read as the next day. Habitat
  with no `etc` (537 of 28,069 linked) and Substrate60Second stay points. Not yet: an automated test of the routes, and
  `npm run docs:build` for the new routes.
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
