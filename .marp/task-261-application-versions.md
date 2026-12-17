---
task: MarineAppliedResearch/MARP_API#261
repos: [MARP_API, VIDEO_PROCESSING_GUI]
status: implementing
needs: []
---

## Goal

When the annotation GUI opens, it asks MARP whether a newer version has been released,
and tells the processor if so. Today it asks `api.chicosystems.com`, which no longer
exists, so the check times out after two seconds and nobody is ever told about an update.
MARP keeps the latest released version of each application, and an administrator sets it
when a release goes out.

## Requirements

- **R1** -- MARP stores, per application, the latest released version, when it was set,
  and optionally release notes and a download location. A new application needs a record,
  not a code change. It survives restarts (PostgreSQL, through a migration).
- **R2** -- Only an administrator can create or change an application's latest version.
  The GUI's own token cannot.
- **R3** -- `GET /api/v2/applications/:appId/version?current_version=7.4.1` returns the
  application, its latest version and, when `current_version` is given,
  `update_available`: true only when the latest version is strictly newer.
- **R4** -- Versions are dotted numbers (`7`, `7.4`, `7.4.1`, up to four parts). Missing
  parts count as zero, so `7.4` equals `7.4.0`. Anything else is a 400, never a guess.
- **R5** -- An unregistered application is a 404 that says so, with no update claimed.
- **R6** -- OpenAPI documents both routes, the response, and who may call them.
- **R7** -- GUI: the startup check calls the new route on the GUI's configured MARP API
  address, reads `data/version.txt`, parses the JSON, and shows the existing popup only
  when `update_available` is true.
- **R8** -- GUI: a timeout, an unreachable API, a 404 (including an API that does not
  have this route yet), or a malformed response is logged and otherwise ignored. Startup
  is never blocked; the two-second timeout stays.
- **R9** -- The inference worker's release registry and updater are untouched.

## Open assumptions

- [x] **A1 · security/permissions · blocking** -- answered 2026-12-15: any valid token,
  no particular permission. The GUI's existing tokens work with no re-grant; anonymous gets 401.
- [x] **A2 · security/permissions · blocking** -- answered 2026-12-15: publishing is gated on
  the existing `admin` permission. No new permission key.
- [x] **A3 · behavioural · blocking** -- answered 2026-12-15: the admin route only, called by
  hand at release time. No script, nothing seeded; the GUI stays silent until a version is
  published.
- [ ] **A4 · product/UI · non-blocking** -- The popup keeps its current wording,
  including "Check For New AutoHotKey Script!". Kept as is unless told otherwise.
- [ ] **A5 · environment · non-blocking** -- Processors run 7.4.1 against production
  (API 5.0.1), which will not have this route until production is next promoted. Until
  then the new GUI check gets a 404 and stays silent (R8). Nothing here changes
  production.

## Decisions

- **2026-12-15** -- Application id stays `Video_Processing_GUI`, the name the GUI already
  sends.
- **2026-12-15** -- `addUse` (the old usage telemetry to chicosystems) is out of scope, as
  the issue says. It keeps failing quietly.

## Plan

1. Migration: `application_versions` table (`app_id` unique, `latest_version`,
   `release_notes`, `download_url`, timestamps).
2. Model, repository, service (version parsing and comparison), routes with OpenAPI.
3. Jest tests for R2-R5 in the matching test group.
4. GUI: replace `getLatestAppVersion` / `checkForLatestVersion` in `Functions.cs`;
   unit test for the response handling.

## Acceptance criteria

The checklist in the issue.

## Test plan

Written at G3.

## Status

- **Gate:** implementing.
