/**
 * Pure rules for the video page's side panel (#415): which annotations it lists and in what
 * order, who found each, and whether the page's work is saved.
 */

/**
 * The observations to list, earliest first: every one in the video the query matches, boxed
 * or not, except the habitat session's stretches, which have the timeline's lanes to themselves.
 *
 * @param {Array<Object>} observations - The video read's rows (`observation_id`, `start_s`, ...).
 * @param {Object} rules
 * @param {Function} rules.isHabitat - `(id)`: whether a row is a habitat stretch.
 * @param {Function} [rules.shown] - `(id)`: whether its kind of box is shown; all when absent.
 * @returns {Array<Object>} The rows, sorted by start and then id, so the order never jumps.
 */
export function annotationRows(observations, { isHabitat, shown = () => true }) {
  return (observations || [])
    .filter((seen) => !isHabitat(seen.observation_id) && shown(seen.observation_id))
    .sort((a, b) => (Number(a.start_s) || 0) - (Number(b.start_s) || 0) || a.observation_id - b.observation_id);
}

/**
 * Who found an observation, as the panel says it: the model and its confidence, or a person.
 * The person's name is not given: it is guarded by `sessions:read`, not `observations:read`.
 *
 * @param {Object} seen - A video row (not a Mosaic page row): `{ machine, model_name, confidence }`.
 * @returns {string}
 */
export function foundBy(seen) {
  if (!seen || !seen.machine) return 'A person';
  const model = seen.model_name ? `Model ${seen.model_name}` : 'A model';
  return Number.isFinite(seen.confidence) ? `${model} · ${Math.round(seen.confidence * 100)}% sure` : model;
}

/* Requests that only read, though they POST: the Mosaic's queries and the video page's reads. */
const READ_POSTS = /^\/mosaic\/(observations\/|video\/(observations|keyframes)$)/;

/**
 * Whether a request changes something, and so counts towards "Saving…".
 *
 * @param {string} method
 * @param {string} path - Below `/api/v2`.
 * @returns {boolean}
 */
export function isWrite(method, path) {
  const verb = String(method || 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return false;
  return !(verb === 'POST' && READ_POSTS.test(String(path || '').split('?')[0]));
}

/**
 * What the save indicator says.
 *
 * @param {Object} state
 * @param {number} state.inFlight - Writes on their way.
 * @param {boolean} state.failed - Whether the last write to finish failed.
 * @param {boolean} state.any - Whether anything has been written since the page opened.
 * @returns {'saving'|'failed'|'saved'|'idle'}
 */
export function saveState({ inFlight, failed, any }) {
  if (inFlight > 0) return 'saving';
  if (failed) return 'failed';
  return any ? 'saved' : 'idle';
}
