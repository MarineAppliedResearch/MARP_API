/**
 * The seam, backed by MARP_API.
 *
 * **The method set `src/backend.js` declares** (R2), so `src/store.js`, `src/ui/` and
 * `src/model/` go on calling the seam and never the network. It was the set `src/data.js`
 * presented too, until #157 deleted the fixture. That substitutability is the
 * claim Phase 8 exists to test — *"if phases 0 and 4–7 held their contracts, nothing above
 * `api/` changes"* — and it is a **measurement**, so an adapter that renamed the
 * endpoint's fields back into the client's old private vocabulary would make the claim
 * pass by destroying what it measures. A1 settled that: the client adopts the schema's
 * names, the differences get *counted*, and this file does no translation at all.
 *
 * Every method takes an optional `AbortSignal` (A16, R21). A superseded request is
 * genuinely cancelled rather than ignored on arrival: the store's sequencing token already
 * stops a late response landing on screen, but against a real endpoint each abandoned
 * prefetch is a full pass over the matching set that nobody will read.
 *
 * **There is no `byIds`, and that is A5 struck rather than A5 unfinished.** The design
 * wanted a by-ids route so a committed page could be re-read; the human pointed out that
 * the capability already exists — `model/cache.js:163` states the invariant in as many
 * words, *"a committed page is served without a request when every id it holds is here"*,
 * and `rowsFor(ids)` is there to answer it. #99 built it and the design had missed it. So
 * R14 is met by the cache and costs no request at all, and this seam is one method smaller
 * than it was going to be.
 */

import { request, thumbnailUrl, fullFrameUrl, pictureUrl } from './transport.js';
import {
  pagesBody, countsBody, commitBody, correctionBody, retryBody, facetsBody, filtersBody,
  idList, videoObservationsBody, videoKeyframesBody, keyframeBoxBody, addKeyframeBody,
  createObservationBody, countBody, pictureBody, stretchTimesBody, cutBody
} from './requests.js';
import { sortTerms } from '../model/filters.js';

/** The three commit routes. One per mode, which is what keeps them splittable (#106 R1). */
const COMMIT_PATH = {
  scientific: '/mosaic/observations/review',
  training: '/mosaic/observations/training',
  delete: '/mosaic/observations/delete'
};

/**
 * The comparisons a query makes, from either shape the store may be holding.
 *
 * The wire carries an array of `{ field, dir }`, the store holds one
 * `{ field, dir, then }` object, and `sortTerms` in `model/filters.js` is the rule that
 * turns the second into the first -- so a prefetched page and the visible page cannot
 * disagree about what a sort means. `src/data.js` mirrored this before #157 deleted it;
 * `tests/unit/api-requests.test.mjs` is what holds the two shapes to one order now.
 */
const termsFor = (sort) =>
  (Array.isArray(sort) && sort.length)
    ? sort.map((t) => ({ field: t && t.field, dir: (t && t.dir === 'desc') ? 'desc' : 'asc' }))
    : sortTerms(Array.isArray(sort) ? null : sort);

export const MarpApi = {
  /**
   * Nothing to load, and that is the point.
   *
   * The fixture fetches 3.4 MB of JSON here. Against the API the client starts with no
   * data at all and the first `refresh()` asks the question, so this only settles **who
   * the reviewer is** (R19) — which the interface needs before it can draw "by you" or a
   * name in the header.
   */
  async load({ signal } = {}) {
    return { me: await MarpApi.whoami({ signal }) };
  },

  /**
   * The signed-in reviewer, from the server (R19).
   *
   * `src/data.js:13` and `src/ui/dom.js:24` both held the literal `'I. Travers'`, so "by
   * you" was true for one person on one machine and quietly false for everybody else.
   *
   * `/api/v2/auth/me` answers 401 with no session, which the transport turns into the
   * `expired` state — so an unauthenticated visitor meets the sign-in panel rather than an
   * application that looks broken.
   */
  async whoami({ signal } = {}) {
    const body = await request('/auth/me', { signal });
    const user = (body && body.user) || null;
    return user && {
      user_id: user.user_id,
      name: user.name,
      username: user.username,
      /* What the video page may offer: box editing needs `keyframes:write` (#181). */
      permissions: Array.isArray(user.permissions) ? user.permissions : []
    };
  },

  /** One visible page. R3: `includeTotal`, once per question. */
  async query({ filters = {}, sort, page = 1, pageSize = 45, exclude, signal } = {}) {
    const body = pagesBody({
      filters, sort: termsFor(sort), pageSize, pages: [page], exclude, includeTotal: true
    });
    const res = await request('/mosaic/observations/pages', { method: 'POST', body, signal });
    const answer = (res.pages || []).find((p) => p.page === page) || { rows: [] };

    return {
      rows: answer.rows,
      total: res.total,
      pageCount: res.pageCount,
      page,
      pageSize: res.pageSize,
      excludedForNoDate: res.excludedForNoDate || 0
    };
  },

  /** A discontiguous set of pages, in one request. R3: no `includeTotal` on a prefetch. */
  async queryPages({
    filters = {}, sort, pageSize = 45, pages = [], exclude, includeTotal = false, signal
  } = {}) {
    const body = pagesBody({
      filters, sort: termsFor(sort), pageSize, pages, exclude, includeTotal
    });
    return request('/mosaic/observations/pages', { method: 'POST', body, signal });
  },

  /**
   * The six status counts.
   *
   * Its `total` is over a **different and larger set** than the page query's — this one
   * applies no status filter at all — and the two are never substituted for one another.
   */
  async counts({ filters = {}, signal } = {}) {
    return request('/mosaic/observations/counts', {
      method: 'POST', body: countsBody({ filters }), signal
    });
  },

  /**
   * How many of the question's observations the Dive map can place, and on how many
   * transects (#393). Every filter applies, the status ones included.
   */
  async positioned({ filters = {}, signal } = {}) {
    return request('/mosaic/observations/positioned', {
      method: 'POST', body: { filters: filtersBody(filters) }, signal
    });
  },

  /**
   * Commit the page. `rows` rather than ids, so the version travels with what was seen.
   *
   * The signature differs from the fixture's old `{ mode, observationIds, marks }` and
   * that difference **is** F4: the endpoint requires `observations: [{ observation_id,
   * version }]` with the version mandatory, and the store was passing neither. A leak, and
   * it is counted rather than hidden inside an adapter.
   */
  async commitPage({ mode, rows = [], marks = new Map(), withdraw = [], seenInVideo = false, signal } = {}) {
    const path = COMMIT_PATH[mode];
    if (!path) throw new TypeError(`no commit route for mode ${JSON.stringify(mode)}`);
    /* Delete records no decision, so it takes no withdrawal -- the endpoint refuses one. */
    const body = commitBody({ rows, marks, withdraw: mode === 'delete' ? [] : withdraw, seenInVideo });
    return request(path, { method: 'POST', body, signal });
  },

  /** One species correction. Both applied and refused are 200; the caller branches on `ok`. */
  async setSpecies({ observationId, speciesId, version, signal } = {}) {
    return request('/mosaic/observations/species', {
      method: 'POST',
      body: correctionBody({ observationId, speciesId, version }),
      signal
    });
  },

  /**
   * Ask again for a page of thumbnails: **one request** for the whole page (A9, R11).
   *
   * It answers `queued` and never a synchronous `ready`, and refuses a permanent failure
   * rather than re-queueing it — so `permanent` is a state the client finally has data
   * for (F11, R13).
   */
  async retryThumbnails(observationIds = [], { signal } = {}) {
    return request('/observations/thumbnails/retry', {
      method: 'POST', body: retryBody(observationIds), signal
    });
  },

  /** Ask for a different crop even when the observation already has a ready image. */
  async requestThumbnailReplacement(observationId, { signal } = {}) {
    return request(`/observations/${encodeURIComponent(observationId)}/thumbnail/replacement`, {
      method: 'POST', signal
    });
  },

  /** Queue or reuse the complete native frame behind the current thumbnail. */
  async requestFullFrame(observationId, { signal } = {}) {
    return request(`/observations/${encodeURIComponent(observationId)}/full-frame`, {
      method: 'POST', signal
    });
  },

  /* The source-video inspector's read (#181): a page's observations, grouped by video. */
  async videoContext(observationIds = [], { signal } = {}) {
    return request('/mosaic/observations/video-context', {
      method: 'POST', body: { observation_ids: idList(observationIds, 'observation_ids') }, signal
    });
  },

  /* One of the signed-in person's own settings (#415), or null when never saved. */
  async preference(name, { signal } = {}) {
    const answer = await request(`/me/preferences/${encodeURIComponent(name)}`, { signal });
    return answer ? answer.value : null;
  },

  /* Save one of the signed-in person's own settings (#415). */
  async savePreference(name, value, { signal } = {}) {
    return request(`/me/preferences/${encodeURIComponent(name)}`, { method: 'PUT', body: { value }, signal });
  },

  /* One observation placed on its track, as the Dive map shows it (#415); 404 when it is not
     on a transect with position data. */
  async placedObservation(observationId, { signal } = {}) {
    return request(`/position/observations/${encodeURIComponent(observationId)}`, { signal });
  },

  /* Every project, for the start screen's list (#418). */
  async projects({ signal } = {}) {
    return request('/projects', { signal });
  },

  /* A project's sessions with who made them, their observation count and videos (#418). */
  async projectSessions(projectId, { signal } = {}) {
    return request(`/sessions/project/${encodeURIComponent(projectId)}`, { signal });
  },

  /* A new session: `{ project_id, user_id, dive, line, lineId, type }` (#418). */
  async createSession(session, { signal } = {}) {
    return request('/session', { method: 'POST', body: { session }, signal });
  },

  /* Recordings on the video server whose name matches (#418). */
  async searchVideos(text, { signal } = {}) {
    const answer = await request(`/jellyfin/items/search?q=${encodeURIComponent(text)}&limit=30`, { signal });
    return (answer && answer.items) || [];
  },

  /* Forget one of the signed-in person's own settings, back to the default (#415). */
  async forgetPreference(name, { signal } = {}) {
    return request(`/me/preferences/${encodeURIComponent(name)}`, { method: 'DELETE', signal });
  },

  /* A video's clock (#76): when its recording started, and the file name's suggestion. */
  async videoClock(videoSource, { signal } = {}) {
    return request(`/videos/clock?video_source=${encodeURIComponent(videoSource)}`, { signal });
  },

  /* Set it from a reading off the picture, which times every observation in the video (#76). */
  async setVideoClock(body, { signal } = {}) {
    return request('/videos/clock', { method: 'PUT', body, signal });
  },

  /* The video page (#181): every observation in a video the query matches, once. */
  async videoObservations({ observationId, videoSource, moment, filters, sessionIds }, { signal } = {}) {
    return request('/mosaic/video/observations', {
      method: 'POST', body: videoObservationsBody({ observationId, videoSource, moment, filters, sessionIds }), signal
    });
  },

  /* The video page (#181): those observations' keyframes, a window of seconds at a time. */
  async videoKeyframes({ observationIds, from, to }, { signal } = {}) {
    return request('/mosaic/video/keyframes', {
      method: 'POST', body: videoKeyframesBody({ observationIds, from, to }), signal
    });
  },

  /* The video page's box edits (#181), the annotation GUI's controls. Each answers
     `{ observation_id, changed, deleted }`, keyframes in seconds. */
  async moveKeyframe(keyframeId, box, { signal } = {}) {
    return request(`/mosaic/video/keyframe/${encodeURIComponent(keyframeId)}`, {
      method: 'PUT', body: keyframeBoxBody(box), signal
    });
  },

  async addKeyframe({ observationId, subset, t, box }, { signal } = {}) {
    return request('/mosaic/video/keyframe', {
      method: 'POST', body: addKeyframeBody({ observationId, subset, t, box }), signal
    });
  },

  async setEndKeyframe(keyframeId, { signal } = {}) {
    return request(`/mosaic/video/keyframe/${encodeURIComponent(keyframeId)}/end`, { method: 'POST', signal });
  },

  /* Annotating from the video page (#181): add, count, merge, the Mosaic picture. A rename is
     `setSpecies`, the Mosaic's own correction, which renames fully. */
  async createObservation({ openedId, videoSource, linkId, sessionId, speciesId, t, box }, { signal } = {}) {
    return request('/mosaic/video/observation', {
      method: 'POST', body: createObservationBody({ openedId, videoSource, linkId, sessionId, speciesId, t, box }), signal
    });
  },

  async setCount(observationId, count, { signal } = {}) {
    return request(`/mosaic/video/observation/${encodeURIComponent(observationId)}/count`, {
      method: 'PUT', body: countBody(count), signal
    });
  },

  /* A habitat stretch's start and end, from the habitat timeline (#287 R5). Merges any
     neighbour of the same substrate the new span reaches. */
  async setStretchTimes(observationId, { startS, endS, version }, { signal } = {}) {
    return request(`/mosaic/video/observation/${encodeURIComponent(observationId)}/times`, {
      method: 'PUT', body: stretchTimesBody({ startS, endS, version }), signal
    });
  },

  /* A habitat stretch cut with another (#360): trimmed, or split in two around it. */
  async cutStretch(observationId, { byId, version }, { signal } = {}) {
    return request(`/mosaic/video/observation/${encodeURIComponent(observationId)}/cut`, {
      method: 'POST', body: cutBody({ byId, version }), signal
    });
  },

  async mergeObservations(intoId, fromId, { signal } = {}) {
    if (!Number.isInteger(fromId)) throw new TypeError(`fromId must be an integer, not ${JSON.stringify(fromId)}`);
    return request(`/mosaic/video/observation/${encodeURIComponent(intoId)}/merge`, {
      method: 'POST', body: { from_observation_id: fromId }, signal
    });
  },

  async usePicture(observationId, { t, subset, box }, { signal } = {}) {
    return request(`/mosaic/video/observation/${encodeURIComponent(observationId)}/picture`, {
      method: 'POST', body: pictureBody({ t, subset, box }), signal
    });
  },

  async deleteKeyframe(keyframeId, { signal } = {}) {
    return request(`/mosaic/video/keyframe/${encodeURIComponent(keyframeId)}`, { method: 'DELETE', signal });
  },

  fullFrameUrl: (row) => fullFrameUrl(row && row.observation_id),

  /**
   * Where a tile's picture is (R10, F7). A URL, not a fetch — see `transport.js`.
   *
   * **It takes the row, not the id**, and that is what keeps R1 true. The tile used to
   * write `./fixtures/thumbs/${row.thumb}` into its own markup, which is a URL above
   * `api/`; asking the seam means the fixture can answer with its own file path and this
   * can answer with the route, and `ui/tile.js` never learns that either exists.
   */
  thumbnailUrl: (row) => thumbnailUrl(row && row.observation_id),

  /** Where one of a dataset tile's pictures is (#271): its row, the frame, and `crop` for the
      tile's zoomed-in view. */
  pictureUrl: (row, framenum, kind) => pictureUrl(row.dataset_id, row.observation_id, framenum, kind),

  /**
   * Promote or flag a dataset's pictures (#271). Only what changed is sent: each decision is
   * `{observation_id, framenum, decision, reason}`.
   */
  async reviewPictures({ datasetId, decisions = [], signal } = {}) {
    return request(`/dataset/${encodeURIComponent(datasetId)}/pictures/review`, {
      method: 'POST', body: { decisions }, signal
    });
  },

  /**
   * Free-text search over the taxonomy, as the correction picker needs (A11).
   *
   * **A null `list` is a search over every list, not a refusal.** It used to be
   * `if (!q || !list) return []`, which meant the picker drew "Nothing matches" having
   * sent nothing at all — and the widen action, which sets the list to null by design,
   * could never have returned anything either (#130). Both halves are the same line.
   *
   * The empty term stays answered here, without a round trip: both routes reject an empty
   * `q` with a 400, deliberately, because "an empty search returning all 224 entries reads
   * as a working search".
   */
  async searchSpecies(term, { list, signal } = {}) {
    const q = String(term || '').trim();
    if (!q) return [];
    const path = list
      ? `/species/list/${encodeURIComponent(list)}/search?q=${encodeURIComponent(q)}`
      : `/species/search?q=${encodeURIComponent(q)}`;
    return request(path, { signal });
  },

  /**
   * What each rail dimension can still offer under the filters already chosen (R15, A6).
   *
   * This replaces `MarpData.optionsFor(key, filters)` and `MarpData.reachableUnder(filters)`,
   * and it is F12 answered rather than F12 worked around. Those two scanned the whole
   * fixture **synchronously**, from a render path (`ui/menus.js:196`) and from inside two
   * actions (`store.js:890,901`) — which is not available over a network at any size, and
   * making them async would have changed `ui/menus.js` and `store.js`, a leak above `api/`.
   *
   * One call per **question** instead, held in `state.facets`, so the rail reads state
   * synchronously exactly as it always did and the leak does not happen. That is a better
   * outcome than the one A6 predicted, and it is worth saying so: the async change F12
   * warned about is avoided by asking once per question rather than once per menu.
   */
  async facets({ filters = {}, dimensions, signal } = {}) {
    const res = await request('/mosaic/observations/facets', {
      method: 'POST', body: facetsBody({ filters, dimensions }), signal
    });
    return (res && res.facets) || {};
  },

  /* The fixture's testing affordances have no counterpart against a real server, and
     saying so out loud is F17. `withoutLatency` in particular refuses to act in a browser
     precisely so that no browser tier can get an instant backend and pass a no-spinner
     assertion vacuously; there is nothing to switch off here. */
  filtersBody,
  idList
};
