/**
 * Endpoint tests for the application version registry (#261).
 *
 * What matters to the annotation GUI's startup check: an install that is behind is told
 * so, an install that is current or ahead is not, an application nobody has published
 * is a not-found rather than an update, and a malformed version is refused rather than
 * compared. And who may do what: any valid token reads, only `admin` publishes.
 *
 * Runs against app.js via Supertest, against the local database. Every row it creates
 * is removed afterwards.
 *
 * Refs MarineAppliedResearch/MARP_API#261.
 *
 * @fileoverview Endpoint tests for application versions.
 * @module tests/application-version
 */

const request = require('supertest');
const app = require('../app');
const db = require('../model');
const { parseVersion, compareVersions } = require('../service/application-version.service');

/** Distinguishes this run's rows. @constant @type {number} */
const runId = Date.now();

/** The application under test, and one nobody publishes. */
const APP_ID = `Jest_App_${runId}`;
const UNPUBLISHED = `Jest_Unpublished_${runId}`;

const url = (appId, current) => `/api/v2/applications/${appId}/version${
    current === undefined ? '' : `?current_version=${encodeURIComponent(current)}`}`;

describe('version comparison', () => {
    it('compares part by part as numbers, so 7.10 is newer than 7.9', () => {
        expect(compareVersions(parseVersion('7.10'), parseVersion('7.9'))).toBeGreaterThan(0);
    });

    it('counts a missing part as zero, so 7.4 equals 7.4.0', () => {
        expect(compareVersions(parseVersion('7.4'), parseVersion('7.4.0'))).toBe(0);
    });

    it('reads one to four dotted whole numbers and nothing else', () => {
        expect(parseVersion('7')).toEqual([7]);
        expect(parseVersion('7.4.1.2')).toEqual([7, 4, 1, 2]);
        for (const bad of ['', '7.', '.7', 'v7.1', '7.1-beta', '7.1.2.3.4', '7,1', null]) {
            expect(parseVersion(bad)).toBeNull();
        }
    });
});

describe('application versions', () => {
    /** A token with no permissions at all, and the application that owns it. */
    let clientId;
    let bareToken;

    beforeAll(async () => {
        const client = await global.api.post('/api/v2/apps').send({ name: `Jest version reader ${runId}` });
        clientId = client.body.service_client_id;
        const token = await global.api.post('/api/v2/tokens').send({ serviceClientId: clientId });
        bareToken = token.body.rawToken;
    });

    afterAll(async () => {
        await db.application_versions.destroy({ where: { app_id: [APP_ID, UNPUBLISHED] } });
        if (clientId) {
            // Deleting the application removes its token with it.
            await db.service_clients.destroy({ where: { service_client_id: clientId } });
        }
    });

    it('R5: an application nobody has published is a not-found, not an update', async () => {
        const res = await global.api.get(url(UNPUBLISHED, '7.1'));

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
        expect(res.body.update_available).toBeUndefined();
    });

    it('R1: an administrator publishes a version, and it is stored', async () => {
        const res = await global.api.put(url(APP_ID)).send({
            latest_version: '7.4.1',
            release_notes: 'Test Line Summary report.',
            download_url: '\\\\server\\share\\GUI_7.4.1',
        });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ app_id: APP_ID, latest_version: '7.4.1', update_available: null });

        const stored = await db.application_versions.findByPk(APP_ID);
        expect(stored.latest_version).toBe('7.4.1');
        expect(stored.download_url).toBe('\\\\server\\share\\GUI_7.4.1');
    });

    it('R3: an older install is told an update is available, including the GUI\'s 7.1', async () => {
        for (const older of ['7.1', '7.4', '7.4.0']) {
            const res = await global.api.get(url(APP_ID, older));

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ latest_version: '7.4.1', current_version: older, update_available: true });
        }
    });

    it('R3: an install that is current or newer is not told about an update', async () => {
        for (const notOlder of ['7.4.1', '7.4.1.0', '7.5', '8']) {
            const res = await global.api.get(url(APP_ID, notOlder));

            expect(res.status).toBe(200);
            expect(res.body.update_available).toBe(false);
        }
    });

    it('R3: without a current version it gives the latest and makes no claim', async () => {
        const res = await global.api.get(url(APP_ID));

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ latest_version: '7.4.1', current_version: null, update_available: null });
    });

    it('R1: publishing again replaces the latest version', async () => {
        await global.api.put(url(APP_ID)).send({ latest_version: '7.5' }).expect(200);

        const res = await global.api.get(url(APP_ID, '7.4.1'));
        expect(res.body).toMatchObject({ latest_version: '7.5', update_available: true, release_notes: null, download_url: null });
    });

    it('R4: a malformed installed version is refused, not compared', async () => {
        const res = await global.api.get(url(APP_ID, '7.1-beta'));

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('R4: a malformed or missing latest version is refused, and nothing changes', async () => {
        for (const body of [{ latest_version: 'seven' }, {}]) {
            const res = await global.api.put(url(APP_ID)).send(body);
            expect(res.status).toBe(400);
        }

        const stored = await db.application_versions.findByPk(APP_ID);
        expect(stored.latest_version).toBe('7.5');
    });

    it('refuses an application id that could never have been published', async () => {
        const res = await global.api.get(url('bad%20id', '7.1'));

        expect(res.status).toBe(400);
    });

    it('A1: a token holding no permissions can read', async () => {
        const res = await request(app).get(url(APP_ID, '7.1')).set('Authorization', `Bearer ${bareToken}`);

        expect(res.status).toBe(200);
        expect(res.body.update_available).toBe(true);
    });

    it('A1: an anonymous request cannot read', async () => {
        const res = await request(app).get(url(APP_ID, '7.1'));

        expect(res.status).toBe(401);
    });

    it('R2: a token without admin cannot publish, and nothing changes', async () => {
        const res = await request(app)
            .put(url(APP_ID))
            .set('Authorization', `Bearer ${bareToken}`)
            .send({ latest_version: '99' });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
        expect((await db.application_versions.findByPk(APP_ID)).latest_version).toBe('7.5');
    });

    it('R2: an anonymous request cannot publish', async () => {
        const res = await request(app).put(url(APP_ID)).send({ latest_version: '99' });

        expect(res.status).toBe(401);
        expect((await db.application_versions.findByPk(APP_ID)).latest_version).toBe('7.5');
    });
});
