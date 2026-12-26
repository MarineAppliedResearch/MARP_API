/**
 * A run's time left is the pace its pieces run at, not its age (#268).
 *
 * CAMPA 2026-B three-species read "≈ 214h 29m left" while generic-starfish on the same
 * survey read 45h: its first piece had run days earlier, before it sat queued behind
 * other models, and the estimate divided frames done by the time since then. Here a run
 * whose first piece started five days ago has finished pieces that each took fifteen
 * minutes for 7,500 frames, two running and three pieces' worth of frames to go -- so
 * twenty-three minutes, where the age-based measure said forty hours.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const HOUR = 3600000;
const NOW = Date.now();
const at = (hoursAgo) => new Date(NOW - hoursAgo * HOUR).toISOString();

const RUN = {
  key: '75:244', kind: 'inference', is_run: true, project_id: 75, survey: 'CAMPA 2026-B', ml_model_id: 244,
  model: 'CAMPA-three-species', state: 'running', pieces: 12,
  states: { queued: 2, leased: 2, succeeded: 8, failed: 0, cancelled: 0, interrupted: 0, expired: 0 },
  // 8 done at 7,500 frames; 2 running halfway; 2 waiting: 15,000 frames to go.
  frames_total: 90000, frames_done: 67500, frames_left: 22500,
  created_at: at(130), started_at: at(120), finished_at: null, last_activity_at: at(0.01),
  running_on: ['ABYSS'],
  // The last four finished in the last six hours, fifteen minutes each.
  pace: { frames: 30000, seconds: 3600, pieces: 4 },
  dives: { total: 3, done: 2, running: 1, queued: 0, failed: 0, cancelled: 0 },
  lines: { total: 6, done: 4, running: 1, queued: 1, failed: 0, cancelled: 0 },
  job: null,
};

const ANSWERS = {
  listRuns: async ({ active } = {}) => {
    const runs = active === false ? [] : [RUN];
    return { runs, total: runs.length, active_total: 1, finished_total: 0, limit: 50, offset: 0 };
  },
  runPart: async () => ({ run: RUN, dives: [] }),
  listJobs: async () => ({ jobs: [], total: 0, limit: 50, offset: 0 }),
  listSessions: async () => [],
};

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((done) => setTimeout(done, 20)); };
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

test('a run queued for days but running fast reads minutes left, from its pieces\u2019 own pace', async () => {
  const { document, close } = await drawScreen('inference.html', ANSWERS);
  try {
    await settle();
    const row = document.querySelector('[data-run-row="75:244"]');
    assert.ok(row, 'the run is listed');
    // 22,500 frames at 3,600 s per 30,000 frames, shared by the two running: 1,350 s, 22.5 min.
    assert.match(text(row), /≈ 23m left/, `the row reads 23 minutes left: ${text(row)}`);
    assert.doesNotMatch(text(row), /\d+h/, 'and no hours, which the run\u2019s age would have given');
  } finally {
    close();
  }
});
