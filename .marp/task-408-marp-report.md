---
task: MarineAppliedResearch/MARP_API#408
repos: [MARP_API]
status: design
needs: []
---

## Goal

MARP writes a whole survey report, not only its tables. First it recreates the CDFW North
Coast 2017 ROV final report page for page from the NCMPA 2014 and 2015 records MARP holds, so
every table, figure and paragraph can be checked against the published one. Then the same
template produces a MARP-branded report for any cruise. Each section's prose comes from a
written prompt plus the exact MARP API calls it needs, so that later the Claude API can write
the report from MARP's data without anyone rewriting the prompts.

## Requirements

- **R1** — A report template is a checked-in file in MARP: an ordered list of sections, each
  naming the MARP report API calls it uses, the table or figure it draws, and a prompt for
  its prose.
- **R2** — A report page in MARP draws a template for the cruises chosen: cover, sections,
  numbered tables and figures with captions, laid out to print as a PDF from the browser.
- **R3** — The North Coast 2017 template holds every table and figure of the original, in
  order. One MARP cannot reproduce is shown as a box saying what MARP lacks, never left out.
- **R4** — Every prose section carries its prompt and its data inputs. The text shown is the
  text that prompt produced, together with which prompt version produced it. The text is kept
  in the git-ignored local folder, never in the repository or the database.
- **R5** — A side-by-side of every published table and figure against MARP's, kept in the
  git-ignored research folder, since the published pages are not ours to commit.
- **R6** — The same template, run on another cruise, gives a MARP-branded report with no
  North Coast wording left in it.

## Open assumptions

- [x] **A1 · product/UI · blocking** — answered 2026-12-27: recreate North Coast 2017.
- [x] **A2 · architectural · blocking** — answered 2026-12-27: inside MARP, not a local script.
- [x] **A3 · product/UI · blocking** — answered 2026-12-27: a prompt per section; the text
  is written now by following the prompts, and the Claude API runs them later.
- [x] **A4 · product/UI · blocking** — answered 2026-12-27: both outputs, the recreation with
  a side-by-side, then a MARP-branded report from the same template.
- [x] **A5 · architectural · blocking** — answered 2026-12-27: local files only. Prompts and
  inputs are checked in with the template; the text they produce stays in the git-ignored
  local folder, and nothing in MARP stores it.
- [x] **A6 · product/UI · blocking** — answered 2026-12-27: decide later, after the recreation.
- [x] **A8 · scientific · blocking** — what the North Coast line labels mean. Isaac did not
  know; settled from the report (Methods: transects placed on "transitional habitats found on
  the edges of the rocky reef"): a plain number is an index-site line, R and T are rocky-reef
  characterization lines (T the reef edge), S soft bottom, C canyon. Rocky reef = index + R + T,
  which gives the report's 18 rocky lines at Point St. George SMCA.
- [x] **A9 · database/schema · blocking** — answered 2026-12-27 (Isaac: "I don't know"; his
  earlier answer was to compute rather than store): a line's kind is worked out from its
  label in one shared function in the report service. No column, no migration.
  **Changed 2026-12-27** (Isaac: "if we have more information about the lines from these
  reports for our specific sites, add a column to keep track of the type"): `transects.line_kind`
  (index_site, rocky_reef, soft_bottom, canyon; null when nobody has said) with
  `line_kind_source`, filled for NCMPA 2014 and 2015 from the labels by migration
  `20261227010000-transect-line-kind`. Reports use the stored kind first and a query's `kinds`
  patterns only for lines with none stored.
- [x] **A10 · product/UI · blocking** — answered 2026-12-27: the published report's slips
  (Table 6 called Table 7, wrong appendix numbers) are corrected, not copied; the side-by-side
  notes each difference.
- [x] **A11 · architectural · blocking** — answered 2026-12-27 ("compute these things from
  MARP, not store them"): statistics are computed by the report queries when the report runs;
  the report's species groupings are defined in the template file, not in the database.
- [ ] **A12 · scientific · non-blocking** — which area Table 5 and the invertebrate densities
  used; MARP's rocky-reef area runs 4–12% high. Investigated during step 4, brought back.
- [ ] **A7 · scope · non-blocking** — the Claude API itself is not called in this task; only
  the prompts and their inputs are written and tested by hand.

## Decisions

- **2026-12-27** — Line kind from the label (A8, A9); statistics computed, groupings in the
  template (A11); text local only (A5).
- **2026-12-27** — One branch for the work stream (Isaac): `408-reports-and-dashboard`, which
  also carries the ML dashboard units and the Corrected count fix.
- **2026-12-27** — Line kinds are a query parameter (`kinds`, `onlyKinds`, group `linekind`),
  not built in: Hawaii and NOAA cruises also use "T" lines, meaning something else.
- **2026-12-27** — `GET /api/v2/reports/templates/:key/sections/:id/prompt` hands over a
  section's brief, prompt and already-run inputs: what a hand writer reads now and what the
  Claude API would be given later.

## Plan

1. Done: inventory in `.marp/local/report-research/north-coast-2017-inventory.md` (96 tables
   and figures: 11 ready, 66 close, 4 new query, 5 split, 7 impossible, 3 photos).
2. Done: A5–A11 settled.
3. Done: template format, report page (`report-document.html?t=north-coast-2017`) and the
   prompt route, with Results 3.1 (Table 1) and 3.2 (Table 2) end to end.
4. Every table and figure (R3), new queries as the inventory lists them.
5. Prompts and text for every prose section (R4).
6. Side-by-side against the published report (R5).
7. The MARP-branded report on the chosen cruise (R6).

## Acceptance criteria

To be written once the inventory is in.

## Test plan

Filled in at G3.

## Status

- **Gate:** implementing
- **Notes:** design settled 2026-12-27; implementing from step 3. Defects the inventory found
  in the existing reports and fixed as part of this task: "% at or over maturity" counts only
  bins starting at the maturity length; the Figure 5 preset leaves out gravel; the Figure 7
  and Table 4 presets use 100 m² transects where the report averages whole lines.
