/**
 * A stand-in for the MARP File Server, in memory (MARP#40). Its own repository tests the real one;
 * this answers as that one does, so MARP's side can be tested without it.
 *
 * `down` makes it hang up on everybody, and `cut` breaks the next upload after that many bytes.
 */

'use strict';

const crypto = require('crypto');
const http = require('http');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** @param {string} [name] - For when there are several, each with its own key. */
async function fakeFileServer(name = 'server-1') {
    const KEY = name.padEnd(40, 'k');
    const held = { kinds: new Map(), files: new Map(), limits: new Map(), uploads: new Map(), removed: [], id: name, area: `area-of-${name}`, down: false, full: false, marps: [], cut: null, manages: true, backups: [], earlier: null, complete: true, keys: new Set(), asked: [] };
    const of = (kind) => { if (!held.files.has(kind)) held.files.set(kind, new Map()); return held.files.get(kind); };

    const server = http.createServer(async (req, res) => {
        held.keys.add(req.headers['x-marp-files-key']);
        if (held.down) return req.socket.destroy();
        const url = new URL(req.url, 'http://x');
        const [, , area, kind, ...rest] = url.pathname.split('/');
        const path = rest.map(decodeURIComponent).join('/');
        held.asked.push(`${req.method} ${url.pathname}`);
        const answer = (status, body = {}, headers = {}) => { res.writeHead(status, headers); return res.end(req.method === 'HEAD' || status === 204 ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
        const refuse = (status, code) => answer(status, { error: { code, message: code } });

        if (area === 'uploads' && req.method === 'PUT') {
            const upload = held.uploads.get(kind);
            if (Number(url.searchParams.get('from')) !== upload.received) return refuse(409, 'WRONG_PLACE');
            for await (const chunk of req) {
                upload.chunks.push(chunk); upload.received += chunk.length;
                if (held.cut !== null && upload.received >= held.cut) { held.cut = null; return req.socket.destroy(); }
            }
            if (upload.received === upload.size) {
                const bytes = Buffer.concat(upload.chunks);
                upload.state = sha256(bytes) === upload.sha256 ? 'stored' : 'failed';
                if (upload.state === 'stored') of(upload.kind).set(upload.path, { bytes, type: upload.type, at: new Date() });
                else upload.error = { code: 'UPLOAD_DAMAGED', message: 'UPLOAD_DAMAGED' };
            }
            return answer(200, upload);
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const json = () => JSON.parse(body);

        if (area === 'status') return answer(200, { id: held.id, version: '1', startedAt: 'x', storage: { state: 'running' }, area: held.area, manages: held.manages, disk: held.disk ?? { totalBytes: 1000e9, freeBytes: 500e9, keepFreeBytes: 0 }, backups: held.backups });
        if (area === 'folders') return req.method === 'POST' ? answer(201, { folder: `${json().in}/${json().name}`, up: json().in, folders: [] }) : answer(200, url.searchParams.get('in') ? { folder: url.searchParams.get('in'), up: null, folders: [] } : { drives: [{ path: '/', name: null, kind: 'disk', totalBytes: 9, freeBytes: 5 }] });
        if (area === 'backups') {
            if (req.method === 'POST' && path === 'restore') held.restored = kind;
            else if (req.method === 'POST') {
                if (held.earlier && json().carryOn === undefined) return answer(409, { error: { code: 'BACKUP_FOUND', message: 'There is one.', found: [{ dir: held.earlier }] } });
                held.backups.push({ id: String(held.backups.length + 1), name: json().name || 'Drive', folder: json().folder, state: 'running', kinds: json().kinds, carryOn: json().carryOn });
            } else if (req.method === 'PUT') Object.assign(held.backups.find((b) => b.id === kind), json());
            else if (req.method === 'DELETE') held.backups = held.backups.filter((b) => b.id !== kind);
            return answer(200, { backups: held.backups });
        }
        if (area === 'marps') return answer(200, { marps: [{ id: held.area, address: 'x', manages: true, phoneHome: true, files: 0, bytes: 0, home: {} }] });
        if (area === 'kinds' && req.method === 'GET') return answer(200, { kinds: [...held.kinds].map(([k, about]) => ({ name: k, ...about, files: of(k).size, bytes: [...of(k).values()].reduce((n, f) => n + f.bytes.length, 0), lastRotation: null })) });
        if (area === 'kinds' && req.method === 'PUT') { held.kinds.set(kind, json()); return answer(200, { removed: { files: 0, bytes: 0 } }); }
        if (area === 'limits' && req.method === 'GET') return answer(200, { limits: [...held.limits].map(([name, l]) => ({ name, ...l, bytes: l.kinds.reduce((n, k) => n + [...of(k).values()].reduce((m, f) => m + f.bytes.length, 0), 0), lastRotation: null })) });
        if (area === 'limits') { if (json().kinds.some((k) => !held.kinds.has(k))) return refuse(404, 'NO_SUCH_KIND'); held.limits.set(kind, json()); return answer(200, { removed: { files: 0, bytes: 0, more: false } }); }
        if (area === 'removals') {
            const after = Number(url.searchParams.get('after'));
            const page = held.removed.filter((r) => r.number > after).slice(0, 2);
            return answer(200, { server: held.id, removed: page, last: page.at(-1)?.number ?? after, more: held.removed.some((r) => r.number > (page.at(-1)?.number ?? after)), complete: held.complete });
        }
        if (area === 'uploads' && req.method === 'POST') {
            const about = json();
            if (!held.kinds.has(about.kind)) return refuse(404, 'NO_SUCH_KIND');
            const id = String(held.uploads.size + 1);
            held.uploads.set(id, { id, ...about, chunks: [], received: 0, state: 'receiving' });
            return answer(201, { id, received: 0 });
        }
        if (area === 'uploads') { const { chunks: _, ...upload } = held.uploads.get(kind); return answer(200, upload); }
        if (!held.kinds.has(kind)) return refuse(404, 'NO_SUCH_KIND');
        if (area === 'check') return answer(200, { missing: json().paths.filter((p) => !of(kind).has(p)) });
        if (area === 'files' && !path && req.method === 'GET') {
            const names = [...of(kind).keys()].sort().filter((n) => n > (url.searchParams.get('after') || ''));
            const page = names.slice(0, held.page ?? 1000);
            return answer(200, { files: page.map((p) => ({ path: p, size: of(kind).get(p).bytes.length })), next: page.length < names.length ? page.at(-1) : null });
        }
        if (area === 'delete' && json().paths) { const { paths } = json(); return answer(200, { deleted: paths.filter((p) => of(kind).delete(p)).length, more: false }); }
        if (area === 'delete') { const { prefix } = json(); const gone = [...of(kind).keys()].filter((p) => p.startsWith(prefix)); gone.forEach((p) => of(kind).delete(p)); return answer(200, { deleted: gone.length, more: false }); }
        if (area !== 'files') return refuse(404, 'NOT_FOUND');

        if (req.method === 'PUT') {
            if (held.full) return refuse(507, 'DISK_FULL');
            if (req.headers['x-marp-sha256'] && req.headers['x-marp-sha256'] !== sha256(body)) return refuse(400, 'UPLOAD_DAMAGED');
            of(kind).set(path, { bytes: body, type: req.headers['content-type'], at: new Date() });
            return answer(201);
        }
        if (req.method === 'DELETE') { of(kind).delete(path); return answer(204); }
        const file = of(kind).get(path);
        if (!file) return refuse(404, 'NOT_FOUND');
        const headers = { 'content-type': file.type, 'x-marp-sha256': file.shown ?? sha256(file.bytes), 'last-modified': file.at.toUTCString(), 'accept-ranges': 'bytes' };
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (!range) return answer(200, file.bytes, { ...headers, 'content-length': file.bytes.length });
        const [from, to] = [Number(range[1]), range[2] ? Number(range[2]) : file.bytes.length - 1];
        return answer(206, file.bytes.subarray(from, to + 1), { ...headers, 'content-length': to - from + 1, 'content-range': `bytes ${from}-${to}/${file.bytes.length}` });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return Object.assign(held, {
        url: `http://127.0.0.1:${server.address().port}`,
        key: KEY,
        /** What it holds of one kind, by name. */
        names: (kind) => [...of(kind).keys()].sort(),
        file: (kind, name) => of(kind).get(name),
        store: (kind, name, bytes, type = 'image/jpeg') => { if (!held.kinds.has(kind)) held.kinds.set(kind, {}); of(kind).set(name, { bytes: Buffer.from(bytes), type, at: new Date() }); },
        /** As it does to stay within a limit: the file goes, and is written down. */
        rotate: (kind, name) => { of(kind).delete(name); held.removed.push({ number: held.removed.length + 1, kind, path: name, at: 'x' }); },
        /** Points MARP at it. */
        use: () => { process.env.MARP_FILES_URL = `http://127.0.0.1:${server.address().port}`; process.env.MARP_FILES_KEY = KEY; },
        close: async () => { process.env.MARP_FILES_URL = ''; process.env.MARP_FILES_KEY = ''; server.closeAllConnections(); await new Promise((done) => server.close(done)); },
    });
}

/** As when somebody opens the admin page: each is asked now, even if it did not answer a moment ago. */
async function lookAgain() {
    const fileServer = require('../../service/file-server.service');
    for (const server of (await fileServer.ready(true)).servers.values()) await fileServer.look(server);
}

module.exports = { fakeFileServer, sha256, lookAgain };
