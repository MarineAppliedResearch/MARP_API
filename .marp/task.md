---
task: MarineAppliedResearch/MARP#40
repos: [marp-api]
status: implementing
needs: []
---

## Goal

MARP keeps all its large files on the MARP File Server when one is set up.

## Requirements

- **R1** — Thumbnails, full frames, species pictures, raw ROV files, models, datasets, dataset crops
  and GPU files are stored, read, sent and removed through one module, on the file server or on
  this disk.
- **R2** — Without a file server, everything works as before.
- **R3** — A file not copied over yet is still found in its old folder. New files never go there.
- **R4** — Only thumbnails and full frames may be removed for space. Everything else is kept for good.
- **R5** — The file server keeps pictures to the admin page's limit, and MARP's rows say which went.
- **R6** — A file server that is down is never taken for a missing file. Pages answer 503.
- **R7** — GPU workers need no change: MARP passes uploads and downloads through, whole or in part.
- **R8** — Files already here can be copied over, each checked, with nothing deleted.
- **R9** — A database dump holds its pictures, wherever they are.

## Open assumptions

- [x] **A1 · scientific or data-meaning · blocking** — answered 2026-12-29: only files that can be
  rebuilt are removed for space.
- [ ] **A2 · architectural · non-blocking** — GPU workers go on talking only to MARP. Fetching large
  files straight from the file server can come later, in the worker.
- [ ] **A3 · performance · non-blocking** — looking inside a dataset fetches the whole archive once,
  into a cache of 20 GB on the MARP machine.

## Status

- **Gate:** implementing
