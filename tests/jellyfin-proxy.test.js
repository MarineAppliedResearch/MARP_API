/**
 * The Jellyfin proxy the Mosaic's video page reaches Jellyfin through (#181).
 *
 * Against a fake Jellyfin on a local port, so this runs in CI and can see exactly what
 * arrived: the proxy is only worth having if the request reaches Jellyfin as the player
 * sent it -- its Range header, its sign-in body -- and without MARP's session cookie.
 *
 * @fileoverview Tests for middleware/jellyfin-proxy.middleware.js.
 * @author Isaac Travers
 * @module tests/jellyfin-proxy
 */

const http = require('http');
const request = require('supertest');

const app = require('../app');
const jellyfinRepository = require('../repository/jellyfin.repository');

let upstream;
let seen = [];
let originalBase;
let originalLogin;

beforeAll(async () => {
    upstream = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, headers: req.headers, body });

            if (req.url === '/Users/AuthenticateByName' && /MARP browser player/.test(req.headers.authorization || '')) {
                // MARP signing in for browsers, with the login from its own configuration.
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ AccessToken: 'marps-real-token', User: { Id: 'guest-user-id' } }));
            } else if (req.url.startsWith('/expired')) {
                res.writeHead(401);
                res.end();
            } else if (req.url.startsWith('/redirect')) {
                res.writeHead(302, { location: `${jellyfinRepository.baseUrl}/Videos/1/stream` });
                res.end();
            } else if (req.headers.range) {
                res.writeHead(206, { 'content-range': 'bytes 0-3/100', 'content-type': 'video/mp4' });
                res.end('abcd');
            } else {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ServerName: 'jest-jellyfin' }));
            }
        });
    });

    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    originalBase = jellyfinRepository.baseUrl;
    originalLogin = [jellyfinRepository.username, jellyfinRepository.password];
    jellyfinRepository.baseUrl = `http://127.0.0.1:${upstream.address().port}`;
    jellyfinRepository.username = 'jest-guest';
    jellyfinRepository.password = 'not-a-real-password';
    jellyfinRepository.sessions.delete('browser-player');
});

beforeEach(() => {
    seen = [];
});

afterAll(async () => {
    jellyfinRepository.baseUrl = originalBase;
    [jellyfinRepository.username, jellyfinRepository.password] = originalLogin;
    jellyfinRepository.sessions.delete('browser-player');
    await new Promise((resolve) => upstream.close(resolve));
});

describe('Jellyfin under MARP\'s own address (#181)', () => {
    it('passes a request through and answers with Jellyfin\'s reply', async () => {
        const response = await global.api.get('/jellyfin/System/Info/Public?x=1');

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ ServerName: 'jest-jellyfin' });
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/System/Info/Public?x=1' });
    });

    it('keeps MARP\'s session cookie to itself', async () => {
        await global.api.get('/jellyfin/System/Info/Public');

        expect(seen[0].headers.cookie).toBeUndefined();
    });

    it('passes a byte range through, so the player fetches only what it needs', async () => {
        const response = await global.api.get('/jellyfin/Videos/1/stream').set('Range', 'bytes=0-3');

        expect(response.status).toBe(206);
        expect(response.headers['content-range']).toBe('bytes 0-3/100');
        expect(seen[0].headers.range).toBe('bytes=0-3');
    });

    it('passes the sign-in body through as it was sent', async () => {
        const body = { Username: 'jest-reviewer', Pw: 'not-a-real-password' };

        await global.api.post('/jellyfin/Users/AuthenticateByName').send(body);

        expect(seen[0].method).toBe('POST');
        expect(JSON.parse(seen[0].body)).toEqual(body);
    });

    it('brings a redirect to Jellyfin\'s own address back under MARP\'s', async () => {
        const response = await global.api.get('/jellyfin/redirect').redirects(0);

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe('/jellyfin/Videos/1/stream');
    });

    it('refuses anyone without a MARP session', async () => {
        const response = await request(app).get('/jellyfin/System/Info/Public');

        expect(response.status).toBe(401);
        expect(seen).toHaveLength(0);
    });
});

describe('MARP holds the video server\'s password, not the browser (#405)', () => {
    const STAND_IN = 'marp-holds-the-token';

    it('hands a page MARP\'s session with a stand-in, never the real token', async () => {
        const response = await global.api.get('/jellyfin-session');

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ serverUrl: '/jellyfin', userId: 'guest-user-id', accessToken: STAND_IN });
        expect(JSON.stringify(response.body)).not.toContain('marps-real-token');
    });

    it('swaps the stand-in for MARP\'s token in the headers and the stream address', async () => {
        await global.api.get(`/jellyfin/Videos/1/stream?static=true&api_key=${STAND_IN}`)
            .set('X-Emby-Token', STAND_IN)
            .set('Authorization', `MediaBrowser Client="x", Token="${STAND_IN}"`);

        const sent = seen.find((r) => r.url.startsWith('/Videos/1/stream'));
        expect(sent.url).toBe('/Videos/1/stream?static=true&api_key=marps-real-token');
        expect(sent.headers['x-emby-token']).toBe('marps-real-token');
        expect(sent.headers.authorization).toBe('MediaBrowser Client="x", Token="marps-real-token"');
    });

    it('passes somebody\'s own Jellyfin token on untouched', async () => {
        await global.api.get('/jellyfin/Videos/1/stream?api_key=their-own').set('X-Emby-Token', 'their-own');

        expect(seen[0].url).toBe('/Videos/1/stream?api_key=their-own');
        expect(seen[0].headers['x-emby-token']).toBe('their-own');
    });

    it('signs in afresh after Jellyfin forgets MARP\'s token', async () => {
        await global.api.get('/jellyfin/expired').set('X-Emby-Token', STAND_IN);
        seen = [];
        await global.api.get('/jellyfin/System/Info').set('X-Emby-Token', STAND_IN);

        expect(seen.map((r) => r.url)).toEqual(['/Users/AuthenticateByName', '/System/Info']);
    });

    it('refuses the session to anyone without a MARP session', async () => {
        const response = await request(app).get('/jellyfin-session');

        expect(response.status).toBe(401);
    });
});

describe('the DeviceId each MARP server signs in to Jellyfin with (#418)', () => {
    const saved = { tag: process.env.JELLYFIN_DEVICE_TAG, port: process.env.PORT };
    afterEach(() => {
        for (const [k, v] of [['JELLYFIN_DEVICE_TAG', saved.tag], ['PORT', saved.port]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    });

    it('differs between two servers, so one signing in does not sign the other out', () => {
        delete process.env.JELLYFIN_DEVICE_TAG;
        process.env.PORT = '3000';
        const develop = jellyfinRepository._buildDeviceId({ key: 'browser-player' });
        process.env.PORT = '3001';
        const trial = jellyfinRepository._buildDeviceId({ key: 'browser-player' });
        expect(develop).not.toBe(trial);
        expect(develop).toMatch(/^marp-api-[a-z0-9-]+-3000-browser-player$/);
    });

    it('takes JELLYFIN_DEVICE_TAG when it is set, made safe for a header', () => {
        process.env.JELLYFIN_DEVICE_TAG = 'Annotate Tests!';
        expect(jellyfinRepository._buildDeviceId({ key: 'browser-player' })).toBe('marp-api-annotate-tests-browser-player');
    });
});
