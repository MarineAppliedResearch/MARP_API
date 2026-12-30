# Task: the video page as a polished annotation player (#415)

Issue: MarineAppliedResearch/MARP_API#415. Branch: `415-video-page-redesign`, from `develop`.

## Requirements

- **R1 Side panel (desktop).** The annotations in this video listed to the right of the picture,
  each a colour dot, name, observation id and time; clicking one goes to it and selects it.
  The selected annotation's properties below the list. Open by default, folds away with one
  button, and the choice is remembered.
- **R2 Properties.** Everything today's observation panel has (species and colour, ids,
  session, editable count, keyframes as jumps, review, Change species, Set end here, Use this
  frame for the Mosaic picture, Merge, Delete), plus confidence for a model's detection and
  who found it. Restyled after the mockup.
- **R3 Save state, not a Save button.** "Saving…", "Saved" or "Not saved" where the mockup has
  "Synced to MARP".
- **R4 Annotation timeline.** A lane of markers along the video, one per observation at its
  start, in its colour; click to go there. It sits with the habitat strip above the scrub
  bar, in the same visual language, and both go fullscreen with the player.
- **R5 Phone.** Portrait: picture on top, timeline and controls under it, the panel filling the
  rest instead of empty black. Landscape: the picture gets the width; the panel opens as a
  sheet. Nothing cut off; targets sized for a finger; boxes can be drawn, moved and resized
  comfortably by finger.
- **R6 ShuttleXpress.** Through WebHID in Chrome and Edge, in MARP's video page: jog wheel a
  frame per click, shuttle ring speed both ways (released pauses), five buttons configurable
  from a list of actions, with defaults. Never acts twice on one input when Contour's driver
  also sends keystrokes; says so if the device cannot be opened.
- **R7 Button set-up follows the person.** Saved on their account (`user_preferences`,
  `/api/v2/me/preferences/:name`), not the browser.
- **R8 Nothing lost.** Every behaviour listed under "Keep everything the current page does"
  in #415 still works.

## Open assumptions

- [x] product/UI: desktop panel open by default, can be folded away, remembered — Isaac, 2026-12-29
- [x] architectural: ShuttleXpress lives in MARP's video page, not the player package — Isaac, 2026-12-29
- [x] database/schema: button set-up stored per account, new `user_preferences` table — Isaac, 2026-12-29
- [x] product/UI: buttons configurable; Contour driver is installed on review machines — Isaac, 2026-12-29
- [x] product/UI: boxes drawable on a phone — Isaac, 2026-12-29
- [x] product/UI: panel keeps today's fields plus confidence and who found it — Isaac, 2026-12-29
- [ ] environment (not blocking): how Contour's driver and WebHID behave together on a review
  machine can only be found on one; the page detects and reports what it can.
