---
task: MarineAppliedResearch/MARP#40
repos: [marp-api, marp-file-server]
status: implementing
needs: []
---

## Goal

MARP keeps its map tiles on the MARP File Server, and the admin page has a File storage section.

## Requirements

- **R1** — With `MARP_FILES_URL` and `MARP_FILES_KEY` set, tiles are stored on the file server and
  none on this disk. Without them, MARP keeps tiles itself, as before.
- **R2** — The limit is the one already set on the admin page. The file server removes the oldest
  past it. A limit changed while it is down applies when it is back.
- **R3** — Maps keep drawing while the file server is down.
- **R4** — Browsers go on asking MARP at the same addresses and MARP passes tiles on. With a public
  https address set on the admin page, MARP sends browsers to the file server instead.
- **R5** — The admin page has a File storage section: the file server's state, who sends files to
  browsers, the tile limit, and the other storage cards.
- **R6** — Tiles already kept can be copied over, each one checked, leaving the originals.
- **R7** — `GET /auth/principal` tells the file server who a sign-in belongs to.

## Open assumptions

- [x] **A1 · architectural · blocking** — answered 2026-12-29: pass files through MARP now, and
  have sending them straight from the file server available for when it has its own port and
  certificate.

## Status

- **Gate:** implementing
