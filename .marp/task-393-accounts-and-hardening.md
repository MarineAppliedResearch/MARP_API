# #393 — Making the Dive map and live view work under real accounts

Status: **parked 2026-12-17** -- "I don't really care about permissions right now. We'll worry about that later." The rollout work is in `.marp/task-393-rollout.md`. Section 3 below is superseded by it; section 2's live-view defects stand.

Refs MarineAppliedResearch/MARP_API#393.

## What is there today

**Signing in.** People sign in with a username and password, and the browser holds a session
cookie. Workers and other programs use a service token instead. Both end up as one "caller"
with a list of permissions (`middleware/resolve-principal.middleware.js`).

**Permissions apply to the whole of MARP.** There are 24 of them (`projects:read`,
`observations:read`, `jobs:write` and so on), granted to each user directly. There are no
roles, and **nothing in MARP limits a person to particular projects.** Anyone holding
`observations:read` can see every project's observations: in the Mosaic, the ML dashboard,
the Dive map and the desktop GUI.

So "this account sees only these projects" is new for **all of MARP**, not only for the map.
If only the map checked it, the same observations would still be readable through the Mosaic
and the observation routes.

**The Dive map today:**

- The page needs a login (`app.js`, `/apps/dashboard`).
- Each map route asks for `projects:read` or `observations:read` (`routes/position.routes.js`).
- The browser says which projects it wants (`project=1,2`), and the server returns them
  without checking anything further.
- Individual dives are fetched by number (`/dives/:diveId/track`), and any number works.

## What needs doing

### 1. Project access, for all of MARP

**Proposal: one gate that decides which projects a caller can see.**

- A new table, `project_members`, has one row per user and project, with a level: *view* or
  *edit*.
- Each user also gets a flag that says *every project*. Admins have it, and so does anyone who
  should see everything.
- A single function, `projectsVisibleTo(caller)`, returns either "all" or a list of project
  ids.
- Every query that reads project data narrows by that list in the **repository**, not route by
  route. That way a new route cannot forget to check.

**Routes that reach project data.** Counted from the routes files:

| Area | Routes | How a row reaches its project |
| --- | --- | --- |
| Dive map and live view | 9 + live stream | projects and dives directly |
| Observations | 18 | observation → session → project |
| Sessions, projects | 16 | directly |
| Mosaic review and commit | several | observation → session |
| Keyframes, thumbnails | 4+ | keyframe or observation → session |
| Datasets | 58 | a dataset can mix observations from many projects |
| GPU jobs | 37 | job → session → project |
| Reports and views | several | the SQL views join projects |

**Things to get right:**

- **A project you cannot see answers "not found", not "forbidden".** Otherwise MARP tells a
  caller which project ids exist. *(This is a recommendation.)*
- **The desktop GUI uses the same API**, so it gets narrowed automatically. It needs checking
  to make sure it copes with a shorter project list and with "not found".
- **Workers** carry a service token, not a user. They process whatever job they are handed. The
  check belongs at *scheduling*: a user can queue jobs only on projects they can edit.
- **Species, models and vocabularies stay shared.** They are tools rather than survey data.
  *(Question 3.)*
- **Admin screen.** Granting projects to a user needs a page. It fits the admin panel
  (MARP_API#69). Until that page exists, it can be a script.

### 2. The live view under real accounts

These are real defects, found by reading `service/live-map.service.js` and the page:

- **The stream checks the login only when it opens.** If someone logs out, has their password
  reset, has their account disabled or loses the permission, the open stream keeps sending
  until the tab closes. **Fix:** remember who opened each stream and re-check every few
  seconds, inside the tick that already runs. Close the stream when the check fails.
- **A stream with no project chosen sends every project's activity.** That covers the pieces
  being processed (worker, model and where the ROV is) as well as the new observations. **Fix:**
  always narrow to `projectsVisibleTo(caller)`, whatever the page asks for.
- **When a session ends, the page goes quiet instead of saying so.**
  - The browser's stream gives up for good on a 401, so the Live button stays lit and shows
    nothing.
  - Ordinary map requests show `failed (401)`.
  - **Fix:** both send the person to sign in again, with a plain message.
- **There is no limit on streams per person.** Every open tab is a connection the server
  keeps. A small cap, say five per user with the oldest closed first, keeps forgotten tabs
  from piling up. The database work per tick is shared, so the cost is connections, not
  queries.
- **Live state lives in one server process's memory.** A worker's report reaches the process
  that receives it, and only viewers connected to that same process see it. That is correct
  while production runs one Node process, and wrong behind a load balancer with several.
  *(Question 5.)*

### 3. Getting it onto production without fixing things there

Production is 698 commits behind `develop` and has 119 migrations to run. The map is one
small part of that. Here is what the map and live view in particular need on the day:

- **Migrations that change existing production data.** `duplicate-projects-become-one` merges
  duplicate project rows. Before production, run it against a **copy** of production with the
  check script that already exists (`scripts/verify-migrations-on-copy.js`). Doing that has to
  be part of the plan, not something remembered later.
- **The survey data gets there privately.** It never goes on GitHub. The loader
  (`scripts/load-position-data.js`) runs on the production machine against files copied there
  by hand. That needs a written runbook: which files, which command, and what counts it
  should report.
- **Video clocks.** The ROV appears on the map only for videos whose recording start time is
  set. That is `scripts/survey-timecode-sync.js`, which also has to run on production.
  Without it, the live panel says *"its video has no clock set"* for every piece.
- **Workers.** A worker installer with live reporting is built from `develop` after the worker
  branch merges.
  - An older worker still works against the new MARP; it just does not report live.
  - A new worker against an older MARP notes "MARP does not take live reports" once, and
    carries on.
  - **How workers trust production's certificate is open.** Here they are pointed at the
    self-signed development certificate. *(Question 5.)*
- **Map tiles and Leaflet load from the internet.** That is fine as long as the people
  viewing have internet access.

### 4. Tests that are missing

- No test checks that the map routes or the live stream **refuse** a caller without the
  permission. They need one now.
- Once project access exists, each area in the table above needs a test that a user with
  project A **cannot** read project B through it. That means two seeded users, the same
  request, and different answers.
- One browser test where two accounts open the Dive map and see different projects, the live
  view included.
- `tests/gpu-observation-ingest.test.js` was not run on this branch, because jobs were queued.
  Run it before the branch merges.

## Rough order

1. **The live-view defects in section 2.** These are small, and they do not wait on the
   questions below. The narrowing simply starts as "every project" until section 1 exists.
2. **Project access** (section 1): the table, the gate, then each area with its "cannot read
   project B" test. This is the bulk of the work.
3. **The admin screen or script** for granting projects.
4. **The production runbook** (section 3), checked by running it end to end on a copy of
   production.

## Open questions

- [ ] **Q1 · security/permissions · blocking** — Is the project the unit of access, with two
  levels, *view* and *edit*, plus an "every project" flag for admins? Or do you need groups,
  such as an agency or a team, that hold projects?
- [ ] **Q2 · destructive/behavioural · blocking** — On rollout, does every existing account
  keep every project, so nothing changes until you narrow someone? Or does everyone start
  with nothing until granted? *Recommendation: keep everything.* Starting from nothing locks
  everyone out on the day.
- [ ] **Q3 · data-meaning · blocking** — Datasets and models are built from several projects.
  Who can see a dataset that mixes A and B?
  - *Recommendation:* only someone who can see all of its projects.
  - Models and species lists stay visible to everyone, because they are tools.
- [ ] **Q4 · scope · blocking** — Is this all of MARP now (Mosaic, ML dashboard, GUI), or the
  map first? *Recommendation: all of it through one gate.* A map-only check leaves the same
  data readable next door.
- [ ] **Q5 · environment · blocking for section 3 only** — How does production run?
  - One Node process, or several?
  - Behind a proxy (IIS, nginx), or reached directly?
  - With what certificate, and how will workers trust it?
- [ ] **Q6 · product · non-blocking** — Who sees the live worker activity: anyone who can see
  the project, or only people with `jobs:read`? *Recommendation:* anyone who can see the
  project sees the ROV and new observations, and only `jobs:read` sees the worker's name.
