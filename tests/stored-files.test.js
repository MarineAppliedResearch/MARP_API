/**
 * The one place MARP's files go through, on this server's disk and on a file server (MARP#40).
 * The file server is stood in for, and the folders are temporary.
 */

'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { fakeFileServer, sha256 } = require('./support/fake-file-server');

let dir, files, held;
const before = { thumbnails: process.env.THUMBNAIL_STORAGE_DIR };
const local = (name) => path.join(dir, name);
const load = () => { jest.resetModules(); files = require('../service/stored-files'); };
const app = () => express().get('/:name', async (req, res) => {
    try { if (!await files.send(req, res, 'thumbnails', req.params.name, { mayRedirect: false })) res.status(404).end(); } catch (error) { res.status(503).end(error.message); }
});

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marp-stored-'));
    process.env.THUMBNAIL_STORAGE_DIR = dir;
    held = await fakeFileServer();
});
afterEach(async () => {
    await held.close();
    if (before.thumbnails === undefined) delete process.env.THUMBNAIL_STORAGE_DIR; else process.env.THUMBNAIL_STORAGE_DIR = before.thumbnails;
    fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([['on this disk', false], ['on the file server', true]])('stored files %s', (_, useServer) => {
    beforeEach(() => { if (useServer) held.use(); load(); });

    test('a file is stored, read, sent whole and in part, and removed', async () => {
        await files.put('thumbnails', 'a.jpg', Buffer.from('0123456789'), 'image/jpeg');
        expect((await files.read('thumbnails', 'a.jpg')).toString()).toBe('0123456789');
        expect(await files.has('thumbnails', 'a.jpg')).toBe(true);
        expect(await files.missing('thumbnails', ['a.jpg', 'b.jpg'])).toEqual(['b.jpg']);
        const whole = await request(app()).get('/a.jpg');
        expect([whole.status, whole.headers['content-type'], whole.body.toString()]).toEqual([200, 'image/jpeg', '0123456789']);
        const part = await request(app()).get('/a.jpg').set('range', 'bytes=2-5');
        expect([part.status, part.body.toString(), part.headers['content-range']]).toEqual([206, '2345', 'bytes 2-5/10']);
        expect((await request(app()).get('/none.jpg')).status).toBe(404);
        await files.remove('thumbnails', 'a.jpg');
        expect(await files.read('thumbnails', 'a.jpg')).toBeNull();
        await files.remove('thumbnails', 'a.jpg');
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('a file on this disk is taken in, and can be worked on as a file', async () => {
        const bytes = Buffer.alloc(20 * 1024 * 1024, 'x');
        const from = path.join(os.tmpdir(), `marp-take-${process.pid}`);
        fs.writeFileSync(from, bytes);
        if (useServer) held.cut = 5 * 1024 * 1024;           // the connection breaks part way
        await files.take('thumbnails', 'big.bin', from, { sha256: sha256(bytes) });
        expect(fs.existsSync(from)).toBe(false);
        let used;
        expect(await files.withFile('thumbnails', 'big.bin', async (file) => { used = file; return fs.statSync(file).size; })).toBe(bytes.length);
        expect(fs.existsSync(used)).toBe(!useServer);
        expect(await files.withFile('thumbnails', 'none', async () => 1)).toBeNull();
    });

    test('a name cannot climb out of its folder', async () => {
        for (const name of ['../a', 'a/../../b', '']) await expect(files.put('thumbnails', name, Buffer.from('x'))).rejects.toThrow();
    });
});

describe('moving to a file server', () => {
    test('a file not copied yet is found in its old folder, and new ones never go there', async () => {
        fs.writeFileSync(local('old.jpg'), 'old');
        held.use(); load();
        expect((await files.read('thumbnails', 'old.jpg')).toString()).toBe('old');
        expect((await request(app()).get('/old.jpg')).status).toBe(200);
        expect(await files.missing('thumbnails', ['old.jpg', 'none'])).toEqual(['none']);
        await files.put('thumbnails', 'new.jpg', Buffer.from('new'));
        expect(fs.readdirSync(dir)).toEqual(['old.jpg']);
        await files.put('thumbnails', 'old.jpg', Buffer.from('newer'));
        expect(fs.readdirSync(dir)).toEqual([]);
        expect(held.names('thumbnails')).toEqual(['new.jpg', 'old.jpg']);
        expect([...held.keys]).toEqual([held.key]);
    });

    test('one that is down is not taken for a missing file, and nothing is stored in its place', async () => {
        fs.writeFileSync(local('old.jpg'), 'old');
        held.use(); load();
        held.down = true;
        expect((await files.read('thumbnails', 'old.jpg')).toString()).toBe('old');
        await expect(files.read('thumbnails', 'a.jpg')).rejects.toThrow(files.FileServerError);
        await expect(files.has('thumbnails', 'a.jpg')).rejects.toThrow(files.FileServerError);
        expect((await request(app()).get('/a.jpg')).status).toBe(503);
        await expect(files.put('thumbnails', 'a.jpg', Buffer.from('x'))).rejects.toThrow(files.FileServerError);
        expect(fs.readdirSync(dir)).toEqual(['old.jpg']);
    });

    test('it is told what may go and what is kept for good, again when it has been set up afresh', async () => {
        held.use(); load();
        await files.put('thumbnails', 'a.jpg', Buffer.from('x'));
        await files.put('species-pictures', 'a.jpg', Buffer.from('x'));
        expect(held.kinds.get('thumbnails')).toMatchObject({ keep: false, removeFirst: 'least-viewed' });
        expect(held.kinds.get('species-pictures')).toMatchObject({ keep: true });
        held.kinds.clear(); held.files.clear();
        await files.put('species-pictures', 'b.jpg', Buffer.from('x'));
        expect(held.names('species-pictures')).toEqual(['b.jpg']);
    });

    test('every original is kept for good', () => {
        load();
        const mayGo = Object.entries(files.KINDS).filter(([, k]) => !k.about.keep).map(([name]) => name);
        expect(mayGo).toEqual(['thumbnails', 'full-frames']);
    });
});
