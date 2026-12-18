/**
 * The two filters that arrive from the Dive map (#393): one observation, and the map's whole
 * query. Each has to reach the request, survive the address bar, and be drawn in words.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DIMENSION, mapSummary } from '../../src/model/dimensions.js';
import { matchesDimension } from '../../src/model/match.js';
import { filtersBody } from '../../src/api/requests.js';
import { toQuery, fromQuery, defaultQuery } from '../../src/model/query-url.js';

const MAP = 'project=72&model=255&minDepth=30&maxDepth=40';

test('a Dive map query and an observation are sent with the question', () => {
  assert.deepEqual(filtersBody({ map: [MAP], observationId: [2542304] }), { map: [MAP], observationId: [2542304] });
  assert.deepEqual(filtersBody({ map: [], observationId: [] }), {}, 'nothing chosen filters nothing');
});

test('both survive the address bar, the map query whole', () => {
  const q = defaultQuery();
  q.filters = { ...q.filters, map: [MAP], observationId: [2542304] };
  const back = fromQuery(toQuery(q));
  assert.deepEqual(back.filters.map, [MAP], 'its & and = and commas come back as they went');
  assert.deepEqual(back.filters.observationId, [2542304], 'an id comes back a number');
  // The address the Dive map writes reads the same way.
  const fromMap = fromQuery(`?map=${encodeURIComponent(MAP)}&reviewStatus=unreviewed,flagged,reviewed`);
  assert.deepEqual(fromMap.filters.map, [MAP]);
  assert.deepEqual(fromMap.filters.reviewStatus.slice().sort(), ['flagged', 'reviewed', 'unreviewed']);
});

test('a row is never tested here against the map query, which only the server can answer', () => {
  assert.equal(matchesDimension(DIMENSION.map, [MAP], { observation_id: 1 }), true);
  assert.equal(matchesDimension(DIMENSION.observationId, [5], { observation_id: 5 }), true);
  assert.equal(matchesDimension(DIMENSION.observationId, [5], { observation_id: 6 }), false);
});

test('the map query is drawn in words', () => {
  assert.equal(mapSummary(MAP), '1 project · 1 model · 30–40 m');
  assert.equal(mapSummary('project=72,73&species=1,2,3&user=4&site=AI1'), '2 projects · site AI1 · 3 species · 1 person');
  assert.equal(mapSummary(''), 'every transect');
});
