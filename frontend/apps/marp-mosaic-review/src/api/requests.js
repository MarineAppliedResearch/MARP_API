/**
 * The request bodies, built from what the store is holding.
 *
 * Separate from `transport.js` because these are testable without a network: a named test
 * asserts **the serialised body** rather than the argument, which is the only way the
 * defects below can be caught. Both of them were invisible at every other tier.
 *
 * `JSON.parse(JSON.stringify(body))` is the assertion to write here, not `deepEqual` on
 * the object. That is not pedantry — it is the whole of F2.
 */

import { excludeIdList } from '../model/filters.js';
import { markKind } from '../model/modes.js';

/**
 * A list of integer ids, from whatever the caller is holding, or a refusal.
 *
 * **F2, the one #68 calls the defect that costs an afternoon.** `page.pinnedIds()` returns
 * a `Set` — the cache and the scheduler ask it `.has()` questions, so it has to be one —
 * and `JSON.stringify(new Set([1, 2, 3]))` is `{}`. Not an error, not a warning, not a
 * log: the exclusion set left the client as an empty object, the endpoint excluded
 * nothing, and **every committed page came back among the pages still to do**. The
 * arithmetic on screen stays plausible throughout.
 *
 * So this converts a `Set` and **rejects** anything it cannot convert, and R4 asks for
 * exactly that: "a `Set` must be impossible to send". `model/filters.js` converts at the
 * other end too, where the Set gets in. Two guards rather than one, because one guard is a
 * guard somebody routes around six months later.
 *
 * @param {Set<number>|Array<number>|null|undefined} ids
 * @param {string} label - What to call it if it is refused.
 * @returns {Array<number>} Ascending integers. Empty for absent.
 * @throws {TypeError} If it is neither a Set, an array, nor absent.
 */
export function idList(ids, label) {
  if (ids == null) return [];
  if (!(ids instanceof Set) && !Array.isArray(ids)) {
    throw new TypeError(
      `${label} must be an array or a Set of observation ids, not ${typeof ids}. `
      + 'A Set is serialised by JSON.stringify as {}, so sending one silently excludes nothing.'
    );
  }
  const out = [...ids];
  const bad = out.find((id) => !Number.isInteger(id));
  if (bad !== undefined) {
    throw new TypeError(`${label} takes observation ids as integers, not ${JSON.stringify(bad)}`);
  }
  return out.sort((a, b) => a - b);
}

/**
 * The filters, as `MosaicQueryFilters`.
 *
 * Three things happen here and each is a finding:
 *
 * - **`excludeIds` comes out of `filters` and becomes the top-level `exclude`** (F2). The
 *   endpoint reads either, but a `Set` nested inside a filters object is how the first one
 *   travelled unnoticed, so nothing here lets one back in.
 * - **`date` is sent, and today the endpoint refuses it** (A14, A17). It is **not** dropped
 *   here, deliberately. A14 settled that the control stays; what a `tc` range should
 *   actually compare is A17, which is open — so until it is answered the filter reaches the
 *   endpoint and comes back as a loud 400 naming #76. Dropping it silently was considered
 *   and rejected: a filter that omits rows without saying so is worse than one that fails,
 *   which is the premise #76 itself rests on.
 * - **the key-valued dimensions are sent as integers** (F1, A14). `species`, `model` and
 *   `session` are `int[]`, and the endpoint refuses a name rather than matching nothing:
 *   `filters.species takes integer ids, not "Bat Star"`.
 */
export function filtersBody(filters = {}) {
  const out = {};
  /* `run` is a submission's uuid or `job-<id>` (#336), a string like these and not an id
     list. Left out of this list, the rail kept a chosen run in the address and never sent
     it, so choosing one changed nothing. */
  const keys = [
    'project', 'dive', 'line', 'sessionType', 'run', 'picture',
    'confidence', 'timeOfDay', 'date', 'reviewStatus', 'trainingDisposition',
    // #271: where a dataset track's pictures stand; meaningful only with `dataset`.
    'pictureReview',
    // #393: a Dive map query, its parameters as one string.
    'map'
  ];

  for (const key of keys) {
    const value = filters[key];
    if (value == null) continue;
    if (Array.isArray(value) && !value.length) continue;
    out[key] = Array.isArray(value) ? [...value] : value;
  }

  for (const key of ['species', 'model', 'session', 'dataset', 'observationId']) {
    const value = filters[key];
    if (value == null || (Array.isArray(value) && !value.length)) continue;
    const ids = idList(value, `filters.${key}`);
    if (ids.length) out[key] = ids;
  }

  return out;
}

/**
 * `POST /api/v2/mosaic/video/observations` (#181): the video page's observations -- every
 * one in the opened observation's video that the query matches.
 *
 * The filters go exactly as the grid's own page request sends them, so "matches the query"
 * cannot mean two things; the grid's exclusion set does not go, because it is paging
 * bookkeeping rather than part of the question.
 */
export function videoObservationsBody({ observationId, videoSource, moment, filters, sessionIds }) {
  // Or a recording at a moment, with no observation: the Dive map opens the video at a second (#393).
  if (observationId == null && typeof videoSource === 'string' && videoSource) {
    const body = { video_source: videoSource, moment_s: Number(moment) || 0, filters: filtersBody(filters) };
    // The sessions the start screen is working in, listed though they have nothing here yet (#418).
    if (Array.isArray(sessionIds) && sessionIds.length) body.session_ids = idList(sessionIds, 'session_ids');
    return body;
  }
  if (!Number.isInteger(observationId)) {
    throw new TypeError(`observationId must be an integer, not ${JSON.stringify(observationId)}`);
  }
  return { observation_id: observationId, filters: filtersBody(filters) };
}

/**
 * `POST /api/v2/mosaic/video/keyframes` (#181): keyframes of some observations in one video,
 * within a window in seconds.
 */
export function videoKeyframesBody({ observationIds, from, to }) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new TypeError(`a keyframe window needs numbers, not ${JSON.stringify([from, to])}`);
  }
  return { observation_ids: idList(observationIds, 'observation_ids'), from_s: from, to_s: to };
}

/**
 * A box as the edit routes take it (#181): centre and size, fractions of the picture.
 * Plain numbers only -- a box read off a canvas can carry NaN, which JSON sends as null.
 */
export function keyframeBoxBody(box) {
  const out = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const value = box && box[key];
    if (!Number.isFinite(value)) {
      throw new TypeError(`a box needs a number for ${key}, not ${JSON.stringify(value)}`);
    }
    out[key] = value;
  }
  return out;
}

/** `POST /api/v2/mosaic/video/observation` (#181 R1): a new observation from a drawn box. */
export function createObservationBody({ openedId, videoSource, linkId, sessionId, speciesId, t, box }) {
  if (!Number.isFinite(t)) throw new TypeError(`t must be a time in seconds, not ${JSON.stringify(t)}`);
  // The video: the observation the page was opened on, or the recording when it was opened at a
  // moment (the Dive map, #393).
  const video = openedId == null && typeof videoSource === 'string' && videoSource ? { video_source: videoSource } : null;
  if (!video && !Number.isInteger(openedId)) throw new TypeError(`openedId must be an integer, not ${JSON.stringify(openedId)}`);
  const where = video || { observation_id: openedId };
  // Onto an observation already in the database with no box: no session or species to send (#393).
  if (linkId != null) {
    if (!Number.isInteger(linkId)) throw new TypeError(`linkId must be an integer, not ${JSON.stringify(linkId)}`);
    return { ...where, link_observation_id: linkId, t, ...keyframeBoxBody(box) };
  }
  for (const [name, value] of [['sessionId', sessionId], ['speciesId', speciesId]]) {
    if (!Number.isInteger(value)) throw new TypeError(`${name} must be an integer, not ${JSON.stringify(value)}`);
  }
  // A box is allowed, never required: the species picker records a tap with none (#418).
  return { ...where, session_id: sessionId, species_id: speciesId, t, ...(box ? keyframeBoxBody(box) : {}) };
}

/** `PUT .../observation/:id/etc` (#418): when it ends, as seconds into the video. */
export function endBody(t) {
  if (!Number.isFinite(t) || t < 0) throw new TypeError(`t must be a time in seconds, not ${JSON.stringify(t)}`);
  return { t };
}

/** `PUT .../observation/:id/count` (#181 R5): a whole number of at least 1. */
export function countBody(count) {
  if (!Number.isInteger(count) || count < 1) {
    throw new TypeError(`a count is a whole number of at least 1, not ${JSON.stringify(count)}`);
  }
  return { count };
}

/** `POST .../observation/:id/picture` (#181 R6): the frame and the box on it. */
export function pictureBody({ t, subset, box }) {
  if (!Number.isFinite(t)) throw new TypeError(`t must be a time in seconds, not ${JSON.stringify(t)}`);
  const body = { t, ...keyframeBoxBody(box) };
  if (subset != null) body.subset = String(subset);
  return body;
}

/** `POST /api/v2/mosaic/video/keyframe` (#181): a middle keyframe at `t` seconds. */
export function addKeyframeBody({ observationId, subset, t, box }) {
  if (!Number.isInteger(observationId)) {
    throw new TypeError(`observationId must be an integer, not ${JSON.stringify(observationId)}`);
  }
  if (!Number.isFinite(t)) throw new TypeError(`t must be a time in seconds, not ${JSON.stringify(t)}`);
  const body = { observation_id: observationId, t, ...keyframeBoxBody(box) };
  if (subset != null) body.subset = String(subset);
  return body;
}

/**
 * `POST /api/v2/mosaic/observations/pages`.
 *
 * R3: a **visible** page is one call with `includeTotal: true`; a **prefetch** is one call
 * with `includeTotal` absent. The total is one number per question, and asking for it on
 * a prefetch is a second full pass over the matching set for something the client already
 * has.
 *
 * `sort` reaches the wire as the array of terms the contract takes, from either shape the
 * store may be holding — `sortTerms` is the rule that turns the client's one
 * `{ field, dir, then }` object into them, and `observation_id` is deliberately not among
 * them: the server appends it, always, and so does the client.
 */
export function pagesBody({ filters, sort, pageSize, pages, exclude, includeTotal }) {
  const body = {
    filters: filtersBody(filters),
    pageSize,
    pages: [...new Set(pages)].sort((a, b) => a - b)
  };

  if (sort && sort.length) body.sort = sort.map((t) => ({ field: t.field, dir: t.dir }));

  /* Read from either place the store may have put them, and out of `filters` either way. */
  const excluded = idList(
    exclude != null ? exclude : excludeIdList(filters && filters.excludeIds), 'exclude'
  );
  if (excluded.length) body.exclude = excluded;
  if (includeTotal) body.includeTotal = true;

  return body;
}

/** `POST /api/v2/mosaic/observations/counts`. The non-status filters only, server-side. */
export const countsBody = ({ filters }) => ({ filters: filtersBody(filters) });

/**
 * `MosaicCommitRequest`, from the rows the reviewer is actually looking at (A7, R7).
 *
 * **The version travels with the row, not from a cache in this file.** An `api/`-side map
 * of "the version I last served for each id" was the other candidate and it is rejected on
 * reasoning rather than taste: a prefetch or a poll would refresh that map to a version
 * the reviewer never saw, so a stale decision would be applied silently — which is the
 * exact failure the mandatory version exists to prevent. So the store hands over the rows.
 *
 * **A request with a missing version is not constructible** (R7). A row without one throws
 * here rather than reaching the endpoint, which would answer 400 — the 400 is the right
 * answer and a client that can build the request is a client with a latent bug.
 */
export function commitBody({ rows = [], marks = new Map(), withdraw = [], seenInVideo = false } = {}) {
  const observations = rows.map((row) => {
    if (!Number.isInteger(row && row.observation_id)) {
      throw new TypeError(`a commit needs an observation_id, got ${JSON.stringify(row)}`);
    }
    if (!Number.isInteger(row.version)) {
      throw new TypeError(
        `observation ${row.observation_id} has no version, so it cannot be committed. `
        + 'The version the reviewer saw is what makes a stale decision detectable; a commit '
        + 'without one would be a silent overwrite.'
      );
    }
    return { observation_id: row.observation_id, version: row.version };
  });

  const onPage = new Set(observations.map((o) => o.observation_id));

  /* An array of `{ observation_id, reason, note, kind }`, never the store's Map -- the same
     serialisation trap as F2, one field over. Every id must be on the page, which the
     endpoint enforces with a 400; filtering here means a mark left over from another page
     cannot turn a commit into a failure.

     **`kind` was moved into this list rather than a second list being added** (#126 A5).
     One list keyed by `observation_id` is what `applyCommit` already folds by, and two
     lists reintroduce the question of what an id appearing in both means. It is always
     sent, including for the exception that was the only kind before -- an absent field
     that means "the old thing" is how a contract stops saying what it means. */
  const body = {
    observations,
    marks: [...marks.entries()]
      .filter(([id]) => onPage.has(id))
      .map(([observation_id, mark]) => ({
        observation_id,
        reason: (mark && mark.reason) || null,
        note: (mark && mark.note) || null,
        kind: markKind(mark)
      }))
  };

  const taken = idList(withdraw, 'withdraw').filter((id) => onPage.has(id));
  if (taken.length) body.withdraw = taken;

  /* Decided on the video page (#337): an acceptance there needs no Mosaic picture. */
  if (seenInVideo) body.seen_in_video = true;

  return body;
}

/** `MosaicCorrectionRequest`. `version` is required for the same reason a commit's is. */
export function correctionBody({ observationId, speciesId, version }) {
  if (!Number.isInteger(version)) {
    throw new TypeError(
      `observation ${observationId} has no version, so its species cannot be corrected. `
      + 'A correction invalidates review decisions belonging to other people, so one made '
      + 'from a stale view would invalidate decisions about a classification the corrector '
      + 'never saw.'
    );
  }
  return { observation_id: observationId, version, species_id: speciesId };
}

/** `POST /api/v2/observations/thumbnails/retry`. A page in one request (A9, R11). */
export const retryBody = (ids) => ({ observationIds: idList(ids, 'observationIds') });

/**
 * `POST /api/v2/mosaic/observations/facets`.
 *
 * The same filters object the page query takes, so one serialiser feeds three routes and
 * they cannot disagree about what the question was. `dimensions` absent means all of them.
 */
export function facetsBody({ filters, dimensions } = {}) {
  const body = { filters: filtersBody(filters) };
  if (Array.isArray(dimensions)) body.dimensions = [...dimensions];
  return body;
}

/** `PUT .../observation/:id/times` (#287 R5): a habitat stretch's new span, and the version read. */
export function stretchTimesBody({ startS, endS, version }) {
  if (!Number.isFinite(startS) || !Number.isFinite(endS) || startS < 0 || endS <= startS) {
    throw new TypeError(`a stretch is seconds into the video with its start before its end, not ${JSON.stringify({ startS, endS })}`);
  }
  if (!Number.isInteger(version)) throw new TypeError(`version must be an integer, not ${JSON.stringify(version)}`);
  return { start_s: startS, end_s: endS, version };
}

/** `POST .../observation/:id/cut` (#360): the stretch it is cut with, and the version read. */
export function cutBody({ byId, version }) {
  if (!Number.isInteger(byId)) throw new TypeError(`byId must be an integer, not ${JSON.stringify(byId)}`);
  if (!Number.isInteger(version)) throw new TypeError(`version must be an integer, not ${JSON.stringify(version)}`);
  return { by_observation_id: byId, version };
}
