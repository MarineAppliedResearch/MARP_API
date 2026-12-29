/**
 * The video page's Filters section (#415): the filters in force in words, this line's choices,
 * and changing one filter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { filterChips, lineChoices, withFilter } from '../../src/model/video-filters.js';

test('the filters in force, in words, with names for ids', () => {
  const chips = filterChips(
    { species: [287, 5], confidence: { from: 0.5, to: null }, map: ['project=1,2&type=Fish'], reviewStatus: ['unreviewed'], line: [] },
    { species: new Map([[287, 'California sea cucumber']]) }
  );
  assert.deepEqual(chips.map((c) => `${c.label}: ${c.text}`), [
    'species: California sea cucumber, 5',
    'confidence: 0.50–…',
    'dive map query: 2 projects · 1 type',
    'review: unreviewed'
  ]);
  assert.deepEqual(filterChips({}), []);
});

test('a line\'s choices, most observations first, whatever the filters', () => {
  const choices = lineChoices([
    { species_id: 1, comname: 'Rock', session_type: 'Habitat' },
    { species_id: 2, comname: 'Urchin', session_type: 'Invert', ml_model_id: 7, model_name: 'inverts-v2' },
    { species_id: 2, comname: 'Urchin', session_type: 'Invert' }
  ]);
  assert.deepEqual(choices.species, [{ value: 2, label: 'Urchin', count: 2 }, { value: 1, label: 'Rock', count: 1 }]);
  assert.deepEqual(choices.sessionType.map((c) => c.value), ['Invert', 'Habitat']);
  assert.deepEqual(choices.model, [{ value: 7, label: 'inverts-v2', count: 1 }]);
});

test('one filter set, or taken away when empty', () => {
  assert.deepEqual(withFilter({ species: [1] }, 'model', [7]), { species: [1], model: [7] });
  assert.deepEqual(withFilter({ species: [1], model: [7] }, 'species', []), { model: [7] });
  assert.deepEqual(withFilter({ confidence: { from: 0.5 } }, 'confidence', { from: null, to: null }), {});
  assert.deepEqual(withFilter({ map: ['x'] }, 'map', null), {});
});
