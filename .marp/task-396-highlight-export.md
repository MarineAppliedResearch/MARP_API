# Task: export a session's highlights as one video

MARP_API#396, with MarineAppliedResearch/VIDEO_PROCESSING_GUI#298 for the buttons.

## Requirements

- **R1** Every species list the GUI records against (Fish, Inverts, GULF_Fish,
  GULF_Inverts, Habitat, Substrate_60Seconds, MarineDebris) has one **Highlight** item,
  taxserial 999990, with no tab and no home order so the GUI draws no button for it.
  Added by migration; running it twice adds nothing. *(tests/highlight-species)*
- **R2** `GET /api/v2/sessions/:sessionId/highlights/video` returns every Highlight in
  the session, cut from its video and joined in time order, as one MP4.
  Requires `observations:read`. *(tests/highlight-export, highlight-export-real)*
- **R3** A clip runs from the TC's video position (`mediaPosition`) to its ETC, the ETC
  turned into a video position by the clock time from `actualPosition`, with a day added
  back past midnight -- the GUI's Go-to-ETC arithmetic. *(highlight-export)*
- **R4** Fast cut: stream copy, so a clip starts at the keyframe before its TC and ends
  at its ETC. The dive videos checked have a keyframe every 10 s, so a clip can start up
  to 10 s early. Audio kept where there is any. *(highlight-export-real: duration and streams)*
- **R6** The video is the media-server item the highlight was recorded in; only without
  one, or when it has gone, is it found by `video_source` exactly. *(highlight-export)*
- **R5** Refusals, each named: no session, no highlights, a highlight with no ETC or one
  that ends before it starts (the whole export is refused), a video the media server does
  not match exactly. The media server's token never appears in an error. *(highlight-export)*

## Decisions (answered by the human, #396)

- Cut in the API and downloaded by the GUI.
- A highlight is a species entry named "Highlight" for now, not a new column. Reports
  will list it with the species until told to leave it out.
- Several highlights export as **one** file; every highlight in the session is exported.
- Plain video, fast cut, audio kept.
- Only media-server video can be exported; the GUI greys Export out for a local file.

## Open assumptions

- [x] `data-meaning` Time order is `observed_at` where set, else video name then
  position. Not blocking: one session's highlights are normally one or two videos.
- [x] `environment` ffmpeg must be installed where the API runs (it already must be, for
  thumbnails). CI has none, so `highlight-export-real` is excluded there and run with
  `npm run test:clips`.
