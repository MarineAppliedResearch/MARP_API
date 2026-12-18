---
task: MarineAppliedResearch/MARP_API#393
repos: [MARP_API, marp-inference-worker]
status: implementing
needs: []
---

## Goal

A model's results reach MARP as the worker finds them, not when a piece of video finishes,
so the Dive map's live view shows each observation within seconds of the worker making it,
and the ROV moves smoothly at the speed the video is actually being processed.

## What the worker does now (read from the code)

- **Species (tracking engine).** An animal becomes an observation when its track ends: when
  ByteTrack has not seen it for `track_buffer` frames (240, about 10 s of video). The engine
  reduces that one track to keyframes and writes its row **at that moment** to a results file.
  The file is handed over only when the piece ends, and MARP ingests it then. So the
  observations already exist one at a time on the worker; only the hand-over is batched.
- **Habitat.** Frames are scored as they are read, but the stretches are decided once, at the
  end, from every score: averaged over `average_s`, broken where a substrate drops below its
  cut-off, bridged over gaps up to `bridge_s`, and dropped when shorter than `min_stretch_s`.
  A stretch is only certain once the video is `bridge_s` plus half the averaging window past
  its end.
- **Progress** reaches MARP in the heartbeat every 10 s.
- **Ingest** happens once per attempt, from its artifact, guarded so an attempt is ingested
  once. A stopped attempt's observations are kept and the job resumes with the rest of its
  range; a failed attempt's are not ingested and the retry runs the range again.

## Design

- **Transport: the worker posts to MARP, MARP pushes to the map.** A new worker route,
  `POST /api/gpu/attempts/:id/live`, called about once a second while a piece runs. Not a
  WebSocket: the worker already speaks HTTPS to MARP and nothing else, a short POST each
  second costs well under a second of delay, and a held-open socket from a volunteer's
  machine is one more thing to reconnect and lease-check. MARP passes what arrives straight
  to the open maps over the existing `/api/v2/position/live` stream, rather than waiting for
  its 3-second read.
- **Each report carries** a sequence number (so a resend inserts nothing twice, as
  `/events` does), the frame reached and the processing speed, and:
  - *finished* observations: each species track that ended, as the row the results file
    gets, and each habitat stretch once it is certain;
  - *provisional* marks: the animals being tracked right now (track id, class, first frame)
    and each habitat stretch still growing (substrate, start, how far it has got).
- **Finished observations are written as real observations at once**, through the same
  code the end-of-piece ingest uses, recording the attempt and the track (or stretch) they
  came from. Their thumbnails are queued at once too.
- **The piece's end still hands over the results file**, which stays the record. Its
  ingest adds only what the live reports did not already write, matched on attempt plus
  track id (species) or attempt plus substrate and start frame (habitat). A piece whose live
  reports all arrived adds nothing.
- **Provisional marks are never written to the database.** They go to the open maps only.
- **The ROV** is placed from the frame in the last report, about once a second, and the map
  moves it along the dive's track at the reported speed between reports, easing faster or
  slower when a report shows it ahead or behind.
- **Old workers keep working.** A worker that does not send live reports is ingested at the
  end exactly as now; a worker meeting an older MARP (404) sends its results at the end.

## Requirements

- **R1** — A species observation is in MARP within a few seconds of its track ending on the
  worker, with its keyframes, and is not duplicated by the end-of-piece ingest.
- **R2** — A habitat stretch is in MARP within a few seconds of becoming certain, and the
  end-of-piece ingest produces the same stretches it would have without live reporting.
- **R3** — A resent live report changes nothing.
- **R4** — The Dive map shows each finished observation as it arrives, and each provisional
  mark (animal being tracked, habitat stretch growing) faded, replaced by the finished one.
- **R5** — The ROV moves continuously along the dive's track at the processing speed.
- **R6** — A worker without live reporting is ingested as it is now.
- **R7** — The worker change ships as a new installer, built locally from develop.

## Open assumptions

- [x] **blocking · data meaning · destructive operations** — A piece that fails or is taken
  back after its live reports wrote observations. Proposed: keep them, and resume the retry
  from the last frame reported, as a stopped piece resumes now. The alternative is to remove
  them and run the whole piece again. Keeping loses no work but cuts any animal on screen at
  the failure into two observations; removing them deletes rows that may already have been
  looked at.
- [x] **blocking · product/UI** — Show provisional marks (an animal while it is being tracked,
  a habitat stretch while it is growing), knowing some vanish or change when finished: a
  track shorter than the minimum is dropped, a short habitat run is dropped or bridged.
  Proposed: show them faded.
- [x] **blocking · behavioural** — An animal becomes an observation about 10 s of video after
  it was last seen, because that is when its track ends. Proposed: leave the tracker's rule
  alone and rely on the provisional mark for the instant feedback. Shortening `track_buffer`
  would make observations arrive sooner but split one animal into several.
- [x] **cross-repository integration** — Worker work goes on its own branch off the worker's
  develop, not on `287-habitat-rules-reach-the-engine`, which holds the habitat rules fix.

## Decisions

- 2026-12-17, settled: all three proposals. A failed piece keeps its live rows and resumes
  from its `live_through_frame`; provisional marks are shown faded; the tracker's 10-second
  rule stays. Worker work is on `393-live-observations` off the worker's develop.
- Found while building: a piece whose every frame arrived live but which failed at the end
  (its results file, say) is marked succeeded rather than run again, because running it again
  would write every row twice and nothing is missing.

## Plan

1. Worker: report finished rows and provisional marks once a second while a piece runs.
2. MARP: the live route, idempotent by sequence, writing finished rows through the ingest
   code and recording attempt and track; the end-of-piece ingest skipping what is written.
3. MARP: push live reports to the open maps the moment they arrive.
4. Map: provisional marks, finished observations, and the ROV moving along the track.
5. Build the worker installer locally, install it, and try it on the CAMPA 2025 runs.
