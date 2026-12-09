/**
 * The Datasets build flow says what the build will be scored on, before it is started.
 *
 * #268 R6 and A10. A build sends held-out dive-lines to test and picks validation lines to
 * cover the species. A selection with no held-out line, or a species with no validation
 * tracks, is something to know before queueing hours of extraction -- so the estimate's
 * `held_out` and `notes` are shown beside the image count.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

/** The estimate for the real CAMPA group-1 selection, near enough. */
const WITH_HELD_OUT = {
  observations: 1404,
  images: 38312,
  every_frame: 38312,
  per_split: { train: 30000, eval: 4546, test: 3766 },
  per_class: [],
  held_out: {
    observations: 229,
    lines: [
      { project_id: 67, year: 2024, dive: '13', line: '350' },
      { project_id: 67, year: 2025, dive: '20', line: '4' },
    ],
    message: null,
  },
  validation: { missing: [{ species_id: 423, comname: 'Fragile pink urchin', reason: 'all on one line' }] },
  notes: 'No validation tracks: Fragile pink urchin, all on one line.',
};

/** A selection that touches no held-out line. */
const WITHOUT_HELD_OUT = {
  ...WITH_HELD_OUT,
  per_split: { train: 30000, eval: 8312 },
  held_out: { observations: 0, lines: [], message: 'No observation in this selection comes from a held-out dive-line.' },
  validation: { missing: [] },
  notes: 'No observation in this selection comes from a held-out dive-line.',
};

/** The Datasets screen with one query added through Duplicate setup, the estimate settled. */
async function withEstimate(estimate) {
  const screen = await drawScreen('datasets.html', {
    listDatasets: async () => [],
    mosaicCounts: async () => ({ promoted: 1404 }),
    mosaicFacets: async () => ({ species: [], session: [{ value: 9, label: 'Dive 13', count: 1404 }] }),
    mosaicPages: async () => ({ pages: [{ rows: [] }] }),
    mosaicFrames: async () => ({ observations: 1404, keyframes: 2808, frames: 38312 }),
    estimateDatasetBuild: async () => estimate,
  });

  screen.document.dispatchEvent(new screen.window.CustomEvent('marp:duplicate-dataset-setup', {
    detail: { jobId: 21900, name: 'Group 1', subsets: [{ filters: { session: [9] }, split: 'train' }], sampling: null },
  }));

  for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

  return screen;
}

test('R6: the held-out lines and a species with no validation are shown before the build starts', async (t) => {
  const screen = await withEstimate(WITH_HELD_OUT);
  t.after(screen.close);

  const said = screen.document.querySelector('[data-build-estimate]').textContent;

  assert.match(said, /Held out for testing: 229 tracks on 2024 dive 13 line 350, 2025 dive 20 line 4/);
  assert.match(said, /No validation tracks: Fragile pink urchin, all on one line\./);
});

test('R6: a selection with no held-out line says so, and lists none', async (t) => {
  const screen = await withEstimate(WITHOUT_HELD_OUT);
  t.after(screen.close);

  const said = screen.document.querySelector('[data-build-estimate]').textContent;

  assert.match(said, /No observation in this selection comes from a held-out dive-line/);
  assert.doesNotMatch(said, /Held out for testing/);
});
