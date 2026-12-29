import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_TYPES, lineIdOf, sessionsOnLine, startPlan, newSession, recordingName, videosOf, videoRequest
} from '../../src/model/work-start.js';

test('every session type in use is offered, Fish, Inverts and Habitat first (#418 R1)', () => {
  const types = SESSION_TYPES.map((t) => t.type);
  assert.deepEqual(types.slice(0, 3), ['Fish', 'Invert', 'Habitat']);
  for (const t of ['Substrate60Second', 'GULF_Fish', 'GULF_Inverts', 'MarineDebris', 'PatchCover', 'VideoQuality',
    'Rugosity', 'HAWAII_Fish', 'HAWAII_Inverts', 'HAWAII_Habitat', 'BVI_Inverts', 'BVI_Habitat', 'Other', 'InvertGULF']) {
    assert.ok(types.includes(t), t);
  }
  assert.equal(new Set(types).size, types.length);
});

test('a line id is dive_line, as the old program builds it', () => {
  assert.equal(lineIdOf(' 130 ', '1300 '), '130_1300');
});

const sessions = [
  { session_id: 10, dive: '130', line: '1300', type: 'Fish', user_id: 7 },
  { session_id: 12, dive: '130', line: '1300', type: 'Fish', user_id: 7 },
  { session_id: 11, dive: '130', line: '1300', type: 'Invert', user_id: 8 },
  { session_id: 13, dive: '131', line: '1300', type: 'Habitat', user_id: 7 }
];

test('the line\'s sessions, newest first, matching dive and line however they were typed', () => {
  assert.deepEqual(sessionsOnLine(sessions, '130', ' 1300').map((s) => s.session_id), [12, 11, 10]);
});

test('a start resumes the person\'s own newest session of a type, and never another processor\'s (#418 R2)', () => {
  const plan = startPlan({ sessions, dive: '130', line: '1300', userId: 7, types: ['Fish', 'Invert', 'Habitat'] });
  assert.deepEqual(plan.map((p) => [p.type, p.resume && p.resume.session_id]), [['Fish', 12], ['Invert', null], ['Habitat', null]]);
});

test('a new session carries the project, the person, the line and its id (#418 R2)', () => {
  assert.deepEqual(newSession({ projectId: 4, userId: 7, dive: '130', line: '1300 ', type: 'Habitat' }), {
    project_id: 4, user_id: 7, created_by: 7, dive: '130', line: '1300', lineId: '130_1300', type: 'Habitat'
  });
});

test('a recording is named by its file name, as MARP records video_source (#418 R3)', () => {
  assert.equal(recordingName({ path: '/media/CAMPA/2021/20210624_200455_Fwd.mp4', name: '20210624_200455_Fwd' }), '20210624_200455_Fwd.mp4');
  assert.equal(recordingName({ path: 'D:\\Video\\x.mp4' }), 'x.mp4');
  assert.equal(recordingName({ name: 'only a name' }), 'only a name');
});

test('the resumed sessions\' videos, most used first (#418 R3)', () => {
  assert.deepEqual(videosOf([{ video_sources: ['a.mp4', 'b.mp4'] }, { video_sources: ['b.mp4'] }, {}]), ['b.mp4', 'a.mp4']);
});

test('the video page is asked for the recording at its start, with the sessions (#418 R4)', () => {
  assert.deepEqual(videoRequest({ videoSource: 'a.mp4', sessionIds: [3, 4] }),
    { type: 'show', videoSource: 'a.mp4', moment: 0, sessionIds: [3, 4], filters: {} });
});
