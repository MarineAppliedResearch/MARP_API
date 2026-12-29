---
task: MarineAppliedResearch/MARP_API#418
repos: [marp-api]
status: implement
needs: []
---

## Goal

Replace the old video processing GUI one step at a time (#418, settled plan in its comments).
**Step 1:** a start screen where a biologist picks a project, dive, line and session types,
creates or resumes their sessions, picks the recording, and opens the video on it. The video
page can then annotate a brand-new session that has no observations yet.

## Requirements

- **R1** — Start screen at `/apps/dashboard/annotate.html`, linked from the dashboard: project from a list, dive and
  line typed (no dependence on position data), one or more session types ticked from every type
  in use.
- **R2** — For each ticked type, the signed-in person's own session on that project, dive and
  line is resumed if one exists; otherwise a new one is made with `POST /api/v2/session`
  (lineId `dive_line`, as the old program builds it). One session per type.
- **R3** — The recording is picked by searching the video server by name. A resumed session
  offers the video it was last working in.
- **R4** — Start opens the video page on that recording with the sessions handed to it.
- **R5** — The video page offers the handed sessions when a box is drawn, even when they have
  no observations in this video yet.
- **R6** — The server lets a new observation join a session that has no observations in that
  video yet (it used to refuse: "Session N has no observations in this video").

## Decisions

- One session per type, as now (Isaac, 2026-12-29).
- Uses the v2 routes the old program already uses (Isaac, 2026-12-29).
- Dive and line do not come from position data (Isaac, 2026-12-29).

## Open assumptions

- [x] product/UI — The processor is the signed-in person, not picked from a list. MARP has
  real accounts; the old program's "who am I" dropdown was on the leave-behind list. Not blocking.
- [x] product/UI — Resuming reuses only the person's own session for a type; another
  processor's session on the same line is never joined (lines are processed separately, then
  compared). Not blocking.
- [x] product/UI — The page lives in the MARP dashboard, not the Mosaic app ("Mosaic review is
  only for the Mosaic", Isaac, 2026-12-29), and is built from the dashboard's shared shell and
  components in `ml-dashboard/screens.css`, as Reports and Positional are.
- [ ] data-meaning — Frame numbers on new observations still assume 25 fps, as every
  hand-made MARP observation does today. Changing that changes what the `frame` column means
  for new rows; to settle with Isaac before step 3. Not blocking step 1.
- [ ] behavioural — `Other` and `InvertGULF` have no species list. Which list do they open?
  Not blocking step 1.

## Out of scope for step 1

The species picker window (step 3), the data screen (step 4), placing windows on monitors,
the checks, and the reports.
