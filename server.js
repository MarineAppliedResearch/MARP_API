/**
 * HTTP entry point for the MARP API.
 *
 * Loads the fully configured Express application from app.js and starts it
 * listening on the configured port. Kept separate from app.js so the app
 * itself can be imported without side effects (e.g. by tests using
 * Supertest, which talk to the app in-process and never need a real port).
 *
 * Starting the server is also what starts the thumbnail extractor. It is
 * deliberately not started from `app.js`: every test suite imports the app
 * directly, and a background loop that began on import would have the whole
 * suite opening Jellyfin streams. Same split, same reason `app.listen` is here
 * rather than there.
 *
 * @fileoverview Starts the MARP API HTTP server.
 * @author Isaac Travers
 * @module server
 */

const fs = require('fs');
const path = require('path');
const app = require('./app');
const { listenHttpAndHttps, allowLongUploads } = require('./config/listen');
const { STORAGE_SOURCE } = require('./config/thumbnails');
const thumbnailExtraction = require('./service/thumbnail-extraction.service');
const datasetBuild = require('./service/dataset-build.service');

/* A worktree can deliberately run against another checkout's development
 * database, but its default thumbnail directory belongs to the worktree. A
 * silent cross-checkout fallback makes every ready image look lost. Require the
 * corpus pairing to be explicit before the port is opened. */
if (path.resolve(process.cwd()) !== path.resolve(__dirname)
    && STORAGE_SOURCE === 'default') {
    throw new Error(
        'Cross-checkout server launch requires THUMBNAIL_STORAGE_DIR alongside DB_* so the database corpus and its thumbnails stay paired.'
    );
}

/* Started by scripts/keep-running.js, it ends when that does, however that ends. Otherwise the
 * next one could not have the port. */
if (process.env.MARP_KEPT === 'yes') {
    if (!process.connected) process.exit(0);
    process.once('disconnect', () => process.exit(0));
}

/**
 * TCP port used by the HTTP server.
 *
 * The PORT environment variable takes precedence. Port 3000 is used when
 * no explicit port is configured.
 *
 * @constant
 * @type {number|string}
 */
const port = process.env.PORT || 3000;

/**
 * Filesystem paths to a TLS key/certificate pair.
 *
 * Both must be set to serve over HTTPS. Browsers only expose WebCodecs
 * (VideoDecoder), and other secure-context-gated APIs, over https or on
 * localhost -- so reaching this server at a LAN address needs real TLS.
 * `scripts/create-dev-tls-certificate.js` makes a pair for an IP address.
 *
 * **HTTPS is added, not swapped in.** The same port goes on answering plain
 * HTTP, because the workers, the installers and the annotation GUI are all
 * pointed at `http://...`. See `config/listen.js`.
 *
 * @constant
 * @type {string|undefined}
 */
const httpsKeyPath = process.env.HTTPS_KEY_PATH;
const httpsCertPath = process.env.HTTPS_CERT_PATH;

if (httpsKeyPath && httpsCertPath) {
    listenHttpAndHttps(
        app,
        port,
        { key: fs.readFileSync(httpsKeyPath), cert: fs.readFileSync(httpsCertPath) },
        () => console.log(`Server listening (http and https) on the port  ${port}`)
    );
} else {
    allowLongUploads(app.listen(port, () => {
        console.log(`Server listening on the port  ${port}`);
    }));
}

// Thumbnail extraction (#118). Reports and declines rather than throwing when
// ffmpeg is absent: extraction is the only thing that needs a decoder, and an
// API host without one must still serve observations.
thumbnailExtraction.start().then((result) => {
    if (result.started) {
        console.log('Thumbnail extraction started.');
    } else {
        console.log(`Thumbnail extraction is not running: ${result.reason}`);
    }
});

// Files between file servers (MARP#40): what one missed while it was away, and what the admin
// page changed. Does nothing with one file server, or none.
require('./service/file-servers/mover').start();

// Dataset builds (#268). The API runs these rather than the GPU pool: a build reads
// video, and streaming that to a worker so it can re-download it makes no sense. Needs
// the same ffmpeg the extractor above does, and says nothing extra when it is missing --
// the line above has already said it.
const builds = datasetBuild.start();

console.log(builds.started
    ? 'Dataset builds started.'
    : `Dataset builds are not running: ${builds.reason}`);

// Reading dive video (#405, R19): the lines that were waiting or being read when MARP last
// stopped are picked up again, so a restart costs at most the one line that was being read.
require('./service/positional.service').resumeVideoReads()
    .then((n) => { if (n) console.log(`Video reading resumed: ${n} line(s) waiting.`); })
    .catch((error) => console.error(`Resuming video reading failed: ${error && error.message}`));

// What installing a worker downloads, for a computer that can reach MARP and not the sites it
// comes from (MARP#40). Whatever a restart interrupted, or a site refused last time, is fetched now.
require('./service/worker-files.service').collect()
    .then(({ fetched, failed }) => {
        if (fetched || failed.length) console.log(`Worker files copied: ${fetched}, and ${failed.length} could not be.`);
    })
    .catch((error) => console.error(`Copying what the worker downloads failed: ${error && error.message}`));

// Models whose weights say what they are and whose rows do not yet: read and recorded
// here, so no machine needs a step after an upgrade (#321). In the background, because
// it reads files and the API should be serving meanwhile.
require('./service/model-artifact.service').describeAllUnrecorded()
    .then(({ checked, filled }) => {
        if (checked) console.log(`Models described from their weights: ${filled} of ${checked} with nothing recorded.`);
    })
    .catch((error) => console.error(`Describing models from their weights failed: ${error && error.message}`));
