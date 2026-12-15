---
task: MarineAppliedResearch/MARP_API#385
repos: [MARP_API]
status: implementing
needs: []
---

## Goal

The Inference page's **Projects** filter stops breaking the layout. Today it is an
expanded list of every Jellyfin project (18 at the moment), open by default and laid out
in place, so it pushes the whole "Find videos" panel down.

## Requirements

- **R1** -- Projects is a dropdown: closed when the page opens, and when opened its list
  sits over the page instead of pushing anything below it.
- **R2** -- More than one project can be ticked, as now.
- **R3** -- A search box at the top of the open list narrows it by project name as you
  type. A search that matches nothing says so. Searching never changes what is ticked.
- **R4** -- Closed, it shows the ticked projects by name, on one line that does not grow
  the control (the full list in its tooltip); "None" when nothing is ticked.
- **R5** -- It closes on a click outside it and on Escape.

## Open assumptions

- [ ] **A1 · product/UI · non-blocking** -- Only Projects changes, as the issue says.
  The Dives filter beside it is the same control but already closed by default; it can
  get the same dropdown later if wanted.

## Out of scope

The Dives filter, the video list, the Datasets page's species picker (which shares the
`.multi-pick` style and is unchanged).
