/**
 * A video is started at a time, not at a frame nobody knows.
 *
 * The cards asked for "From frame" and "To frame". Isaac, 2026-12-10: the point was to
 * skip the slides at the start of some videos, "but there is no easy way to just know
 * exactly which frame". So a card takes a Start at time, sent as `start_seconds` for MARP
 * to convert at the video's own rate, and always runs to the end.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

/**
 * Plans one video with the given Start at, submits it, and says what happened.
 *
 * @param {Object} t - The test, for cleanup.
 * @param {string} typed - What goes in the Start at box.
 * @returns {Promise<{sent: Object[], status: string, card: Element, choice: Element}>}
 */
async function runWithStart(t, typed) {
  const sent = [];
  const screen = await drawScreen('inference.html', {
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
    listProjects: async () => [{ project_id: 44, name: 'CAMPA2019' }],
    listRunnableModels: async () => [{
      id: 91, name: 'CAMPA_GR1_TEST6-mixed', status: 'active', model_type: 'detection', artifact_sha256: 'a'.repeat(64),
    }],
    listModelSpecies: async () => [],
    listModelVersions: async () => [],
    listVideoLibraries: async () => [{ id: 'p1', name: 'CAMPA2019', childCount: 1 }],
    listVideoChildren: async (id) => (id === 'p1'
      ? [{ id: 'd1', name: 'Dive01', isFolder: true, childCount: 1 }]
      : [{ id: 'v1', name: '20190712_204529_Fwd', isFolder: false, path: '/a.mp4' }]),
    submitJob: async (body) => { sent.push(body); return { jobs: [{ id: sent.length }] }; },
  });
  t.after(screen.close);
  await settle();

  const { document, window } = screen;
  const choice = document.querySelector('[data-video-choice]');
  choice.querySelector('[data-start-time]').value = typed;
  document.querySelector('[data-add-targets]').click();

  const card = document.querySelector('[data-target]');
  const line = card.querySelector('[data-target-line]');
  line.value = '780';
  line.dispatchEvent(new window.Event('input', { bubbles: true }));

  const project = document.querySelector('[data-marp-project]');
  project.value = '44';
  project.dispatchEvent(new window.Event('change', { bubbles: true }));

  if (!document.querySelector('[data-model-config]')) {
    document.querySelector('[data-add-model]').click();
    await settle();
  }

  document.getElementById('runBtn').click();
  await settle();

  return { sent, status: document.querySelector('[data-fills="run-status"]').textContent, card, choice };
}

test('the card asks for a start time and no frames at all', async (t) => {
  const { choice } = await runWithStart(t, '');
  const labels = [...choice.querySelectorAll('.video-scope label')].map((label) => label.textContent.trim());

  assert.deepEqual(labels, ['Line', 'Start at']);
  assert.equal(choice.querySelector('[data-start-time]').placeholder, '0:00');
});

test('a start time is sent as seconds, for MARP to turn into a frame', async (t) => {
  const { sent, card } = await runWithStart(t, '0:45');

  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0].spec.range }, { start_seconds: 45 }, 'no frames, and no end: it runs to the end');
  assert.match(card.textContent, /From 0:45/, 'the plan card says where it starts');
});

test('hours, plain seconds and fractions are all times', async (t) => {
  for (const [typed, seconds] of [['1:02:03', 3723], ['90', 90], ['2:30.5', 150.5]]) {
    const { sent } = await runWithStart(t, typed);
    assert.deepEqual({ ...sent[0].spec.range }, { start_seconds: seconds }, typed);
  }
});

test('blank, or zero, is the whole video and sends no range', async (t) => {
  for (const typed of ['', '0:00']) {
    const { sent, card } = await runWithStart(t, typed);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].spec.range, undefined, `"${typed}" runs the whole video`);
    if (!typed) assert.match(card.textContent, /Entire video/);
  }
});

test('anything that is not a time is refused, naming the video, and nothing is sent', async (t) => {
  for (const typed of ['soon', '1:90', '-5', '1:2:3:4']) {
    const { sent, status } = await runWithStart(t, typed);
    assert.equal(sent.length, 0, `"${typed}" sent nothing`);
    assert.match(status, new RegExp(`"${typed}" is not a start time for 20190712_204529_Fwd`));
  }
});
