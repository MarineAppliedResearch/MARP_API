/**
 * Jellyfin, served from MARP's own address, for the browser video player (#181).
 *
 * **Why MARP carries these bytes.** The Mosaic's video page must be HTTPS -- a browser only
 * gives a page the WebCodecs decoder on a secure address -- and a secure page may not fetch
 * from a plain `http://` server. Jellyfin is plain HTTP on another machine, so the player
 * reaches it here instead, at `/jellyfin/...`, and this passes each request through
 * unchanged. Range requests pass through as they are, so the player still fetches only the
 * seconds around where it is, never the file.
 *
 * **MARP holds the video server's password, not the browser** (decided 2026-12-21, #405).
 * Anybody MARP lets read observations may watch the video, so a page asks MARP for a
 * session at {@link SESSION_PATH} and gets a stand-in token. Each request carrying the
 * stand-in has it swapped here for the token MARP got by signing in with the
 * `JELLYFIN_USERNAME`/`JELLYFIN_PASSWORD` in `.env` -- so the real token never reaches a
 * browser, and losing MARP access loses the video too. A request carrying somebody's own
 * Jellyfin token is passed on untouched.
 *
 * It is not open to the world: a caller needs a MARP session that may read observations,
 * the same gate as the Mosaic itself. MARP's session cookie is taken off every request
 * before it leaves, because it belongs to MARP and Jellyfin has no business seeing it.
 *
 * @fileoverview Session-gated pass-through proxy to the configured Jellyfin.
 * @author Isaac Travers
 * @module middleware/jellyfin-proxy
 */

'use strict';

const http = require('http');
const https = require('https');

const jellyfinRepository = require('../repository/jellyfin.repository');
const usersRepository = require('../repository/v2_users.repository');

/** Where the player is told Jellyfin is. */
const PROXY_PATH = '/jellyfin';

/** Where a page asks MARP for its video-server session. */
const SESSION_PATH = '/jellyfin-session';

/** What a browser holds instead of the real token; swapped for it on the way through. */
const STAND_IN_TOKEN = 'marp-holds-the-token';

/** The Jellyfin device MARP signs in as for browsers, so its own session list names them. */
const BROWSER_IDENTITY = { key: 'browser-player', name: 'MARP browser player' };

/** The permission the Mosaic itself is gated on. */
const PERMISSION = 'observations:read';

/** Request headers that belong to this hop, or to MARP, and are not passed on. */
const DROPPED_REQUEST_HEADERS = ['host', 'cookie', 'connection', 'keep-alive', 'proxy-connection', 'upgrade'];

/**
 * Refuse a caller without a MARP session that may read observations.
 *
 * A 401 rather than the redirect the pages use: the caller is the player's `fetch`, and a
 * redirect to the front page would arrive as HTML where it expected video.
 */
async function requireReader(req, res, next) {
    if (!req.isAuthenticated || !req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: 'Sign in to MARP to reach the video server.' });
    }

    if (!(await usersRepository.userHasPermission(req.user.user_id, PERMISSION))) {
        return res.status(403).json({ error: `Reaching the video server needs ${PERMISSION}.` });
    }

    return next();
}

/**
 * Put MARP's own token where the browser put the stand-in, in the headers and the query.
 *
 * @returns {boolean} Whether the request carried the stand-in.
 */
function swapStandIn(headers, target, token) {
    let swapped = false;
    for (const name of ['x-emby-token', 'x-mediabrowser-token']) {
        if (headers[name] === STAND_IN_TOKEN) { headers[name] = token; swapped = true; }
    }
    const auth = headers.authorization;
    if (typeof auth === 'string' && auth.includes(`Token="${STAND_IN_TOKEN}"`)) {
        headers.authorization = auth.replace(`Token="${STAND_IN_TOKEN}"`, `Token="${token}"`);
        swapped = true;
    }
    for (const name of ['api_key', 'ApiKey']) {
        if (target.searchParams.get(name) === STAND_IN_TOKEN) { target.searchParams.set(name, token); swapped = true; }
    }
    return swapped;
}

/** The session a page adopts: MARP's address for Jellyfin, its user, and the stand-in. */
async function sendSession(req, res) {
    try {
        const session = await jellyfinRepository._ensureAuthenticated(BROWSER_IDENTITY);
        res.json({ serverUrl: PROXY_PATH, userId: session.userId, accessToken: STAND_IN_TOKEN });
    } catch (error) {
        res.status(error.status || 502).json({ error: `MARP could not sign in to the video server: ${error.message}` });
    }
}

/**
 * Pass one request to Jellyfin and stream its answer back.
 *
 * @param {Object} req - Express request, mounted at {@link PROXY_PATH}.
 * @param {Object} res - Express response.
 * @returns {void}
 */
async function forward(req, res) {
    const base = (jellyfinRepository.baseUrl || '').replace(/\/+$/, '');

    if (!base) {
        res.status(503).json({ error: 'No video server is configured (JELLYFIN_BASE_URL).' });
        return;
    }

    // `req.url` is the part after the mount, with its query string.
    const target = new URL(`${base}${req.url === '/' ? '' : req.url}`);
    const headers = { ...req.headers, host: target.host };

    for (const name of DROPPED_REQUEST_HEADERS.slice(1)) {
        delete headers[name];
    }

    // Only a request with the stand-in needs MARP's sign-in; anyone's own token passes as is.
    let session = null;
    const carriesStandIn = JSON.stringify(headers).includes(STAND_IN_TOKEN) || target.search.includes(STAND_IN_TOKEN);
    if (carriesStandIn) {
        try {
            session = await jellyfinRepository._ensureAuthenticated(BROWSER_IDENTITY);
        } catch (error) {
            res.status(502).json({ error: `MARP could not sign in to the video server: ${error.message}` });
            return;
        }
        swapStandIn(headers, target, session.accessToken);
    }

    const client = target.protocol === 'https:' ? https : http;
    const upstream = client.request(target, { method: req.method, headers }, (answer) => {
        const out = { ...answer.headers };

        // Jellyfin forgot MARP's token: sign in afresh on the next request.
        if (session && answer.statusCode === 401) session.accessToken = '';

        // A redirect to Jellyfin's own address is brought back under this one.
        if (typeof out.location === 'string' && out.location.startsWith(base)) {
            out.location = `${PROXY_PATH}${out.location.slice(base.length)}`;
        }

        res.writeHead(answer.statusCode, out);
        answer.pipe(res);
    });

    upstream.on('error', (error) => {
        if (res.headersSent) {
            res.destroy(error);
        } else {
            res.status(502).json({ error: `The video server could not be reached: ${error.code || error.message}` });
        }
    });

    // A player that seeks away cancels its request; stop fetching for it.
    res.on('close', () => upstream.destroy());

    req.pipe(upstream);
}

/**
 * Mount the proxy. Call after authentication is configured, so the gate sees the session.
 *
 * @param {Object} app - Express application.
 * @returns {void}
 */
function mountJellyfinProxy(app) {
    app.get(SESSION_PATH, requireReader, sendSession);
    app.use(PROXY_PATH, requireReader, forward);
}

module.exports = { mountJellyfinProxy, PROXY_PATH, SESSION_PATH, STAND_IN_TOKEN, swapStandIn };
