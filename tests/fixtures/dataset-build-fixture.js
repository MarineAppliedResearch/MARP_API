/**
 * The corpus a dataset-build test builds from, and the extractor it builds with.
 *
 * Shared by `tests/dataset-build-runner.test.js` and
 * `tests/dataset-build-lifecycle.test.js`, which ask different questions of the same
 * four observations: one asserts what a finished build produced, the other what a
 * cancelled, retried or failed one left behind. Seeding it twice would be two
 * descriptions of one shape, and the shape is the part the assertions depend on.
 *
 * **Everything here is seeded and removed by the suite that calls it.** CI builds an
 * empty database, so a test that borrows an existing row passes here and fails there;
 * `tests/setup/corpus-guard.js` fails a file that leaves one behind.
 *
 * ## What the corpus is, and why each row is the shape it is
 *
 * Three videos, four observations, three species:
 *
 * | video | observation | species | frames |
 * | --- | --- | --- | --- |
 * | one | first | A | 100–102 |
 * | one | second | B | 101–103 |
 * | two | third | B | 200–202 |
 * | three | fourth | C | 300–301 |
 *
 * `first` and `second` **overlap at frames 101 and 102**, which is the whole reason the
 * split rule exists: they are one connected group and must land in one split, and the
 * frames they share carry two label lines rather than one. A build that splits them is
 * evaluated on pictures it trained on, and nothing downstream can tell.
 *
 * Species are named `A`, `B`, `C` within a run so the vocabulary's order is a fact the
 * test can state: it is assigned by common name, so A is class 0 and C is class 2.
 *
 * ## The extractor is stubbed, and nothing else is
 *
 * A real build opens an H.264 stream over the network and takes minutes. The stub stands
 * in for exactly two calls -- `probeStream` and `extractFrames` -- and everything around
 * them stays real: the selection query, the planner, the JPEG re-encode, `tar`, the
 * hash, and every row written. It writes real 8x8 PNGs because the re-encode is real;
 * handing `sharp` an empty file would fail for a reason that has nothing to do with the
 * build.
 *
 * Stubbed with `jest.spyOn` rather than `jest.mock`, so the modules the application
 * loads are the application's own. Replacing the extraction service wholesale would
 * change what every route in `app.js` was built against, for the sake of two functions.
 *
 * @fileoverview Seeding, cleanup and a stubbed extractor for dataset-build tests.
 * @author Isaac Travers
 * @module tests/fixtures/dataset-build-fixture
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const sharp = require('sharp');

const db = require('../../model');

const { QueryTypes } = db.Sequelize;

/** Frame rate the stubbed probe reports. The corpus is addressed in frames, not seconds. */
const FPS = 25;

/**
 * One encoded 8x8 PNG, made once and written many times.
 *
 * The frames have to be real images because the builder re-encodes them, and the
 * batching test asks for more than eight hundred of them -- encoding each one through
 * `sharp` made the stub cost more than the code it stands in for. The bytes are
 * identical for every frame, which no assertion depends on.
 *
 * @type {?Buffer}
 */
let framePng = null;

/**
 * The PNG every stubbed frame is written from.
 *
 * @async
 * @returns {Promise<Buffer>} The encoded image.
 */
async function pngBytes() {
    if (!framePng) {
        framePng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 120, b: 200 } },
        }).png().toBuffer();
    }

    return framePng;
}

/** The same picture as a JPEG, cached the same way. */
let frameJpeg = null;

/**
 * A frame in the format the extractor was asked for.
 *
 * **The bytes have to match the name, not just the extension.** The stub used to write
 * PNG bytes under a `.png` name and the builder re-encoded them, so what landed in the
 * archive was a real JPEG. Now that ffmpeg writes the final format, a stub still
 * producing PNG bytes would put PNG content in a file called `.jpg` -- and the test that
 * reads the archive's SOI marker caught exactly that, which is the test doing its job.
 *
 * @async
 * @param {string} format - `jpeg` or `png`.
 * @returns {Promise<Buffer>} The encoded image.
 */
async function frameBytes(format) {
    if (format !== 'jpeg') return pngBytes();

    if (!frameJpeg) {
        frameJpeg = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 120, b: 200 } },
        }).jpeg().toBuffer();
    }

    return frameJpeg;
}

/**
 * Runs one statement and returns its rows.
 *
 * @param {string} sql - The statement.
 * @param {Object} [replacements] - Named replacements.
 * @returns {Promise<Array<Object>>} The rows.
 */
function q(sql, replacements = {}) {
    return db.sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
}

/**
 * Seed the corpus described above.
 *
 * @async
 * @param {string|number} runId - Distinguishes this run's rows in a shared database.
 * @returns {Promise<Object>} Every id it created, plus the video names.
 */
async function seedCorpus(runId) {
    const seeded = {
        runId,
        projectId: null,
        sessionId: null,
        /* Every session, so a test that wants observations the other builds cannot see
           can add one and still be cleaned up by `removeCorpus`. */
        sessionIds: [],
        speciesIds: [],
        observationIds: [],
        keyframeIds: [],
        videos: {
            one: `jest-build-one-${runId}.mp4`,
            two: `jest-build-two-${runId}.mp4`,
            /* Dated the way CAMPA names its videos, so its line can be held out: a held-out
               dive-line is named by the year its video was recorded (#268). */
            three: `jest-build-three-${runId}-20240801_000000.mp4`,
            /* For the batching test, which seeds its own long observation in its own
               session so the builds above cannot see it. */
            long: `jest-build-long-${runId}.mp4`,
            /* And for the edge-of-frame labels, likewise in a session of their own. */
            edge: `jest-build-edge-${runId}.mp4`,
        },
        names: {},
    };

    const [project] = await q(
        `INSERT INTO projects (name, "createdAt", "updatedAt")
         VALUES (:name, NOW(), NOW()) RETURNING project_id`,
        { name: `Jest Build Project ${runId}` }
    );

    seeded.projectId = project.project_id;

    seeded.sessionId = await addSession(seeded, 'A');

    /* Named A, B and C so the vocabulary's order -- assigned by common name -- is
       something the tests can state rather than discover. `taxserial` is unique and
       within INTEGER. */
    for (const letter of ['A', 'B', 'C']) {
        const comname = `Jest Build ${letter} ${runId}`;
        const [species] = await q(
            `INSERT INTO species (taxserial, species_list, comname, species, is_active, created_at, updated_at)
             VALUES (:taxserial, 'JestBuildList', :comname, :scientific, true, NOW(), NOW())
             RETURNING id`,
            {
                taxserial: (Date.now() % 2000000000) + seeded.speciesIds.length,
                comname,
                scientific: `Jestus buildus ${letter}`,
            }
        );

        seeded.speciesIds.push(species.id);
        seeded.names[letter] = comname;
    }

    const [speciesA, speciesB, speciesC] = seeded.speciesIds;

    seeded.first = await addObservation(seeded, { obsID: 1, speciesId: speciesA, video: seeded.videos.one });
    await addKeyframes(seeded, seeded.first, [100, 102]);

    seeded.second = await addObservation(seeded, { obsID: 2, speciesId: speciesB, video: seeded.videos.one });
    await addKeyframes(seeded, seeded.second, [101, 103]);

    seeded.third = await addObservation(seeded, { obsID: 3, speciesId: speciesB, video: seeded.videos.two });
    await addKeyframes(seeded, seeded.third, [200, 202]);

    seeded.fourth = await addObservation(seeded, { obsID: 4, speciesId: speciesC, video: seeded.videos.three });
    await addKeyframes(seeded, seeded.fourth, [300, 301]);

    return seeded;
}

/**
 * Insert one session under the fixture's project, and record it for cleanup.
 *
 * A second session is how a test gets observations the other builds cannot see: every
 * build here filters on `session`, so rows in another session are invisible to them
 * without any test having to know what the others selected.
 *
 * @async
 * @param {Object} seeded - The accumulating fixture.
 * @param {string} label - Distinguishes this session from the fixture's others.
 * @returns {Promise<number>} The new session id.
 */
async function addSession(seeded, label) {
    /* No user: user 1 is not in every database -- a production dump starts at 19 -- and a
       session's owner is nothing a build reads. */
    const [session] = await q(
        `INSERT INTO sessions (project_id, user_id, dive, line, "lineId", type, "createdAt", "updatedAt")
         VALUES (:projectId, NULL, :dive, 'L1', :lineId, 'transect', NOW(), NOW())
         RETURNING session_id`,
        {
            projectId: seeded.projectId,
            dive: `J${label}${seeded.runId}`.slice(-6),
            lineId: `LID-JB-${label}-${seeded.runId}`,
        }
    );

    seeded.sessionIds.push(session.session_id);

    return session.session_id;
}

/**
 * Insert one observation and record it for cleanup.
 *
 * SQL rather than `db.observations.create`, because the model declares the key without
 * `autoIncrement` -- the repository assigns `max(id) + 1` itself -- so Sequelize sends an
 * explicit null and the insert fails. Tracked in #62.
 *
 * @async
 * @param {Object} seeded - The accumulating fixture.
 * @param {Object} row - `{obsID, speciesId, video, sessionId}`.
 * @returns {Promise<number>} The new observation id.
 */
async function addObservation(seeded, { obsID, speciesId, video, sessionId }) {
    const [inserted] = await q(
        `INSERT INTO observations
             (session_id, project_id, "obsID", confidence, comname, species_id, video_source, tc,
              "createdAt", "updatedAt")
         VALUES (:sessionId, :projectId, :obsID, 0.9, :comname, :speciesId, :video, '10:00:00',
                 NOW(), NOW())
         RETURNING observation_id`,
        {
            sessionId: sessionId || seeded.sessionId,
            projectId: seeded.projectId,
            obsID,
            comname: `Jest Build ${seeded.runId}`,
            speciesId,
            video,
        }
    );

    seeded.observationIds.push(inserted.observation_id);

    return inserted.observation_id;
}

/**
 * The box every keyframe carries unless a test asks for another.
 *
 * **`x, y` is the centre**, not the top-left — `service/thumbnail-geometry.js` F1, and
 * the builder read it the other way until 2026-10-21, which put every label half a box
 * right and down of the animal it named.
 *
 * Interior, and interior on purpose: 0.3–0.5 across and 0.45–0.75 down, so it is clear
 * of every edge and the expected label is the keyframe's own numbers. The fixture used
 * to carry `0.25, 0.25, 0.5, 0.5`, which read as a centre sits flush in the corner —
 * a box touching two edges is a poor thing to assert ordinary geometry against, and
 * `labels at the edge of the frame` covers the edges deliberately instead.
 */
const DEFAULT_BOX = { x: 0.4, y: 0.6, width: 0.2, height: 0.3 };

/**
 * Draw keyframes on an observation at the given frame numbers.
 *
 * The box is the same at both ends on purpose: the frames between are interpolated, and
 * a box that does not move makes every interpolated label a value the test can predict.
 *
 * **The box is centre-origin**, and that is load-bearing. `keyframes.x, y` is the
 * *centre*, not the top-left corner -- confirmed in `service/thumbnail-geometry.js` and
 * now said so on the model itself, which described it as the left edge until
 * 2026-10-21 and so taught the builder to shift every label half a box.
 *
 * {@link DEFAULT_BOX} is interior and deliberately asymmetric, so the expected label is
 * the fixture's own numbers and a swapped axis cannot pass.
 *
 * **Clipping is covered without a video**, by `tests/dataset-build-plan.test.js` and by
 * `labels at the edge of the frame` in the runner suite, which builds from a box at
 * `x 0.95, width 0.2`. The real-video suite is what *found* the corner-origin bug — by
 * asserting every coordinate lies in 0..1 and getting 1.012 — but it could not find it
 * again, and nor could that assertion anywhere else: clipping trims the old reading's
 * 1.05 back to 0.975 before anything looks. What catches a reading error now is the
 * exact label text, and `tests/keyframe-box-meaning.test.js`.
 *
 * @async
 * @param {Object} seeded - The accumulating fixture.
 * @param {number} observationId - Which observation.
 * @param {number[]} framenums - Where the boxes are.
 * @param {Object} [box] - `{x, y, width, height}`, centre-origin. Defaults to
 * {@link DEFAULT_BOX}.
 * @returns {Promise<void>}
 */
async function addKeyframes(seeded, observationId, framenums, box = DEFAULT_BOX) {
    for (const framenum of framenums) {
        const [inserted] = await q(
            `INSERT INTO keyframes
                 (observation_id, subset, comname, type, framenum, x, y, width, height,
                  "createdAt", "updatedAt")
             VALUES (:observationId, 'train', :comname, 'box', :framenum,
                     :x, :y, :width, :height, NOW(), NOW())
             RETURNING keyframe_id`,
            {
                observationId,
                framenum,
                comname: `Jest Build ${seeded.runId}`,
                x: box.x,
                y: box.y,
                width: box.width,
                height: box.height,
            }
        );

        seeded.keyframeIds.push(inserted.keyframe_id);
    }
}

/**
 * Remove every row the fixture created, in dependency order.
 *
 * @async
 * @param {Object} seeded - What {@link seedCorpus} returned.
 * @returns {Promise<void>}
 */
async function removeCorpus(seeded) {
    if (!seeded) return;

    if (seeded.keyframeIds.length) {
        await db.sequelize.query('DELETE FROM keyframes WHERE keyframe_id IN (:ids)', {
            replacements: { ids: seeded.keyframeIds },
        });
    }

    if (seeded.observationIds.length) {
        await db.sequelize.query('DELETE FROM observations WHERE observation_id IN (:ids)', {
            replacements: { ids: seeded.observationIds },
        });
    }

    if (seeded.speciesIds.length) {
        await db.sequelize.query('DELETE FROM species WHERE id IN (:ids)', {
            replacements: { ids: seeded.speciesIds },
        });
    }

    if (seeded.sessionIds.length) {
        await db.sequelize.query('DELETE FROM sessions WHERE session_id IN (:ids)', {
            replacements: { ids: seeded.sessionIds },
        });
    }

    if (seeded.projectId) {
        await db.sequelize.query('DELETE FROM held_out_dive_lines WHERE project_id = :id', {
            replacements: { id: seeded.projectId },
        });
        await db.sequelize.query('DELETE FROM projects WHERE project_id = :id', {
            replacements: { id: seeded.projectId },
        });
    }
}

/**
 * Stand in for the two calls that reach the media server.
 *
 * The returned handle records what was asked for, so a test can assert that a build
 * stopped before extracting rather than after -- "no frames were cut" is otherwise
 * indistinguishable from "the frames were cut and then thrown away".
 *
 * @param {Object} modules - `{jellyfin, extraction}`, the real modules to spy on.
 * @param {Object} [behaviour] - `{onExtract, omit}`; see below.
 * @returns {Object} `{calls, restore}`.
 */
function stubExtraction({ jellyfin, extraction }, behaviour = {}) {
    const calls = { probes: [], extractions: [] };

    const resolve = jest.spyOn(jellyfin, 'resolveVideoSource')
        .mockImplementation(async (name) => ({ item: { id: `jest-item-${name}` } }));

    const stream = jest.spyOn(jellyfin, 'buildDirectStreamUrl')
        .mockImplementation(async (id) => `http://jest.invalid/stream/${id}`);

    const probe = jest.spyOn(extraction, 'probeStream')
        .mockImplementation(async (url) => {
            calls.probes.push(url);

            /* The hook for the tests about opening a video: the three calls before the
               extraction loop are network calls to the same server and can time out, and
               `probeStream` is the one that did. Returning something lets a test change
               what the video looks like; throwing lets it make the open fail. */
            if (behaviour.onProbe) {
                const said = await behaviour.onProbe(calls.probes.length, url);

                if (said) return said;
            }

            return { width: 8, height: 8, codec: 'h264', fps: FPS, duration: 60 };
        });

    const extract = jest.spyOn(extraction, 'extractFrames')
        .mockImplementation(async (url, frames, fps, destination, output) => {
            /* `output` is recorded as well as honoured, so a test can say the build asked
               the extractor for its final format rather than only that the files landed.
               That request is the whole of the change that stopped a build spending 96%
               of itself re-encoding PNGs into JPEGs. */
            calls.extractions.push({ url, frames: [...frames], fps, destination, output });

            /* A hook for the tests that need something to happen *during* extraction --
               a cancellation arriving between videos, or a failure. */
            if (behaviour.onExtract) await behaviour.onExtract(calls.extractions.length, frames);

            const files = [];
            const format = output && output.format === 'jpeg' ? 'jpeg' : 'png';
            const bytes = await frameBytes(format);

            for (let i = 0; i < frames.length; i++) {
                /* `omit` is how "the extractor could not produce that frame" is said: the
                   builder names its output by position in the list it was given, so a
                   missing file is a gap rather than a shift. */
                if (behaviour.omit && behaviour.omit(frames[i], calls.extractions.length)) continue;

                /* The same extension the real extractor writes for this request, or the
                   builder looks for a file that is not there and reports every frame
                   missing -- which would look like a broken build rather than a stub
                   that had not kept up. */
                const extension = format === 'jpeg' ? 'jpg' : 'png';
                const file = path.join(destination, `frame-${String(i + 1).padStart(4, '0')}.${extension}`);

                fs.writeFileSync(file, bytes);
                files.push(file);
            }

            return { files, ptsTimes: frames.map((f) => f / fps), seconds: 0.01 };
        });

    return {
        calls,
        restore() {
            resolve.mockRestore();
            stream.mockRestore();
            probe.mockRestore();
            extract.mockRestore();
        },
    };
}

/**
 * The staging and cut directories a build would leave behind, right now.
 *
 * A build stages gigabytes of frames in the system temp directory and removes them in a
 * `finally`. "It left nothing behind" is only checkable by looking, and looking by name
 * is the one thing that can see a build that failed half way.
 *
 * @returns {string[]} The directory names, sorted.
 */
function stagingDirectories() {
    return fs.readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('marp-dataset-') || name.startsWith('marp-build-'))
        .sort();
}

/**
 * Remove the small pictures builds saved for review (#271). They are files beside the
 * archives, so deleting the dataset rows does not take them.
 *
 * @param {Array<number>} datasetIds - The datasets this suite built.
 */
function removePictures(datasetIds) {
    const { ARCHIVE_DIRECTORY } = require('../../service/dataset-build.service');

    for (const id of datasetIds) {
        if (id) fs.rmSync(path.join(ARCHIVE_DIRECTORY, 'pictures', String(id)), { recursive: true, force: true });
    }
}

/**
 * Put the corpus on three dive-lines: `first` and `second` stay on the fixture's line,
 * `third` and `fourth` move to a line each (#268 R2).
 *
 * A build divides by whole dive-line, and the corpus starts on one, so a suite that
 * wants observations in different splits has to put them on different lines. Opt-in, so
 * a suite filtering on `seeded.sessionId` alone sees what it always saw.
 *
 * @async
 * @param {Object} seeded - What {@link seedCorpus} returned; gains `lineSessions`.
 * @param {Object} [options] - `{holdOutFourth}`: put `fourth`'s line on the held-out list,
 * so a build sends it to `test`. Removed with the project in {@link removeCorpus}.
 * @returns {Promise<Array<number>>} The three sessions.
 */
async function splitIntoLines(seeded, { holdOutFourth = false } = {}) {
    const lineB = await addSession(seeded, 'B');
    const lineC = await addSession(seeded, 'C');

    /* Their own line numbers: `addSession`'s dive keeps only the run id's last digits,
       so every fixture session shares one dive, and would otherwise share one line. */
    await db.sequelize.query("UPDATE sessions SET line = 'L2' WHERE session_id = :id", { replacements: { id: lineB } });
    await db.sequelize.query("UPDATE sessions SET line = 'L3' WHERE session_id = :id", { replacements: { id: lineC } });

    await db.sequelize.query('UPDATE observations SET session_id = :session WHERE observation_id = :id', {
        replacements: { session: lineB, id: seeded.third },
    });
    await db.sequelize.query('UPDATE observations SET session_id = :session WHERE observation_id = :id', {
        replacements: { session: lineC, id: seeded.fourth },
    });

    if (holdOutFourth) {
        // 2024 is the year in `videos.three`; the row goes when the project does.
        await db.sequelize.query(
            `INSERT INTO held_out_dive_lines (project_id, year, dive, line, reason)
             SELECT project_id, 2024, dive, line, 'jest' FROM sessions WHERE session_id = :session`,
            { replacements: { session: lineC } }
        );
    }

    seeded.lineSessions = [seeded.sessionId, lineB, lineC];

    return seeded.lineSessions;
}

module.exports = {
    DEFAULT_BOX,
    FPS,
    addKeyframes,
    addObservation,
    addSession,
    removeCorpus,
    removePictures,
    seedCorpus,
    splitIntoLines,
    stagingDirectories,
    stubExtraction,
};
