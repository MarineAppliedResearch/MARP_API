/**
 * Endpoint tests for a person's own settings (#415).
 *
 * What matters: a setting saved is the setting read back, saving again replaces it, one
 * person never sees another's, and nobody signed out gets in.
 *
 * Runs against the app exported by app.js via Supertest, in-process, against the real dev
 * Postgres database (see jest.config.js). Every fixture is removed afterwards.
 *
 * Refs MarineAppliedResearch/MARP_API#415.
 *
 * @fileoverview Endpoint tests for user preferences.
 * @author Isaac Travers
 * @module tests/user-preferences
 */

const request = require('supertest');
const argon2 = require('argon2');
const app = require('../app');
const db = require('../model');

/** A user, signed in through the real endpoint, and their agent. */
async function signedIn(username, password) {
    const user = await db.users.create({ name: username, username, status: 'active' });
    await db.auth_identities.create({
        user_id: user.user_id, provider: 'local', provider_subject: null, password_hash: await argon2.hash(password),
    });
    const agent = request.agent(app);
    const res = await agent.post('/api/v2/auth/login').send({ username, password });
    if (res.status !== 200) throw new Error(`Fixture login failed for ${username}`);
    return { userId: user.user_id, agent };
}

describe('user preferences', () => {
    const runId = Date.now();
    let alice;
    let bob;

    beforeAll(async () => {
        alice = await signedIn(`jest-pref-a-${runId}`, 'jest-pref-password-a1');
        bob = await signedIn(`jest-pref-b-${runId}`, 'jest-pref-password-b1');
    });

    afterAll(async () => {
        for (const who of [alice, bob].filter(Boolean)) {
            await db.sequelize.query('DELETE FROM user_preferences WHERE user_id = :id', { replacements: { id: who.userId } });
            await db.auth_identities.destroy({ where: { user_id: who.userId } });
            await db.users.destroy({ where: { user_id: who.userId } });
        }
    });

    test('a setting never saved reads as null', async () => {
        const res = await alice.agent.get('/api/v2/me/preferences/video.shuttle');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ name: 'video.shuttle', value: null });
    });

    test('a setting saved is read back, and saving again replaces it', async () => {
        const first = { buttons: ['playPause', 'previous', 'next', 'addBox', 'toMap'] };
        let res = await alice.agent.put('/api/v2/me/preferences/video.shuttle').send({ value: first });
        expect(res.status).toBe(200);
        expect(res.body.value).toEqual(first);

        const second = { buttons: ['toMap', 'next', 'previous', 'playPause', 'setEnd'] };
        await alice.agent.put('/api/v2/me/preferences/video.shuttle').send({ value: second });
        res = await alice.agent.get('/api/v2/me/preferences/video.shuttle');
        expect(res.body.value).toEqual(second);
    });

    test('one person never sees another\'s', async () => {
        const res = await bob.agent.get('/api/v2/me/preferences/video.shuttle');
        expect(res.body.value).toBeNull();
    });

    test('forgetting a setting puts it back to never saved, so the default applies', async () => {
        await alice.agent.put('/api/v2/me/preferences/video.reset').send({ value: { buttons: ['toMap'] } });
        expect((await alice.agent.delete('/api/v2/me/preferences/video.reset')).status).toBe(204);
        expect((await alice.agent.get('/api/v2/me/preferences/video.reset')).body.value).toBeNull();
        // Nothing to forget is not an error.
        expect((await alice.agent.delete('/api/v2/me/preferences/video.reset')).status).toBe(204);
    });

    test('signed out is refused, and a bad name or missing value is a 400', async () => {
        expect((await request(app).get('/api/v2/me/preferences/video.shuttle')).status).toBe(401);
        expect((await alice.agent.get('/api/v2/me/preferences/Bad%20Name')).status).toBe(400);
        expect((await alice.agent.put('/api/v2/me/preferences/video.shuttle').send({})).status).toBe(400);
    });
});
