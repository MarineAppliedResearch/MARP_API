/**
 * The mosaic query: filtered, sorted, paged observations for the picture reviewer.
 *
 * This is Phase 4 of #68 and the endpoint `frontend/apps/marp-mosaic-review` is
 * already built against -- `src/data.js` `queryPages()` is the fixture
 * implementation of the same contract, and this has to be substitutable for it.
 * The request and response envelope are #99's; what this phase settled is in
 * `.marp/task.md`.
 *
 * **Raw SQL rather than the Sequelize query builder (R14).** A `hasMany` include
 * combined with `limit` makes Sequelize emit a subquery and duplicate parent rows,
 * which is why every joined query in `observation.repository.js` is unpaginated.
 *
 * Four properties are the whole reason for the shape, and each is a requirement:
 *
 * - **one pass for a discontiguous page set** (R3). The matching set is walked and
 *   numbered once; each requested page is a band over the numbering, so asking for
 *   pages 1, 47 and 9,780 costs what asking for page 1 costs;
 * - **flat in depth** (R4). Page 9,780 costs what page 1 costs, because the cost is
 *   proportional to the matching set rather than to the offset;
 * - **deterministic ordering** (R2). `observation_id` is appended as the final sort
 *   term, always, whatever the client sent. #68 makes page membership
 *   query-derived, so a comparator that can return zero for two different rows
 *   means page one holds different observations on each visit;
 * - **the count is an ordinary aggregate over the materialised CTE** (A1), never
 *   `count(*) OVER ()`. That window has an empty frame, so its `WindowAgg` cannot
 *   emit a row until it has read the last one: it buffers the entire matching set
 *   into a second tuplestore and spills. Measured at production cardinality:
 *   348 ms and 14,613 kB to disk, against 293 ms and no extra buffering for the
 *   identical number taken as an aggregate.
 *
 * `AS MATERIALIZED` is not decoration. `(SELECT count(*) FROM matched)` needs the
 * CTE to be a real tuplestore rather than inlined into the outer query, and that
 * is also what makes R3 and R4 true.
 *
 * Refs #105, MarineAppliedResearch/MARP_API#68, MarineAppliedResearch/MARP_API#99.
 *
 * @fileoverview The mosaic page-set and status-count queries.
 * @author Isaac Travers
 * @module repository/mosaic
 */

const db = require('../model');
const { SESSION_TYPE_TO_SPECIES_LIST } = require('../db/species-lists');
const { HABITAT_SESSION_TYPE } = require('../db/habitat-keyframes');
const thumbnailRepository = require('./observation-thumbnail.repository');
const pictureRepository = require('./dataset-picture.repository');
const positionRepository = require('./position.repository');
const { scopeOf, filtersOf } = require('../service/position-query');

/**
 * The cap on one page-set request: 12 pages or 600 rows, whichever binds first.
 *
 * A request over it is **rejected**, never truncated (R5). A scheduler that
 * quietly gets fewer pages than it asked for believes it holds a set it does not,
 * and the reviewer meets that as a spinner on a page the cache was supposed to
 * have. Mirrors `MAX_PAGES` / `MAX_ROWS` in the mosaic's `src/data.js`.
 *
 * @constant
 * @type {number}
 */
const MAX_PAGES = 12;

/** @constant @type {number} */
const MAX_ROWS = 600;

/**
 * Up to two initials derived from a reviewer's existing username.
 *
 * Usernames with separators use the first and last parts (`i.travers` -> `IT`); a
 * single-part username uses its first two characters (`isaac` -> `IS`). Nothing is persisted:
 * the current review already references `users.user_id`, and this is only its compact
 * presentation in a mosaic row.
 *
 * @param {string|null} username - Existing users.username value.
 * @returns {string|null} Two uppercase initials, or null.
 */
function reviewerInitials(username) {
    const parts = String(username || '').split(/[\s._-]+/u).filter(Boolean);
    if (!parts.length) return null;
    const firstPart = Array.from(parts[0]);
    const initials = parts.length > 1
        ? (firstPart[0] || '') + (Array.from(parts[parts.length - 1])[0] || '')
        : firstPart.slice(0, 2).join('');
    return initials.toUpperCase() || null;
}

/**
 * A request this endpoint refuses: answered with `400`, not `500`.
 *
 * Validation sits beside the builder rather than in a service layer because the
 * builder is what defines what is valid -- the closed sort list, the closed status
 * vocabularies and the caps are all facts about the SQL it can emit.
 */
class MosaicRequestError extends Error {
    /**
     * @param {string} message - Why the request cannot be answered.
     */
    constructor(message) {
        super(message);
        this.name = 'MosaicRequestError';
        this.status = 400;
    }
}

/**
 * The two status dimensions, and the shape of their three-valued domains.
 *
 * **Undecided is the absence of a row** in `observation_review_current` (#103):
 * the projection's `CHECK` permits only `reviewed|flagged` for `scientific` and
 * `promoted|excluded` for `training`, and a withdrawal deletes the row. So each
 * dimension has three values, one of which is an absence, and that is what shapes
 * the predicate in {@link statusPredicate}.
 *
 * @constant
 * @type {Object}
 */
const STATUS_DIMENSIONS = {
    reviewStatus: { purpose: 'scientific', absent: 'unreviewed', decisions: ['reviewed', 'flagged'] },
    trainingDisposition: { purpose: 'training', absent: 'undecided', decisions: ['promoted', 'excluded'] },
};

/**
 * The closed list of sortable fields, and the expression each sorts on.
 *
 * Matches `SORT_FIELDS` in the mosaic's `src/model/filters.js`. A field outside
 * this list is a rejected request rather than a silent fallback to the default:
 * the contract calls it a closed list, and a client that mistypes a field would
 * otherwise get a different question answered without being told.
 *
 * `keyframe_count` is the one that is not a column. Sorting by it is the case A2
 * exists to answer, and the human accepted its cost with open eyes -- so it moves
 * the keyframe aggregate inside the matching set, where it runs per matching row.
 * Every other sort leaves the aggregate in the outer query (R9).
 *
 * @constant
 * @type {Object}
 */
const SORT_FIELDS = {
    confidence: 'o.confidence',
    keyframe_count: 'kc.keyframe_count',
    updatedAt: 'o."updatedAt"',
    obsID: 'o."obsID"',
};

/** The sort applied when the request names none. `DEFAULT_SORT` in the client. */
const DEFAULT_SORT = [{ field: 'confidence', dir: 'asc' }];

/**
 * Which annotation list this observation's session was recorded against, as SQL.
 *
 * **Generated from `db/species-lists.js` rather than written out**, so the mapping
 * that governs scientific meaning stays in one place. A second copy here would drift
 * the first time a session type is added, and nothing would say so.
 *
 * `btrim` because `speciesListForSessionType` trims before it looks up, and a type
 * that differs only by whitespace is the same type. A type the map does not name yields
 * null rather than a default, because a default would attribute an observation to a list
 * nobody chose. (`Other` used to be one; it opens Inverts now, as the old program does, #418.)
 *
 * @constant
 * @type {string}
 */
const SPECIES_LIST_CASE = [
    'CASE btrim(s.type)',
    ...Object.entries(SESSION_TYPE_TO_SPECIES_LIST)
        .map(([type, list]) => `            WHEN '${type}' THEN '${list}'`),
    // A type the map does not name may still *be* the name of a seeded list --
    // that is #223, and it is what lets a new model's sessions be reviewed
    // without a deploy. The subquery rather than a bare `btrim(s.type)` because
    // the list has to exist: naming a list that has no species on it would send
    // the correction picker somewhere with nothing in it.
    '            ELSE (SELECT sl.species_list FROM species sl',
    '                   WHERE sl.species_list = btrim(s.type) LIMIT 1)',
    '        END',
].join('\n');

/**
 * The row the tile renders, and nothing more (R13, A6).
 *
 * `processor_name` and `lineId` are deliberately absent: nothing draws either, and
 * `processor_name` is exactly the "who did how much work" the permission catalog
 * separates from `observations:read` -- carrying it would stop this being an
 * `observations:read` route (A7). `scientific_name` is out because whether the
 * mosaic shows scientific names is still open in #68, and adding a field later is
 * additive where removing one is not. `first_framenum` stays: it is free from the
 * same lateral that produces `keyframe_count`, and Phase 6 needs it to address a
 * thumbnail.
 *
 * **`species_comname` is owed to #111** the way `version` is owed to #106, and for
 * a defect rather than a preference. A species correction changes `species_id` and
 * deliberately never rewrites `comname`, which stays the label the list entry
 * carried when the annotator chose it. Without a second field the row can only
 * report the annotator label, so a corrected tile renders the **old animal**, for
 * ever, on every reload -- while the species *filter* is `o.species_id`, so
 * filtering for one species returns tiles labelled as another. Both are here, and
 * the difference between them is what #68's "was Bat Star" indicator draws from.
 *
 * **`review_reviewer_id` and `training_reviewer_id` are owed to Phase 8's A13** (#124).
 * The client draws "REVIEWED &middot; you" and derives `byMe`, and it was reading
 * `reviewed_by` / `flagged_by` / `training_approved_by` / `excluded_by` -- four columns
 * this row has never carried, so the attribution, the borrowed tag's tooltip and `byMe`
 * all silently became nothing (#124's F8). `observation_review_current` holds
 * `reviewer_id`, so the answer is one column per purpose.
 *
 * The existing ids remain, and #172 adds initials derived from each referenced user's
 * username at query time. No identity is duplicated into review history or its projection,
 * and neither the full username nor name leaves this repository. Like the fields above,
 * these keys are moved into `tests/mosaic-query.test.js`'s exact-key list rather than that
 * list being loosened.
 *
 * `version` is here and is **owed to Phase 5** (#106's D1) rather than wanted by
 * the tile. It is the only channel by which the reviewer's client can learn the
 * version it saw, and the three commit routes reject a request that omits one --
 * so without it `conflicted` could never fire and `observations.version` would be
 * a token nobody reads. A read path whose row cannot support the commit route
 * beside it is not a finished read path. Delete-only would have saved nothing:
 * the version has to be in the row either way.
 *
 * `thumbnail_status` is Phase 6's one addition (#118, R11) and it is **never
 * null**: an observation with no record at all reports `queued` rather than an
 * absence the client has no rendering for. That is honest because of the two
 * triggers behind it -- a thumbnail is enqueued when its keyframes are written,
 * and serving this page enqueues anything that still has no record, so a row
 * reporting `queued` really does have work behind it.
 * Only the status -- the picture's address is
 * `/api/v2/observations/{observation_id}/thumbnail`, derivable from a key the row
 * already carries, so a second field would be a URL repeated 45 times a page.
 * Like the two above it, the key was **moved into**
 * `tests/mosaic-query.test.js`'s exact-key list rather than the list being
 * loosened -- naming the exact keys is the tripwire.
 *
 * `species_list` is #130's A1, and it is the **session's** list rather than the
 * current species'. The correction picker has to be scoped to a list, because a
 * common name identifies a species only within one; scoping it by the species the
 * observation is classified as *now* would mean an observation corrected onto the
 * wrong list only ever offers candidates from that wrong list, and the mistake
 * becomes unfixable through the tool. The session type is the invariant, the server
 * already owns the map (`db/species-lists.js`), and sending the resolved list keeps
 * a second copy of that map out of the browser. Like the fields above it, the key
 * was **moved into** `tests/mosaic-query.test.js`'s exact-key list rather than the
 * list being loosened.
 *
 * The column list is written out rather than `o.*` so that a column added to
 * `observations` does not silently join the payload.
 *
 * @constant
 * @type {string}
 */
/**
 * Where an observation's picture stands, as one word: the Picture filter, its counts and the
 * tile all read this one expression (#287).
 *
 * Isaac, 2026-11-12: "the mosaic viewer needs a way to filter by only images that are
 * actually available". `available` is a picture to look at; `preparing` is queued or never
 * asked for; `no video` is the media server having no such video (nothing matched, or the
 * match was too weak to trust); `no image` is any other failure, some of which are retried.
 * A scalar subquery rather than a join, so a predicate can use it in any statement.
 *
 * @constant
 * @type {string}
 */
const PICTURE_STATE = `coalesce((
        SELECT CASE WHEN pt.status = 'ready' THEN 'available'
                    WHEN pt.status = 'failed' AND pt.permanent
                         AND (pt.last_error LIKE '${thumbnailRepository.NO_VIDEO_ERRORS.noMatch}%'
                              OR pt.last_error LIKE '${thumbnailRepository.NO_VIDEO_ERRORS.weakMatch}%')
                         THEN 'no video'
                    WHEN pt.status = 'failed' THEN 'no image'
                    ELSE 'preparing' END
          FROM observation_thumbnails pt
         WHERE pt.observation_id = o.observation_id), 'preparing')`;

/** The values `PICTURE_STATE` takes, which are all a Picture filter may ask for. */
const PICTURE_STATES = ['available', 'preparing', 'no video', 'no image'];

/**
 * Whether the Dive map can place an observation (#393): its session is on a transect with
 * times, and the ROV's track has a position inside them. Reads `s` (sessions).
 *
 * @constant
 * @type {string}
 */
const POSITIONED = `EXISTS (SELECT 1 FROM transects px
          WHERE px.id = s.transect_id AND px.start_utc IS NOT NULL AND px.end_utc IS NOT NULL
            AND EXISTS (SELECT 1 FROM position_samples pps
                         WHERE pps.dive_id = px.dive_id AND pps.latitude IS NOT NULL
                           AND pps.recorded_at BETWEEN px.start_utc AND px.end_utc))`;

const ROW_COLUMNS = `
        o.observation_id,
        o.version,
        o."obsID",
        o.confidence,
        o.comname,
        sp.comname AS species_comname,
        o.tc,
        o.etc,
        o.observed_at,
        s.dive,
        s.line,
        s.type AS session_type,
        ${SPECIES_LIST_CASE} AS species_list,
        p.name AS project_name,
        rc.decision AS review_decision,
        rc.reason   AS flag_reason,
        rc.note     AS review_note,
        rc.reviewer_id AS review_reviewer_id,
        review_user.username AS review_reviewer_username,
        rt.decision AS training_decision,
        rt.reason   AS exclusion_reason,
        rt.note     AS training_note,
        rt.reviewer_id AS training_reviewer_id,
        training_user.username AS training_reviewer_username,
        k.keyframe_count,
        k.first_framenum,
        coalesce(th.status, 'queued') AS thumbnail_status,
        -- #287: available, preparing, no video or no image, as the Picture filter reads it.
        ${PICTURE_STATE} AS picture_state,
        th.full_frame_status,
        coalesce(th.full_frame_permanent, false) AS full_frame_permanent,
        th.full_frame_last_error AS full_frame_reason,
        th.full_frame_framenum,
        th.full_frame_width,
        th.full_frame_height,
        th.full_frame_box,
        hab.overlaps AS habitat_overlaps,
        -- #393: on a transect with times and a track, so the Dive map can show where it was seen.
        ${POSITIONED} AS positioned`;

/**
 * Time of day, in `interval`, from the `tc` a row carries.
 *
 * Mirrors `timeOfDayMs` in the mosaic's `src/model/match.js` exactly, and for the
 * same reasons: the optional day group is **ignored**, because a dive crossing
 * midnight writes `1.00:15:33` and the day component says the dive rolled over
 * rather than which hour the observation happened in; a leading sign is ignored,
 * because a negative value formats with the sign in front of everything; and the
 * pattern is anchored, so a `tc` that carries a date rather than a bare clock
 * yields null and is excluded from a time window exactly as the fixture excludes
 * it.
 *
 * This extracts a clock and casts it. It does not reproduce the `TimeSpan`
 * arithmetic `db/timecode.js` owns -- no tick division, no millisecond
 * truncation -- because `tc` is written truncated at the second (`deriveTc`) and
 * a window is a comparison rather than a computation.
 *
 * @constant
 * @type {string}
 */
const TIME_OF_DAY = `substring(o.tc from '^-?(?:[0-9]+\\.)?([0-9]{1,2}:[0-9]{2}:[0-9]{2})')::interval`;

/**
 * Is a value narrowing anything?
 *
 * **An empty or absent value means not filtering** (R8), never the owning mode's
 * default. Both status dimensions are sent on every query (#89) and both may be
 * empty; reading an empty array as a default drops rows silently.
 *
 * @param {*} value - Whatever the request carried for one dimension.
 * @returns {boolean} True when the dimension narrows the result.
 */
function isActive(value) {
    if (Array.isArray(value)) {
        return value.length > 0;
    }

    return Boolean(value && (value.from != null || value.to != null));
}

/**
 * A multi-select value as a clean array, or null when it is not filtering.
 *
 * @param {*} value - The request's value for a set dimension.
 * @param {string} key - Dimension name, for the error message.
 * @returns {Array|null} The values, or null.
 * @throws {MosaicRequestError} If the value is neither an array nor absent.
 */
function setValue(value, key) {
    if (value == null) {
        return null;
    }

    if (!Array.isArray(value)) {
        throw new MosaicRequestError(`filters.${key} must be an array of values`);
    }

    return value.length ? value : null;
}

/**
 * A finite number from a range end, or null.
 *
 * @param {*} value - One end of a range.
 * @param {string} label - What to call it in an error.
 * @returns {number|null} The number, or null when the end is open.
 * @throws {MosaicRequestError} If the end is present and not a number.
 */
function rangeEnd(value, label) {
    if (value == null || value === '') {
        return null;
    }

    const n = Number(value);

    if (!Number.isFinite(n)) {
        throw new MosaicRequestError(`${label} must be a number`);
    }

    return n;
}

/**
 * `HH:MM[:SS]` normalised to a Postgres-castable clock, plus its seconds of day.
 *
 * Accepts what the rail's text fields produce -- `9:30` as well as `09:30` --
 * because the ends are typed rather than chosen from a native time input (#81 B3).
 *
 * @param {*} value - One end of a time window.
 * @param {string} label - What to call it in an error.
 * @returns {{text: string, seconds: number}|null} The clock, or null when open.
 * @throws {MosaicRequestError} If the end is present and is not a time of day.
 */
function clockEnd(value, label) {
    if (value == null || value === '') {
        return null;
    }

    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value).trim());

    if (!m) {
        throw new MosaicRequestError(`${label} must be a time of day as HH:MM`);
    }

    const [hh, mm, ss] = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];

    if (hh > 23 || mm > 59 || ss > 59) {
        throw new MosaicRequestError(`${label} is not a time of day`);
    }

    return {
        text: `${String(hh).padStart(2, '0')}:${m[2]}:${String(ss).padStart(2, '0')}`,
        seconds: (hh * 3600) + (mm * 60) + ss,
    };
}

/**
 * `YYYY-MM-DD`, a day in UTC, for the date filter (#76).
 *
 * @param {*} value - One end of a date range.
 * @param {string} label - What to call it in an error.
 * @returns {string|null} The day, or null when open.
 * @throws {MosaicRequestError} If the end is present and is not a real day.
 */
function dayEnd(value, label) {
    if (value == null || value === '') {
        return null;
    }

    const text = String(value).trim();

    // Round-tripped, so 2021-02-30 is refused rather than read as 2 March.
    const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;

    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== text) {
        throw new MosaicRequestError(`${label} must be a date as YYYY-MM-DD`);
    }

    return text;
}

/**
 * Every observation in one video that the Mosaic's query matches, with the span of its
 * keyframes (#181).
 *
 * The same predicates as the grid's own pages, plus the video, so "matches the query" means
 * exactly what it means on the page. Status filters included: what the reviewer is looking
 * at is the question. `exclude` is not applied -- it is the grid's paging bookkeeping, not
 * part of the question. An observation with no keyframes is never in the Mosaic, and is not
 * here either -- except a habitat stretch, which has a start and an end keyframe worked out
 * from its times (#287, A20 and A22): it comes back with `keyframe_rows` 0 and its times.
 * **The opened observation gets no exemption** (Isaac, 2026-10-14). It used to be answered
 * whatever the filters said, so the reviewer could still work on the one they came for; the
 * cost was a drawing that did not match the question, and that is the half that matters. A
 * query that excludes it draws it nowhere, like any other.
 *
 * @param {Object} request
 * @param {Object} [request.filters] - The Mosaic's filters body.
 * @param {string} request.videoSource - The video, as observations record it.
 * @param {number} request.include - The observation that was opened. Named so the page can
 *   be told whether its own observation is among the matches, not to exempt it.
 * @param {number} request.limit - How many rows at most; one more is asked for, to tell.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 */
function buildVideoObservationsQuery({ filters = {}, videoSource, include, limit }) {
    const bind = binder();
    const where = predicates(filters, bind);
    const video = bind.add(videoSource);
    const matching = where.length ? `(${where.join('\n       AND ')})` : 'true';

    const sql = `
SELECT o.observation_id, o.species_id, coalesce(sp.comname, o.comname) AS comname,
       o."obsID" AS obs_id, o.version, o.count, o.session_id, (o.gpu_job_id IS NOT NULL) AS machine, o."mediaPosition" AS media_position,
       ks.first_framenum, ks.last_framenum, ks.has_end, ks.n AS keyframe_rows,
       s.type AS session_type, o.tc, o.etc,
       rc.decision AS review_decision, rc.reason AS flag_reason,
       -- For the video page's panel (#415): a model's confidence and which model, or the person
       -- who recorded it -- the observation's own recorder, as the Dive map shows it.
       o.confidence, o.ml_model_id, mm.name AS model_name,
       COALESCE(NULLIF(ru.name, ''), ru.username) AS recorded_by
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN species sp ON sp.id = o.species_id
  LEFT JOIN ml_models mm ON mm.id = o.ml_model_id
  LEFT JOIN users ru ON ru.user_id = o.user_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  JOIN LATERAL (
        SELECT min(framenum) AS first_framenum, max(framenum) AS last_framenum, count(*) AS n,
               bool_or(type = 'end') AS has_end
          FROM keyframes
         WHERE observation_id = o.observation_id) ks ON true
 WHERE o.video_source = ${video}
   AND (ks.n > 0 OR s.type = ${bind.add(HABITAT_SESSION_TYPE)})
   AND ${matching}
 ORDER BY o.observation_id
 LIMIT ${bind.add(limit + 1)}`;

    return { sql, bind: bind.values };
}

/**
 * The observations in one video the Mosaic's query matches that have no box (#415): imported
 * survey records and anything else recorded at a moment in the video rather than boxed in it.
 * The video page lists them and marks them on its timeline, and draws nothing on the picture,
 * because there is nothing to draw. Habitat stretches are left out: the timeline has them.
 *
 * @param {Object} request
 * @param {Object} [request.filters] - The Mosaic's filters body.
 * @param {string} request.videoSource - The video, as observations record it.
 * @param {number} request.limit - How many rows at most; one more is asked for, to tell.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 */
function buildUnboxedVideoObservationsQuery({ filters = {}, videoSource, limit }) {
    const bind = binder();
    const where = predicates(filters, bind);
    const video = bind.add(videoSource);
    const matching = where.length ? `(${where.join('\n       AND ')})` : 'true';

    const sql = `
SELECT o.observation_id, o.species_id, coalesce(sp.comname, o.comname) AS comname,
       o."obsID" AS obs_id, o.version, o.count, o.session_id, (o.gpu_job_id IS NOT NULL) AS machine,
       o."mediaPosition" AS media_position, s.type AS session_type, o.tc, o.etc,
       rc.decision AS review_decision, rc.reason AS flag_reason,
       o.confidence, o.ml_model_id, mm.name AS model_name,
       COALESCE(NULLIF(ru.name, ''), ru.username) AS recorded_by
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN species sp ON sp.id = o.species_id
  LEFT JOIN ml_models mm ON mm.id = o.ml_model_id
  LEFT JOIN users ru ON ru.user_id = o.user_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
 WHERE o.video_source = ${video}
   AND NOT EXISTS (SELECT 1 FROM keyframes k WHERE k.observation_id = o.observation_id)
   AND s.type IS DISTINCT FROM ${bind.add(HABITAT_SESSION_TYPE)}
   AND ${matching}
 ORDER BY o.observation_id
 LIMIT ${bind.add(limit + 1)}`;

    return { sql, bind: bind.values };
}

/**
 * Collects `$n` bind parameters in order, so a fragment never has to know its own
 * position in the statement.
 *
 * @returns {{add: Function, values: Array}} `add(value)` returns the placeholder.
 */
function binder() {
    const values = [];

    return {
        add(value) {
            values.push(value);
            return `$${values.length}`;
        },
        values,
    };
}

/**
 * The predicate for one status dimension (R6, R7).
 *
 * The domain has three values and one of them is the **absence** of a projection
 * row, so which join the selected set becomes depends on whether it includes that
 * absent value:
 *
 * - a set that **excludes** it is a **semi-join** -- `EXISTS (… decision = ANY(…))`;
 * - a set that **includes** it is an **anti-join over the complement** --
 *   `NOT EXISTS (… decision = ANY(the values not selected))`. The default question
 *   `['unreviewed','flagged']` is therefore `NOT EXISTS (… decision = 'reviewed')`;
 * - a set covering **every** value is no predicate at all, which is what Delete
 *   Mode's `trainingDisposition` default produces.
 *
 * **Never `coalesce(decision, 'unreviewed') IN (…)`.** That demotes the decision
 * test to a post-join filter and loses the index-only scan on
 * `observation_review_current_purpose_decision_idx`; both forms above keep it.
 * Confirmed from the plans -- see *Decisions* in `.marp/task.md`.
 *
 * @param {string} key - `reviewStatus` or `trainingDisposition`.
 * @param {Array<string>} selected - The statuses the reviewer has ticked.
 * @param {Object} bind - The {@link binder} collecting parameters.
 * @returns {string|null} SQL, or null when the dimension is not narrowing.
 * @throws {MosaicRequestError} If a value is outside the dimension's vocabulary.
 */
function statusPredicate(key, selected, bind) {
    const dimension = STATUS_DIMENSIONS[key];
    const domain = [dimension.absent, ...dimension.decisions];
    const wanted = [...new Set(selected)];

    for (const value of wanted) {
        if (!domain.includes(value)) {
            throw new MosaicRequestError(
                `filters.${key} does not take "${value}"; it takes ${domain.map((v) => `"${v}"`).join(', ')}`
            );
        }
    }

    // Every value selected is the same question as none selected.
    if (wanted.length === domain.length) {
        return null;
    }

    const purpose = bind.add(dimension.purpose);

    if (!wanted.includes(dimension.absent)) {
        const decisions = bind.add(wanted);

        return `EXISTS (SELECT 1 FROM observation_review_current rcf
                         WHERE rcf.observation_id = o.observation_id
                           AND rcf.purpose = ${purpose}
                           AND rcf.decision = ANY(${decisions}::varchar[]))`;
    }

    // The complement: everything the reviewer did not tick, which by construction
    // is all real decisions, so the anti-join never has to reason about absence.
    const complement = bind.add(dimension.decisions.filter((d) => !wanted.includes(d)));

    return `NOT EXISTS (SELECT 1 FROM observation_review_current rcf
                         WHERE rcf.observation_id = o.observation_id
                           AND rcf.purpose = ${purpose}
                           AND rcf.decision = ANY(${complement}::varchar[]))`;
}

/** What `filters.pictureReview` may ask about a track's pictures in a dataset (#271). */
/* Its own words rather than `flagged` and `reviewed`: the Mosaic reads status counts by value
   alone, so a value shared with another dimension would show that dimension's count. */
const PICTURE_REVIEW_STATES = ['unchecked', 'picture-flagged', 'picture-checked'];

/**
 * A built dataset's tracks (#271): the observations it holds pictures of, optionally only
 * in some splits, and optionally by the state of those pictures' review.
 *
 * - `unchecked`: some picture of it in the dataset has no decision yet;
 * - `picture-flagged`: some picture of it in the dataset is flagged;
 * - `picture-checked`: every one of them is decided, and none is flagged.
 *
 * @param {Object} filters - The request's filters.
 * @param {Object} bind - From `binder()`.
 * @param {Array<string>} where - Predicates so far; appended to.
 * @throws {MosaicRequestError} If a value cannot be served.
 */
function datasetPredicates(filters, bind, where) {
    const datasets = setValue(filters.dataset, 'dataset');

    // A split or a review state means nothing without a dataset, so alone they narrow nothing.
    if (!datasets) return;

    if (datasets.some((value) => !Number.isInteger(value))) {
        throw new MosaicRequestError(`filters.dataset takes integer ids, not ${JSON.stringify(datasets[0])}`);
    }

    const splits = setValue(filters.datasetSplit, 'datasetSplit');
    const own = `dp.observation_id = o.observation_id AND dp.dataset_id = ANY(${bind.add(datasets)}::int[])`
        + (splits ? ` AND dp.split = ANY(${bind.add(splits)}::varchar[])` : '');
    const pictures = (extra) => `EXISTS (SELECT 1 FROM dataset_pictures dp
                 LEFT JOIN picture_review_current pr ON pr.observation_id = dp.observation_id AND pr.framenum = dp.framenum
                WHERE ${own}${extra})`;

    where.push(pictures(''));

    const states = setValue(filters.pictureReview, 'pictureReview');

    if (states) {
        const unknown = states.find((value) => !PICTURE_REVIEW_STATES.includes(value));

        if (unknown !== undefined) {
            throw new MosaicRequestError(`filters.pictureReview takes ${PICTURE_REVIEW_STATES.join(', ')}, not ${JSON.stringify(unknown)}`);
        }

        const either = states.map((state) => ({
            unchecked: pictures(' AND pr.decision IS NULL'),
            'picture-flagged': pictures(" AND pr.decision = 'flagged'"),
            'picture-checked': `NOT ${pictures(" AND (pr.decision IS NULL OR pr.decision = 'flagged')")}`,
        })[state]);

        where.push(`(${either.join(' OR ')})`);
    }
}

/**
 * Every predicate the request asks for, as SQL fragments.
 *
 * @param {Object} filters - The request's `filters` object.
 * @param {Object} bind - The {@link binder} collecting parameters.
 * @param {Object} [options]
 * @param {boolean} [options.status=true] - Include the two status dimensions.
 * The counts query passes false: it applies the **non-status** filters only (R10),
 * deliberately, because `ui/chrome.js` reads `state.counts[value]` by value alone.
 * @returns {Array<string>} The `WHERE` terms, to be joined with `AND`.
 * @throws {MosaicRequestError} If a filter is unserviceable or malformed.
 */
function predicates(filters, bind, { status = true } = {}) {
    const where = [];
    const set = (key, expression, cast) => {
        const values = setValue(filters[key], key);

        if (!values) {
            return;
        }

        // An id dimension given names rather than ids is a rejected request, not
        // a database type error surfacing as a 500 -- and not a filter that
        // silently matches nothing either, which is the worse of the two.
        if (cast === 'int[]' && values.some((value) => !Number.isInteger(value))) {
            throw new MosaicRequestError(`filters.${key} takes integer ids, not ${JSON.stringify(values[0])}`);
        }

        where.push(`${expression} = ANY(${bind.add(values)}::${cast})`);
    };

    set('project', 'p.name', 'varchar[]');
    set('dive', 's.dive', 'varchar[]');
    set('line', 's.line', 'varchar[]');
    set('sessionType', 's.type', 'varchar[]');
    set('session', 'o.session_id', 'int[]');
    // A4: species_id and only species_id. It finds the organism, where `comname`
    // finds rows whose label text matches a name that may since have moved --
    // lists were renamed and renumbered under records that were correct when they
    // were made. The client still sends a name; that rename is Phase 8's.
    set('species', 'o.species_id', 'int[]');
    set('model', 'o.ml_model_id', 'int[]');
    // One observation, or a few: what the Dive map opens when one is clicked (#393).
    set('observationId', 'o.observation_id', 'int[]');

    // A Dive map query, carried over whole as its own parameters (#393): only the observations
    // the map draws for it. Read by the map's own reader, so it means what it meant there.
    const maps = setValue(filters.map, 'map');
    if (maps) {
        for (const value of maps) {
            if (typeof value !== 'string' || value.length > 20000) {
                throw new MosaicRequestError('filters.map takes a Dive map query, its parameters as one string');
            }
            const query = Object.fromEntries(new URLSearchParams(value));
            let sql;
            try {
                sql = positionRepository.mapQuerySql(scopeOf(query, { optional: true }), filtersOf(query));
            } catch (error) {
                throw new MosaicRequestError(`filters.map: ${error.message}`);
            }
            where.push(`o.observation_id IN (${sql})`);
        }
    }

    datasetPredicates(filters, bind, where);

    // #287: only tiles whose picture is in a given state -- "only images actually available".
    const pictures = setValue(filters.picture, 'picture');
    if (pictures) {
        const unknown = pictures.find((value) => !PICTURE_STATES.includes(value));
        if (unknown !== undefined) {
            throw new MosaicRequestError(`filters.picture takes ${PICTURE_STATES.join(', ')}, not ${JSON.stringify(unknown)}`);
        }
        where.push(`${PICTURE_STATE} = ANY(${bind.add(pictures)}::varchar[])`);
    }

    // #336: one inference run. Scientific data is read per run for each dive (Isaac,
    // 2026-11-09), so the same model run twice on a video is never counted together. **A
    // run is one submission**: every video of a dive submitted together, for one model --
    // `gpu_jobs.submission_id`. A job from before that existed and somehow left out of the
    // backfill falls back to its batch, then to itself as `job-<id>`. A subquery, so no
    // query that uses these predicates has to join `gpu_jobs` to be able to.
    const runs = setValue(filters.run, 'run');
    if (runs) {
        if (runs.some((value) => typeof value !== 'string' || !RUN_ID.test(value))) {
            throw new MosaicRequestError(
                `filters.run takes run ids -- a submission's id, or job-<id> -- not ${JSON.stringify(runs[0])}`
            );
        }
        where.push(`o.gpu_job_id IN (SELECT j.id FROM gpu_jobs j
                     WHERE ${RUN_KEY('j', 'j.id')} = ANY(${bind.add(runs)}::varchar[]))`);
    }

    if (isActive(filters.confidence)) {
        const from = rangeEnd(filters.confidence.from, 'filters.confidence.from');
        const to = rangeEnd(filters.confidence.to, 'filters.confidence.to');

        if (from != null) {
            where.push(`o.confidence >= ${bind.add(from)}`);
        }

        if (to != null) {
            where.push(`o.confidence <= ${bind.add(to)}`);
        }
    }

    // #76 (Isaac, 2026-11-09): **`date` is a real date**, the UTC day an observation
    // was seen, from `observed_at`. Under A17 it read `tc` as a moment because nothing
    // held a date; now something does, and time of day is `timeOfDay`'s job.
    //
    // Whole days, inclusive at both ends. A row whose video has no clock set has no
    // date, cannot answer, and is excluded -- and counted, by
    // `countUnanswerableForDate`, so the filter never silently omits.
    if (isActive(filters.date)) {
        const from = dayEnd(filters.date.from, 'filters.date.from');
        const to = dayEnd(filters.date.to, 'filters.date.to');

        if (from) {
            where.push(`o.observed_at >= ${bind.add(from)}::date::timestamp AT TIME ZONE 'UTC'`);
        }

        if (to) {
            where.push(`o.observed_at < (${bind.add(to)}::date + 1)::timestamp AT TIME ZONE 'UTC'`);
        }
    }

    if (isActive(filters.timeOfDay)) {
        const from = clockEnd(filters.timeOfDay.from, 'filters.timeOfDay.from');
        const to = clockEnd(filters.timeOfDay.to, 'filters.timeOfDay.to');

        if (from && to) {
            const f = bind.add(from.text);
            const t = bind.add(to.text);

            // A window may wrap: 22:00 to 02:00 is one night, not two ranges, and
            // inside a wrapped window the test is "or" rather than "and". Writing
            // it as "and" is the single most common way this goes wrong, and it
            // then returns nothing at all.
            where.push(from.seconds <= to.seconds
                ? `(${TIME_OF_DAY} >= ${f}::interval AND ${TIME_OF_DAY} <= ${t}::interval)`
                : `(${TIME_OF_DAY} >= ${f}::interval OR ${TIME_OF_DAY} <= ${t}::interval)`);
        } else if (from) {
            where.push(`${TIME_OF_DAY} >= ${bind.add(from.text)}::interval`);
        } else if (to) {
            where.push(`${TIME_OF_DAY} <= ${bind.add(to.text)}::interval`);
        }
    }

    if (status) {
        for (const key of Object.keys(STATUS_DIMENSIONS)) {
            const values = setValue(filters[key], key);

            if (values) {
                const predicate = statusPredicate(key, values, bind);

                if (predicate) {
                    where.push(predicate);
                }
            }
        }
    }

    return where;
}

/**
 * The pages a request is actually asking for: de-duplicated, ascending, capped.
 *
 * @param {*} pages - The request's `pages`.
 * @param {number} pageSize - Rows per page.
 * @returns {Array<number>} Page numbers, ascending.
 * @throws {MosaicRequestError} If a page is not a page number, or the cap is exceeded.
 */
function requestedPages(pages, pageSize) {
    if (!Array.isArray(pages)) {
        throw new MosaicRequestError('pages must be an array of page numbers');
    }

    const wanted = [...new Set(pages)].sort((a, b) => a - b);

    for (const page of wanted) {
        if (!Number.isInteger(page) || page < 1) {
            throw new MosaicRequestError(`${JSON.stringify(page)} is not a page number; pages are 1-based integers`);
        }
    }

    if (wanted.length > MAX_PAGES) {
        throw new MosaicRequestError(`${wanted.length} pages asked for; the cap is ${MAX_PAGES}`);
    }

    if (wanted.length * pageSize > MAX_ROWS) {
        throw new MosaicRequestError(`${wanted.length * pageSize} rows asked for; the cap is ${MAX_ROWS}`);
    }

    return wanted;
}

/**
 * The sort terms to apply, with `observation_id` appended.
 *
 * **Appended always, unconditionally, and regardless of what the client sent**
 * (R2). The client appends it too; both appending is correct and neither may stop.
 *
 * @param {*} sort - The request's `sort`: an array of `{ field, dir }`.
 * @returns {Array<Object>} Normalised terms, ending with `observation_id`.
 * @throws {MosaicRequestError} If a term names a field outside the closed list.
 */
function sortTerms(sort) {
    const given = (Array.isArray(sort) && sort.length) ? sort : DEFAULT_SORT;
    const terms = [];

    for (const term of given) {
        const field = term && term.field;

        if (!Object.prototype.hasOwnProperty.call(SORT_FIELDS, field)) {
            throw new MosaicRequestError(
                `sort field "${field}" is not one of ${Object.keys(SORT_FIELDS).join(', ')}`
            );
        }

        // A second term on the same field can never be reached, so it is not a term.
        if (!terms.some((t) => t.field === field)) {
            terms.push({ field, dir: (term && term.dir === 'desc') ? 'desc' : 'asc' });
        }
    }

    terms.push({ field: 'observation_id', dir: 'asc' });

    return terms;
}

/**
 * The `ORDER BY` list for a set of normalised sort terms.
 *
 * No explicit `NULLS` clause: Postgres sorts nulls last in `ASC`, which is what
 * puts the lowest-confidence *scored* rows on the first pages of the default
 * question and every unscored row on the last. That is the wanted behaviour and it
 * is invisible until somebody pages to the end, which is why it is written down.
 *
 * @param {Array<Object>} terms - From {@link sortTerms}.
 * @returns {string} The `ORDER BY` list, without the keyword.
 */
function orderBy(terms) {
    return terms
        .map((t) => `${t.field === 'observation_id' ? 'o.observation_id' : SORT_FIELDS[t.field]} ${t.dir === 'desc' ? 'DESC' : 'ASC'}`)
        .join(', ');
}

/**
 * Build the page-set statement and its bind parameters.
 *
 * Exported so a test can assert against the SQL itself. R9 -- that
 * `keyframe_count` is never computed over the whole matching set for a request
 * that does not sort by it -- is not observable from a row count on a database
 * holding one observation, so it is asserted here instead.
 *
 * @param {Object} request - The validated, normalised request.
 * @param {Object} request.filters - The ten rail dimensions plus the two status ones.
 * @param {Array<Object>} request.sort - `{ field, dir }` terms.
 * @param {number} request.pageSize - Rows per page.
 * @param {Array<number>} request.pages - Ascending, de-duplicated page numbers.
 * @param {Array<number>} [request.exclude] - Ids pinned to a committed page.
 * @param {boolean} [request.includeTotal] - Whether to count the matching set.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 * @throws {MosaicRequestError} If any part of the request is unserviceable.
 */
function buildPageSetQuery({ filters = {}, sort, pageSize, pages, exclude, includeTotal = false }) {
    const bind = binder();
    const terms = sortTerms(sort);
    const where = predicates(filters, bind);

    // Read from either the contract's own field or `filters.excludeIds`, where the
    // client's `queryFilters` puts it, exactly as the fixture's `queryPages` does --
    // so the store can hand the same filters object to both and neither silently
    // stops excluding.
    const excluded = setValue(exclude != null ? exclude : filters.excludeIds, 'exclude');

    if (excluded) {
        if (excluded.some((id) => !Number.isInteger(id))) {
            throw new MosaicRequestError('exclude takes observation ids as integers');
        }

        // Suppression at serve time rather than in the cache key: the pinned set
        // grows on every commit, and in the key every commit would discard the
        // whole client cache (#99 A4).
        where.push(`o.observation_id <> ALL(${bind.add(excluded)}::int[])`);
    }

    // The keyframe aggregate belongs in the OUTER query, where it runs at most
    // once per returned row -- 600 index lookups under the cap, against an index
    // that already exists (R9). It moves inside the matching set only when the
    // sort names it, because `row_number()` cannot be assigned until the value
    // being sorted on exists. That is the 614 ms the human accepted for the
    // "Track length" sort, and it is one sort option of four.
    const sortsOnKeyframes = terms.some((t) => t.field === 'keyframe_count');

    /* A habitat stretch with no keyframes stored is counted with the start and end worked
       out from its times (#287, A20 and A22): one when it has no later end. Both places
       this runs have the session joined as `s`. The type is a constant, written in rather
       than bound, so a query with no filters still binds only its page bounds. */
    const keyframeLateral = `LEFT JOIN LATERAL (
            SELECT CASE WHEN count(*) = 0 AND s.type = '${HABITAT_SESSION_TYPE}'
                             AND o."mediaPosition" IS NOT NULL
                        THEN CASE WHEN o.etc > o.tc THEN 2 ELSE 1 END
                        ELSE count(*)::int END AS keyframe_count,
                   min(framenum) AS first_framenum
              FROM keyframes
             WHERE observation_id = o.observation_id) `;

    const bands = pages
        .map((page) => `m.rn BETWEEN ${bind.add(((page - 1) * pageSize) + 1)} AND ${bind.add(page * pageSize)}`)
        .join(' OR ');

    // `tally` is one row whatever the filters match, and the page rows hang off it
    // by `LEFT JOIN … ON true`. That is what makes `includeTotal` survive a page
    // set entirely past the end (R5): the scheduler asks for the tail before it
    // knows the count, and a bare projection would return no rows and so no total.
    const tally = includeTotal
        ? 'SELECT count(*)::int AS total FROM matched'
        : 'SELECT NULL::int AS total';

    const sql = `
WITH matched AS MATERIALIZED (
    SELECT o.observation_id,
           row_number() OVER (ORDER BY ${orderBy(terms)}) AS rn
      FROM observations o
      LEFT JOIN sessions s ON s.session_id = o.session_id
      LEFT JOIN projects p ON p.project_id = o.project_id${sortsOnKeyframes ? `\n      ${keyframeLateral}kc ON true` : ''}
     ${where.length ? `WHERE ${where.join('\n       AND ')}` : ''}
),
tally AS (${tally}),
banded AS (
    SELECT m.rn, m.observation_id
      FROM matched m
     WHERE ${bands || 'false'}
)
SELECT t.total,
       m.rn,${ROW_COLUMNS}
  FROM tally t
  LEFT JOIN banded m ON true
  LEFT JOIN observations o ON o.observation_id = m.observation_id
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN species sp ON sp.id = o.species_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
  LEFT JOIN users review_user ON review_user.user_id = rc.reviewer_id
  LEFT JOIN users training_user ON training_user.user_id = rt.reviewer_id
  LEFT JOIN observation_thumbnails th ON th.observation_id = o.observation_id
  ${keyframeLateral}k ON true
  -- What else a habitat stretch's line recorded while it ran (#287), so a reviewer judging
  -- "is this Rock?" sees that Cobble lies on top. Per returned row only. tc and etc are
  -- written as hh:mm:ss, so comparing them as text compares them as times.
  LEFT JOIN LATERAL (
        SELECT array_agg(DISTINCT o2.comname ORDER BY o2.comname) AS overlaps
          FROM observations o2
         WHERE s.type = '${HABITAT_SESSION_TYPE}'
           AND o2.session_id = o.session_id
           AND o2.observation_id <> o.observation_id
           AND o2.comname IS DISTINCT FROM o.comname
           AND o2.tc < o.etc AND o2.etc > o.tc) hab ON true
 ORDER BY m.rn`;

    return { sql, bind: bind.values };
}

/**
 * How many rows the date filter **could not answer for**, for one question.
 *
 * #76 built this reporting so a date filter could never silently omit. A row is
 * unanswerable when it has no `observed_at` -- its video has no clock set -- and is
 * excluded by the predicate above. A number the reviewer can see is the difference
 * between a filter and a lie.
 *
 * **Computed only while the date filter is active**, because it is a second pass over the
 * matching set and the answer is zero by definition when nothing is filtering on it.
 *
 * The predicates are built **without** the date terms, so this counts over the set the
 * reviewer would have had — otherwise it would count over a set the filter has already
 * removed them from, which is zero always and reads as working.
 *
 * @async
 * @param {Object} filters - The request's `filters`.
 * @returns {Promise<number>} How many matching rows have no date.
 */
async function countUnanswerableForDate(filters) {
    if (!isActive(filters.date)) {
        return 0;
    }

    const bind = binder();
    const where = predicates({ ...filters, date: null }, bind);

    const sql = `
SELECT count(*)::int AS n
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
 ${where.length ? `WHERE ${where.join('\n   AND ')}\n   AND` : 'WHERE'} o.observed_at IS NULL`;

    const [row] = await db.sequelize.query(sql, {
        bind: bind.values,
        type: db.Sequelize.QueryTypes.SELECT,
    });

    return row ? row.n : 0;
}

/**
 * The set dimensions the rail can offer, and where each one's value and label come from.
 *
 * A6 (#124): the rail must offer only what is **still reachable under the filters already
 * chosen** — "offering a dive that returns nothing is worse than not offering it" — and
 * before this there was no query that could answer it. The client's fixture scanned 3,000
 * rows in memory, synchronously, which is not available at 440,000.
 *
 * `value` is what a filter takes and `label` is what a reviewer reads, and for three of
 * the seven they are different columns. That asymmetry is the schema's rather than a
 * choice: a species name lives on `species`, a model name on `ml_models`, and a session
 * has no name at all, so its id is the honest label.
 *
 * `list` is only meaningful for species, and it is here because a common name identifies a
 * species **only within its list** — taxserials below 10000 are local codes invented per
 * list and reused (`db/species-lists.js`). A10(c) has the client qualify a label with its
 * list only when the current question spans more than one, and it cannot know that without
 * being told.
 *
 * @constant
 * @type {Object}
 */
/** A run id: a submission's uuid, or `job-<id>` for a job with none (#336). */
const RUN_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|job-[0-9]+)$/;

/**
 * The zone a run's time is told in: this server's own, which is where MARP is used. The
 * database answers in UTC, so a run submitted at 21:19 read 04:19 the next day (Isaac,
 * 2026-11-09). Inlined into SQL, so it is held to the characters a zone name has.
 */
const RUN_TIME_ZONE = (() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    return /^[A-Za-z0-9_+\-/]+$/.test(zone) ? zone : 'UTC';
})();

/** The run a job belongs to, as SQL: its submission, else its batch, else itself (#336). */
const RUN_KEY = (job, jobId) => `coalesce(${job}.submission_id::text, ${job}.batch_id::text, 'job-' || ${jobId})`;

const FACET_DIMENSIONS = {
    project: { value: 'p.name', label: 'p.name' },
    dive: { value: 's.dive', label: 's.dive' },
    line: { value: 's.line', label: 's.line' },
    sessionType: { value: 's.type', label: 's.type' },
    // #371: a session reads with its dive, line and type, so the rail can be searched for
    // "line 370" rather than only by an id nobody knows. Newest first.
    session: {
        value: 'o.session_id',
        label: "o.session_id::text"
            + " || coalesce(' · ' || CASE WHEN min(s.dive) ILIKE 'dive%' THEN min(s.dive) ELSE 'Dive ' || min(s.dive) END, '')"
            + " || coalesce(' · line ' || min(s.line), '')"
            + " || coalesce(' · ' || min(s.type), '')",
        aggregateLabel: true,
        order: 'o.session_id DESC',
    },
    // #287: where each tile's picture stands. The client words each value.
    picture: { value: PICTURE_STATE, label: PICTURE_STATE },
    // #271: the built datasets holding pictures of these observations, newest first.
    dataset: {
        value: 'dof.dataset_id',
        label: "min(dsf.name) || ' · ' || coalesce(min(dsf.task), 'detection')",
        aggregateLabel: true,
        order: 'dof.dataset_id DESC',
        joins: `
  JOIN dataset_observations dof ON dof.observation_id = o.observation_id
  JOIN datasets dsf ON dsf.id = dof.dataset_id`
            + ' AND EXISTS (SELECT 1 FROM dataset_pictures dpx WHERE dpx.dataset_id = dsf.id)',
    },
    species: { value: 'o.species_id', label: 'sp.comname', list: 'sp.species_list' },
    model: { value: 'o.ml_model_id', label: 'm.name', joins: '\n  LEFT JOIN ml_models m ON m.id = o.ml_model_id' },
    // #336. Named by what it was given, its model, when, and how many videos it covers,
    // because names repeat. The label is taken across a run's pieces and videos, so it is
    // one per run, and the newest run comes first.
    run: {
        value: RUN_KEY('gj', 'o.gpu_job_id'),
        label: "coalesce(min(gj.name), 'Unnamed run') || ' · ' || coalesce(min(rm.name), 'unknown model')"
            + ` || ' · ' || to_char(min(gj.created_at) AT TIME ZONE '${RUN_TIME_ZONE}', 'YYYY-MM-DD HH24:MI')`
            + " || ' · ' || count(DISTINCT o.video_source) || CASE WHEN count(DISTINCT o.video_source) = 1 THEN ' video' ELSE ' videos' END",
        aggregateLabel: true,
        order: 'min(gj.created_at) DESC',
        joins: '\n  LEFT JOIN gpu_jobs gj ON gj.id = o.gpu_job_id\n  LEFT JOIN ml_models rm ON rm.id = o.ml_model_id',
    },
};

/**
 * Build one dimension's reachable-value statement.
 *
 * **The dimension being enumerated is excluded from its own predicate** (A6). A dive list
 * narrowed by the dives already chosen would only ever offer what is already selected,
 * which is the one thing a reviewer cannot use it for.
 *
 * **Every other filter applies, the two status dimensions included.** That is what option
 * (i) buys over building the lists from `/api/v2/projects`: the lists stay narrowed by
 * species, by confidence and by review state, so the rail never offers a combination that
 * returns nothing. The client's fixture `optionsFor` had the same rule and applied it to
 * the rail dimensions only, which is a divergence this closes rather than inherits.
 *
 * `count` rides along free — it is the aggregate that groups the values anyway — and A10(b)
 * needs it: the default species is the most numerous under the rest of the question, which
 * is only answerable if the list says how many.
 *
 * @param {string} key - A key of {@link FACET_DIMENSIONS}.
 * @param {Object} filters - The request's `filters`.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
function buildFacetQuery(key, filters) {
    const dimension = FACET_DIMENSIONS[key];

    if (!dimension) {
        throw new MosaicRequestError(
            `${JSON.stringify(key)} is not a facetable dimension; they are ${Object.keys(FACET_DIMENSIONS).join(', ')}`
        );
    }

    const bind = binder();
    // Everything except this dimension.
    const where = predicates({ ...filters, [key]: null }, bind);

    const sql = `
SELECT ${dimension.value} AS value,
       ${dimension.label} AS label,
       ${dimension.list ? `min(${dimension.list})` : 'NULL::varchar'} AS list,
       count(*)::int AS count
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN species sp ON sp.id = o.species_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'${dimension.joins || ''}
 ${where.length ? `WHERE ${where.join('\n   AND ')}\n   AND` : 'WHERE'} ${dimension.value} IS NOT NULL
 GROUP BY ${dimension.value}${dimension.aggregateLabel ? '' : `, ${dimension.label}`}
 ORDER BY ${dimension.order || dimension.label}`;

    return { sql, bind: bind.values };
}

/**
 * Which values of each set dimension are still reachable under one question.
 *
 * `POST /api/v2/mosaic/observations/facets`. **A route of its own rather than a flag on
 * the page response**, and the reasoning is recorded because the other shape was offered:
 *
 * - the page response already carries an **exact-key tripwire** over its row shape, and
 *   its envelope is published as `MosaicPageSet`. Making that answer variable-shaped — the
 *   lists present only when a flag asked for them — puts two differently-shaped answers
 *   behind one contract, and the tripwire's whole value is that the shape is exactly one
 *   thing;
 * - #99's prefetcher asks for up to three page-sets per navigation. On the page response
 *   that has to be guarded by a request flag so a prefetch does not pay for lists nobody
 *   will draw. As its own request the question does not arise;
 * - the lists are a **different question over a different set** — every filter but one —
 *   which is exactly what the counts route beside it already is, and that route's own
 *   comment says its `total` and the page query's are never substitutable. Facets are the
 *   same kind of thing and belong beside it.
 *
 * The cost is one extra round trip per question, which is what the counts route already
 * costs, and it is asked once per question rather than once per page.
 *
 * @async
 * @param {Object} request - `{ filters, dimensions }`.
 * @returns {Promise<Object>} `{ facets: { <dimension>: [{ value, label, list, count }] } }`
 * @throws {MosaicRequestError} If a filter or a dimension cannot be served.
 */
async function facets(request = {}) {
    const wanted = request.dimensions == null
        ? Object.keys(FACET_DIMENSIONS)
        : request.dimensions;

    if (!Array.isArray(wanted)) {
        throw new MosaicRequestError('dimensions must be an array of dimension names');
    }

    const out = {};

    // One statement per dimension, because each one drops a different predicate. They are
    // independent, so they are awaited together rather than in series.
    await Promise.all([...new Set(wanted)].map(async (key) => {
        const { sql, bind } = buildFacetQuery(key, request.filters || {});
        out[key] = await db.sequelize.query(sql, {
            bind,
            type: db.Sequelize.QueryTypes.SELECT,
        });
    }));

    return { facets: out };
}

/**
 * Build the status-counts statement and its bind parameters.
 *
 * **The non-status filters only** (R10), no sort and no `row_number`. That mirrors
 * `data.js` `counts()`, which is deliberately not conditioned on either status
 * dimension because the rail reads a count by value alone -- so a borrowed count
 * may exceed the result total, exactly as it already could in Delete Mode.
 *
 * `IS NULL` rather than a `coalesce` is the point: it is what the outer join
 * already knows.
 *
 * @param {Object} request
 * @param {Object} request.filters - The rail dimensions. Status ones are ignored.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 * @throws {MosaicRequestError} If any filter is unserviceable.
 */
function buildCountsQuery({ filters = {} }) {
    const bind = binder();
    const where = predicates(filters, bind, { status: false });

    const sql = `
SELECT count(*)::int                                          AS total,
       count(*) FILTER (WHERE rc.decision IS NULL)::int       AS unreviewed,
       count(*) FILTER (WHERE rc.decision = 'reviewed')::int  AS reviewed,
       count(*) FILTER (WHERE rc.decision = 'flagged')::int   AS flagged,
       count(*) FILTER (WHERE rt.decision IS NULL)::int       AS undecided,
       count(*) FILTER (WHERE rt.decision = 'promoted')::int  AS promoted,
       count(*) FILTER (WHERE rt.decision = 'excluded')::int  AS excluded
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
 ${where.length ? `WHERE ${where.join('\n   AND ')}` : ''}`;

    return { sql, bind: bind.values };
}

/**
 * How many frames a question's observations cover.
 *
 * **Three numbers, because they answer three different questions.** `observations` is
 * how many rows matched. `keyframes` is how many frames a person or a detector actually
 * drew a box on. `frames` is what a dataset built from this question would contain --
 * the keyframes *plus the frames interpolated between them*, which are trained on as
 * well. That third one is the number somebody plans a training run against, and it is
 * the one neither `counts` nor `facets` can answer.
 *
 * **The span is `max(framenum) - min(framenum) + 1` per observation**, and that is the
 * same number as summing the gap between each keyframe and the next, because the gaps
 * tile the span exactly. Written as min/max because it is one pass and no ordering.
 *
 * **Counted per observation, not per picture.** Two observations tracking two animals
 * through the same stretch of video cover the same frames, and both are counted -- which
 * is right for "how many training examples", and wrong for "how many image files". The
 * second is a different question and needs the frames expanded and de-duplicated per
 * session; it is not what the screen asks.
 *
 * Unlike {@link buildCountsQuery} the status filters **do** apply here. The dataset
 * builder asks about promoted work specifically, and a frame count over everything the
 * non-status filters reach would be an answer to a question nobody asked.
 *
 * @param {Object} request - `{filters}`.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
function buildFramesQuery({ filters = {} }) {
    const bind = binder();
    const where = predicates(filters, bind);

    const sql = `
SELECT count(*)::int                             AS observations,
       coalesce(sum(k.keyframes), 0)::int        AS keyframes,
       coalesce(sum(k.span), 0)::int             AS frames
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
  LEFT JOIN LATERAL (
         SELECT count(*)::int                                  AS keyframes,
                (max(kf.framenum) - min(kf.framenum) + 1)::int  AS span
           FROM keyframes kf
          WHERE kf.observation_id = o.observation_id
       ) k ON TRUE
 ${where.length ? `WHERE ${where.join('\n   AND ')}` : ''}`;

    return { sql, bind: bind.values };
}

/**
 * How many frames a question covers.
 *
 * `POST /api/v2/mosaic/observations/frames`.
 *
 * @async
 * @param {Object} [request] - `{filters}`.
 * @returns {Promise<{observations: number, keyframes: number, frames: number}>}
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
async function frames(request = {}) {
    const { sql, bind } = buildFramesQuery(request);

    const [row] = await db.sequelize.query(sql, {
        bind,
        type: db.Sequelize.QueryTypes.SELECT,
    });

    return row;
}

/**
 * Every observation a dataset build would include, with what it needs to extract them.
 *
 * **The same `filters` the mosaic screens use**, through the same {@link predicates}, so a
 * saved query means one thing across the platform. A second filter implementation here
 * would drift the first time somebody added a dimension, and the dataset built would stop
 * matching the count the Datasets screen showed before building it.
 *
 * One row per observation, carrying:
 *
 * - `video_source`, because frames are cut per video and the build groups by it;
 * - `first_framenum` / `last_framenum`, the span the build extracts;
 * - `keyframes`, the boxes themselves as JSON, so the labels can be interpolated without
 *   a second query per observation -- a build covers tens of thousands of observations
 *   and a query each is the difference between minutes and hours;
 * - `species_id` and `comname`, which become the vocabulary.
 *
 * **Observations with no keyframes are left out.** There is nothing to extract and nothing
 * to label, so including one would put an image in the archive with an empty label file
 * beside it, which teaches the model that the frame contains nothing.
 *
 * **Observations with no species are left out too.** A class index has to mean something,
 * and `species_id` is what it means; a row that cannot be given one cannot be labelled.
 *
 * @param {Object} request - `{filters}`.
 * @returns {{sql: string, bind: Array}} The statement and its parameters.
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
function buildSelectionQuery({ filters = {} }) {
    const bind = binder();
    const where = predicates(filters, bind);

    /* The two the build needs whatever was asked for, appended rather than folded into
       `predicates`: they are not a question a reviewer asks, they are what this consumer
       can physically use. */
    where.push('o.species_id IS NOT NULL');
    where.push('o.video_source IS NOT NULL');

    const sql = `
SELECT o.observation_id,
       o.session_id,
       o.video_source,
       o.species_id,
       sp.comname,
       s.dive,
       s.line,
       -- The session's project, not the observation's: o.project_id is almost always
       -- empty, and a dive-line is named by project + year + dive + line (#268).
       s.project_id AS session_project_id,
       k.first_framenum,
       k.last_framenum,
       k.keyframes,
       -- Pictures a reviewer flagged, which no build cuts (#271).
       ARRAY(SELECT pr.framenum FROM picture_review_current pr
              WHERE pr.observation_id = o.observation_id AND pr.decision = 'flagged'
              ORDER BY pr.framenum) AS flagged_frames
  FROM observations o
  LEFT JOIN sessions s ON s.session_id = o.session_id
  LEFT JOIN projects p ON p.project_id = o.project_id
  LEFT JOIN species sp ON sp.id = o.species_id
  LEFT JOIN observation_review_current rc
         ON rc.observation_id = o.observation_id AND rc.purpose = 'scientific'
  LEFT JOIN observation_review_current rt
         ON rt.observation_id = o.observation_id AND rt.purpose = 'training'
  JOIN LATERAL (
         SELECT min(kf.framenum)::int AS first_framenum,
                max(kf.framenum)::int AS last_framenum,
                json_agg(json_build_object(
                    'framenum', kf.framenum,
                    'x', kf.x, 'y', kf.y,
                    'width', kf.width, 'height', kf.height
                ) ORDER BY kf.framenum) AS keyframes
           FROM keyframes kf
          WHERE kf.observation_id = o.observation_id
       ) k ON k.first_framenum IS NOT NULL
 WHERE ${where.join('\n   AND ')}
 ORDER BY o.video_source, k.first_framenum, o.observation_id`;

    return { sql, bind: bind.values };
}

/**
 * Every observation a dataset build would include.
 *
 * @async
 * @param {Object} [request] - `{filters}`.
 * @returns {Promise<Array<Object>>} The rows, grouped by video and ordered within it.
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
/**
 * The annotations of some species in some videos that a build did not select (#271): every
 * one of them is an animal of the dataset's species, and a picture showing one without a box
 * teaches the model it is background.
 *
 * @async
 * @param {Array<string>} videos - The videos the build cuts from.
 * @param {Array<number>} speciesIds - The dataset's species.
 * @param {Array<number>} selectedIds - What the build did select.
 * @returns {Promise<Array<Object>>} `{observation_id, video_source, first_framenum,
 *   last_framenum, keyframes}`, shaped as the selection's rows are.
 */
async function unselectedForBuild(videos, speciesIds, selectedIds) {
    if (!videos.length || !speciesIds.length) return [];

    return db.sequelize.query(
        `SELECT o.observation_id, o.video_source,
                min(kf.framenum)::int AS first_framenum,
                max(kf.framenum)::int AS last_framenum,
                json_agg(json_build_object('framenum', kf.framenum, 'x', kf.x, 'y', kf.y,
                                           'width', kf.width, 'height', kf.height)
                         ORDER BY kf.framenum) AS keyframes
           FROM observations o
           JOIN keyframes kf ON kf.observation_id = o.observation_id
          WHERE o.video_source = ANY($1::varchar[])
            AND o.species_id = ANY($2::int[])
            AND NOT (o.observation_id = ANY($3::int[]))
          GROUP BY o.observation_id, o.video_source`,
        { bind: [videos, speciesIds, selectedIds], type: db.Sequelize.QueryTypes.SELECT }
    );
}

async function selectForBuild(request = {}) {
    const { sql, bind } = buildSelectionQuery(request);

    return db.sequelize.query(sql, { bind, type: db.Sequelize.QueryTypes.SELECT });
}

/**
 * A `pageSize` that can be served.
 *
 * @param {*} value - The request's `pageSize`.
 * @returns {number} The page size.
 * @throws {MosaicRequestError} If it is not a positive integer.
 */
function readPageSize(value) {
    const pageSize = value == null ? 45 : Number(value);

    if (!Number.isInteger(pageSize) || pageSize < 1) {
        throw new MosaicRequestError('pageSize must be a positive integer');
    }

    return pageSize;
}

/**
 * Give each row the pictures one dataset took of it (#271), when the question is about
 * exactly one dataset: `{framenum, split, drawn, has_picture, decision, reason, note}`, in
 * frame order. The client knows the address of a picture; the row only says which.
 *
 * @async
 * @param {?Object} filters - The request's filters.
 * @param {Array<Object>} rows - The rows being served; changed in place.
 * @returns {Promise<void>}
 */
async function attachDatasetPictures(filters, rows) {
    const datasets = filters && Array.isArray(filters.dataset) ? filters.dataset : [];

    if (datasets.length !== 1 || !rows.length) return;

    const byObservation = new Map(rows.map((row) => [Number(row.observation_id), []]));

    for (const picture of await pictureRepository.picturesOf(datasets[0], [...byObservation.keys()])) {
        byObservation.get(Number(picture.observation_id)).push({
            framenum: picture.framenum,
            split: picture.split,
            drawn: picture.drawn,
            has_picture: Boolean(picture.archive_member),
            has_crop: Boolean(picture.crop),
            crop_rect: picture.crop_rect || null,
            // The other boxes the dataset drew on the same picture (#271).
            others: picture.others || [],
            decision: picture.decision || null,
            reason: picture.reason || null,
            note: picture.note || null,
        });
    }

    for (const row of rows) {
        const pictures = byObservation.get(Number(row.observation_id));
        const flagged = pictures.find((p) => p.decision === 'flagged');

        row.dataset_id = datasets[0];
        row.pictures = pictures;
        // The track's state, in `filters.pictureReview`'s words; null is unchecked.
        row.picture_review = flagged ? 'picture-flagged'
            : pictures.length && pictures.every((p) => p.decision) ? 'picture-checked' : null;
        row.picture_reason = flagged ? flagged.reason : null;
    }
}

/**
 * A set of pages, in one request, for one question.
 *
 * `POST /api/v2/mosaic/observations/pages`. Every page asked for comes back, in
 * ascending page order, so the caller never has to work out which arrived; a page
 * past the end is `rows: []` rather than an error, because the scheduler asks for
 * the tail speculatively before it knows the count.
 *
 * @async
 * @param {Object} request - #99's request body.
 * @returns {Promise<Object>} #99's response envelope.
 * @throws {MosaicRequestError} If the request cannot be served.
 */
async function queryPages(request = {}) {
    const pageSize = readPageSize(request.pageSize);
    const pages = requestedPages(request.pages, pageSize);
    const includeTotal = Boolean(request.includeTotal);

    const { sql, bind } = buildPageSetQuery({ ...request, pageSize, pages, includeTotal });

    const result = await db.sequelize.query(sql, {
        bind,
        type: db.Sequelize.QueryTypes.SELECT,
    });

    // `tally` guarantees at least one row. A row with no `rn` is that anchor and
    // carries the total only -- it is not an observation.
    const total = result.length ? result[0].total : 0;
    const byPage = new Map(pages.map((page) => [page, []]));

    for (const row of result) {
        if (row.rn == null) {
            continue;
        }

        const {
            total: ignoredTotal,
            rn,
            review_reviewer_username: reviewUsername,
            training_reviewer_username: trainingUsername,
            ...served
        } = row;

        served.review_reviewer_initials = reviewerInitials(reviewUsername);
        served.training_reviewer_initials = reviewerInitials(trainingUsername);

        byPage.get(Math.ceil(Number(rn) / pageSize)).push(served);
    }

    // **The backstop, not the trigger.** A3 moved twice on 2026-09-10 and this is
    // where it landed. The primary trigger is now
    // `keyframes_enqueue_thumbnail_trigger`, so a page normally finds every row
    // already `queued` or `ready` and this call inserts nothing -- which is what
    // makes the human's first requirement true: *"one of our key criteria is that
    // the user never has to wait. So trying to load the page should not be the
    // thing that makes the back end work."*
    //
    // But it is still here, on the human's second word: *"if a page tries to view
    // something and those thumbnails aren't available, that page should enqueue
    // the observations that are trying to be seen."* It is the safety net for what
    // the trigger cannot reach -- the ~440,000 observations that predate it, and
    // anything an interrupted extraction left with no row -- and it is what keeps
    // absence honestly `queued` rather than a promise nobody keeps.
    //
    // The cost is accepted with open eyes rather than hidden: this route is
    // declared `observations:read` and does have a side effect, and #99's
    // prefetcher asks for adjacent pages, so one reviewer's navigation can enqueue
    // up to three pages at once. A10 answered that with the rate limit rather than
    // a permission and that answer stands -- the concurrency constant bounds it
    // whatever the caller does.
    //
    // Idempotent, and it has to be with two triggers: `enqueueMissing` inserts
    // only where nothing exists, so a row that is already `ready` is not reset and
    // a permanent failure is not re-enqueued.
    await thumbnailRepository.enqueueMissing(
        [...byPage.values()].flat().map((row) => row.observation_id)
    );

    await attachDatasetPictures(request.filters, [...byPage.values()].flat());

    return {
        pageSize,
        ...(includeTotal
            ? { total, pageCount: Math.max(1, Math.ceil(total / pageSize)) }
            : {}),
        pages: pages.map((page) => ({ page, rows: byPage.get(page), rowCount: byPage.get(page).length })),
        // #76: the matching rows with no date -- no clock set for their video --
        // which the date filter had to leave out. Zero, and free, whenever the
        // filter is not active.
        excludedForNoDate: await countUnanswerableForDate(request.filters || {}),
        // Diagnostic. Nothing depends on it.
        servedAt: new Date().toISOString(),
    };
}

/**
 * Status counts for the current non-status filters.
 *
 * `POST /api/v2/mosaic/observations/counts`. Its `total` is over a **different and
 * larger set** than the page query's (R11) -- the page query's is status-filtered
 * and this is not -- and the two are never substituted for one another.
 *
 * @async
 * @param {Object} request - `{ filters }`.
 * @returns {Promise<Object>} The six status counts and a total.
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
async function counts(request = {}) {
    const { sql, bind } = buildCountsQuery(request);

    const [row] = await db.sequelize.query(sql, {
        bind,
        type: db.Sequelize.QueryTypes.SELECT,
    });

    return row;
}

/**
 * How many of a question's observations the Dive map can place, and on how many transects
 * (#393): what decides whether the Mosaic offers to show the question on the map. Every
 * filter applies, the status ones included, because the map shows exactly the tiles.
 *
 * @param {Object} request - `{filters}`.
 * @returns {Promise<{observations: number, transects: number}>}
 * @throws {MosaicRequestError} If a filter cannot be served.
 */
async function positioned(request = {}) {
    const bind = binder();
    const where = predicates(request.filters || {}, bind);
    // The placeable transects once, rather than POSITIONED asked again for every observation.
    const [row] = await db.sequelize.query(`
WITH placeable AS (
    SELECT px.id FROM transects px
     WHERE px.start_utc IS NOT NULL AND px.end_utc IS NOT NULL
       AND EXISTS (SELECT 1 FROM position_samples pps
                    WHERE pps.dive_id = px.dive_id AND pps.latitude IS NOT NULL
                      AND pps.recorded_at BETWEEN px.start_utc AND px.end_utc))
SELECT count(*)::int AS observations, count(DISTINCT s.transect_id)::int AS transects
  FROM observations o
  JOIN sessions s ON s.session_id = o.session_id
  JOIN placeable ON placeable.id = s.transect_id
  LEFT JOIN projects p ON p.project_id = o.project_id
 ${where.length ? `WHERE ${where.join('\n   AND ')}` : ''}`, {
        bind: bind.values,
        type: db.Sequelize.QueryTypes.SELECT,
    });
    return row;
}

module.exports = {
    positioned,
    FACET_DIMENSIONS,
    MAX_PAGES,
    MAX_ROWS,
    MosaicRequestError,
    SORT_FIELDS,
    SPECIES_LIST_CASE,
    STATUS_DIMENSIONS,
    buildCountsQuery,
    buildFacetQuery,
    buildFramesQuery,
    buildSelectionQuery,
    buildPageSetQuery,
    buildVideoObservationsQuery,
    buildUnboxedVideoObservationsQuery,
    counts,
    facets,
    frames,
    queryPages,
    selectForBuild,
    unselectedForBuild,
    // For the habitat dataset build (#287), which chooses sessions as tiles are filtered.
    binder,
    predicates,
};
