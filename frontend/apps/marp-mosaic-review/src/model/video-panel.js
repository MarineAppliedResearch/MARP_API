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
 * Who found an observation, as the panel says it: the model and its confidence, or the person who
 * recorded it, by name as the Dive map gives it -- "A person" only when the record names nobody.
 *
 * @param {Object} seen - A video row (not a Mosaic page row): `{ machine, model_name, confidence, recorded_by }`.
 * @returns {string}
 */
export function foundBy(seen) {
  if (!seen) return 'A person';
  if (!seen.machine) return seen.recorded_by || 'A person';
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

/* As the Dive map writes them: a time to the second in UTC, a depth to the tenth, an altitude to
   the hundredth, a dash for nothing. */
const utcText = (iso) => (iso ? `${new Date(iso).toISOString().slice(0, 19).replace('T', ' ')} UTC` : '—');
const metres = (value, places) => (value == null || !Number.isFinite(Number(value)) ? '—' : `${Number(value).toFixed(places)} m`);

/**
 * An observation's lines, as the Dive map's pop-up gives them (#415): what it is, when and how
 * deep, who found it, and its number. From the placed observation when MARP has one; from the
 * video's own row when it is not on a transect with position data.
 *
 * @param {Object|null} placed - `/position/observations/:id`: `{ scientific, sessionType, count,
 *   transect, observedUtc, depth, altitude, recordedBy, modelName, confidence, observationId }`.
 * @param {Object} seen - The video row, for what `placed` lacks.
 * @returns {{scientific: string|null, lines: Array<{text: string, muted: boolean}>}}
 */
export function infoLines(placed, seen) {
  const p = placed || {};
  const kind = p.sessionType || seen.session_type || 'Observation';
  const count = p.count ?? seen.count ?? '—';
  const transect = p.transect ? ` · transect ${p.transect}` : '';
  const machine = p.modelName || p.modelId ? true : Boolean(seen.machine);
  const by = machine
    ? foundBy({ machine: true, model_name: p.modelName || seen.model_name, confidence: p.confidence ?? seen.confidence })
    : (p.recordedBy || seen.recorded_by ? `recorded by ${p.recordedBy || seen.recorded_by}` : 'recorded by (not named)');
  const lines = [{ text: `${kind} · count ${count}${transect}`, muted: false }];
  if (placed) lines.push({ text: `${utcText(p.observedUtc)} · depth ${metres(p.depth, 1)} · altitude ${metres(p.altitude, 2)}`, muted: true });
  // Not on a transect with position data: when it was seen, by the video's clock.
  else if (seen.when) lines.push({ text: seen.when, muted: true });
  lines.push({ text: by, muted: true });
  lines.push({ text: `observation ${p.observationId ?? seen.observation_id}`, muted: true });
  return { scientific: p.scientific || null, lines };
}
