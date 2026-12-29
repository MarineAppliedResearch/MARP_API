/**
 * Pure rules for the video page's Filters section (#415): the filters the page was opened with,
 * said in words, and the choices this one line offers to filter it further. The filters are the
 * Mosaic's own, in its shape, so "matches the query" means one thing everywhere.
 */

import { DIMENSION, KIND, isActive, mapSummary } from './dimensions.js';

/* The keys the Filters section can edit for one line; the rest are shown and can be removed. */
export const LINE_KEYS = ['species', 'sessionType', 'model', 'confidence'];

const rangeText = (value, format = (v) => String(v)) => {
  const from = value.from != null ? format(Number(value.from)) : '…';
  const to = value.to != null ? format(Number(value.to)) : '…';
  return `${from}–${to}`;
};

/**
 * Every active filter as a chip: what it filters on, and its values in words.
 *
 * @param {Object} filters - The Mosaic's filters.
 * @param {Object} names - `{ species: Map, model: Map, session: Map }` from id to a name.
 * @returns {Array<{key: string, label: string, text: string}>}
 */
export function filterChips(filters, names = {}) {
  const chips = [];
  for (const [key, value] of Object.entries(filters || {})) {
    if (key === 'reviewStatus' || key === 'trainingDisposition' || key === 'pictureReview') {
      const values = [].concat(value || []).filter(Boolean);
      if (values.length) chips.push({ key, label: key === 'reviewStatus' ? 'review' : key === 'pictureReview' ? 'pictures' : 'training', text: values.join(', ') });
      continue;
    }
    const dimension = DIMENSION[key];
    if (!dimension || !isActive(dimension, value)) continue;
    let text;
    if (dimension.kind === KIND.SET) {
      const lookup = names[key];
      text = value.map((v) => (key === 'map' ? mapSummary(v) : lookup && lookup.has(Number(v)) ? lookup.get(Number(v)) : dimension.one(v))).join(', ');
    } else {
      text = rangeText(value, dimension.format);
    }
    chips.push({ key, label: dimension.label, text });
  }
  return chips;
}

/**
 * What one line offers to filter on, with how many of its observations each choice holds, from
 * every observation on the line whatever the filters are -- so a species the current filter
 * hides can still be chosen.
 *
 * @param {Array<Object>} rows - Video rows, boxed and not: `species_id`, `comname`, `session_type`,
 *   `ml_model_id` or `model_name`.
 * @returns {{species: Array, sessionType: Array, model: Array}} Each `{ value, label, count }`,
 *   most observations first.
 */
export function lineChoices(rows) {
  const tally = (pick) => {
    const counted = new Map();
    for (const one of rows || []) {
      const choice = pick(one);
      if (!choice) continue;
      const held = counted.get(choice.value) || { ...choice, count: 0 };
      held.count += 1;
      counted.set(choice.value, held);
    }
    return [...counted.values()].sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
  };
  return {
    // `seen`, not `row`: these are the video's rows, not the Mosaic's page rows.
    species: tally((seen) => (seen.species_id == null ? null : { value: seen.species_id, label: seen.comname || `Species ${seen.species_id}` })),
    sessionType: tally((seen) => (seen.session_type ? { value: seen.session_type, label: seen.session_type } : null)),
    model: tally((seen) => (seen.ml_model_id == null ? null : { value: seen.ml_model_id, label: seen.model_name || `Model ${seen.ml_model_id}` }))
  };
}

/**
 * The filters with one key set, or taken away when the value is empty.
 *
 * @param {Object} filters
 * @param {string} key
 * @param {*} value - An array for a set, `{ from, to }` for a range; empty or null removes it.
 * @returns {Object} A new filters object.
 */
export function withFilter(filters, key, value) {
  const next = { ...(filters || {}) };
  const empty = value == null || (Array.isArray(value) && !value.length)
    || (!Array.isArray(value) && typeof value === 'object' && value.from == null && value.to == null);
  if (empty) delete next[key];
  else next[key] = value;
  return next;
}
