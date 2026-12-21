/**
 * Replays the annotation GUI's API calls against a server, and compares two such runs (#393).
 *
 * The GUI (VIDEO_PROCESSING_GUI) is not updated with a release, so the release must answer
 * it as production's code does. A rehearsal runs this twice on the same copy of production:
 * once against production's code before the migrations, once against the new code after the
 * migrations and the import, and compares the two call by call.
 *
 * The calls are the ones `Functions.cs` and `FishWindow.xaml.cs` make: the database name,
 * the projects, the species lists, each user's projects and sessions, a session's
 * observations; then one annotation start to finish -- a session, an observation, its
 * count, a keyframe -- edited and deleted again.
 *
 * **It writes, so it is for a rehearsal copy only, never production.** The plan names which
 * lists, users, projects and sessions to read and what to write. It holds production's ids
 * and a real processor's name, so it lives in `.marp/local/`, not here. Its shape:
 *
 *   { "lists": ["Fish", ...], "users": [30, ...], "projects": [72, ...], "sessions": [3259, ...],
 *     "write": { "processor": "<a processor's name>", "project": "<project name>", "line": "9999",
 *                "dive": "99", "lineId": "99_9999", "type": "Fish", "taxserial": 169237,
 *                "comname": "rehearsal fish", "video": "<a video file name>" } }
 *
 * In the comparison, a field only the new server sends is listed, not counted: the GUI reads
 * fields by name and ignores ones it does not know. A changed status, an item or field gone,
 * or a changed value is a difference. A list of plain values is compared as a set, since the
 * GUI only shows such lists. The rows a write makes have different ids in each run, so a
 * write's response is compared by the fields it has, and ids in a path are not compared.
 *
 * Usage (the token is an application token with the annotation-gui preset, in GUI_TOKEN):
 *   node scripts/replay-gui-calls.js replay <baseUrl> <plan.json> <out.json>
 *   node scripts/replay-gui-calls.js compare <before.json> <after.json>
 * `compare` exits 1 when any call differs; each difference is then read and judged.
 *
 * @fileoverview The annotation GUI's calls, replayed and compared, for a release rehearsal.
 * @module scripts/replay-gui-calls
 */

'use strict';

const fs = require('fs');

/** Replay the GUI's calls against `base`, writing every response to `out`. */
async function replay(base, planFile, out) {
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    const token = process.env.GUI_TOKEN;
    if (!token) throw new Error('GUI_TOKEN is not set');
    // A rehearsal server's certificate is its own.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    const results = [];
    const call = async (method, path, body) => {
        const res = await fetch(`${base}/api/v2${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        results.push({ method, path, status: res.status, body: json ?? text.slice(0, 2000) });
        return { status: res.status, json };
    };

    // Reads the GUI makes when it opens and while it annotates.
    await call('GET', '/metaInfo/dbName');
    await call('GET', '/projects');
    await call('GET', '/species/lists');
    for (const list of plan.lists) await call('GET', `/species/list/${list}`);
    await call('GET', '/species/list/Fish/taxserial/169237');
    await call('GET', '/species/list/GULF_Fish/taxserial/169237');
    for (const u of plan.users) {
        await call('GET', `/projects/user/${u}`);
        for (const p of plan.projects.slice(0, 3)) await call('GET', `/sessions/user/${u}/project/${p}`);
    }
    for (const p of plan.projects) await call('GET', `/sessions/project/${p}`);
    for (const s of plan.sessions) await call('GET', `/observations/bySessionID/${s}`);

    // One annotation, start to finish, as the GUI makes it, then removed again.
    const w = plan.write;
    const made = await call('POST', `/session/createNewSession/${encodeURIComponent(w.processor)}/${encodeURIComponent(w.project)}/${w.line}/${w.dive}/${w.lineId}/${w.type}`);
    const sid = made.json && made.json.session_id;
    if (!sid) console.log('createNewSession failed', made.status, JSON.stringify(made.json).slice(0, 300));
    else {
        // The GUI sends one of TimecodeRate.cs's two values, "25" or "29.97DF".
        await call('PUT', '/session', { session: { session_id: sid, timecode_rate: '29.97DF' } });
        const obs = await call('POST', '/observation', { observation: {
            obsID: '1', tc: '12:00:01', frame: '30', taxserial: String(w.taxserial), comname: w.comname, count: '1',
            line: w.line, dive: w.dive, processorName: w.processor, video_source: w.video, mediaPosition: '00:00:01',
            actualPosition: '12:00:01', session_id: String(sid), videoLocation: `C:\\video\\${w.video}`, annotation: 'false' } });
        let rows = (await call('GET', `/observations/bySessionID/${sid}`)).json;
        const row = Array.isArray(rows) ? rows[0] : null;
        if (row) {
            const oid = row.observation_id;
            await call('PUT', '/observation', { observation: { ...row, count: '2' } });
            await call('GET', `/observation/updateObservationWithCount/${sid}/${oid}/3`);
            const kf = await call('POST', '/keyframe', [{ observation_id: oid, session_obsID: 1, subset: 'train', framenum: 30,
                x: 0.1, y: 0.1, type: 'fish', width: 0.2, height: 0.2, comname: w.comname }]);
            rows = (await call('GET', `/observations/bySessionID/${sid}`)).json;
            const kid = kf.json && (kf.json.keyframe_id ?? (Array.isArray(kf.json) && kf.json[0] && kf.json[0].keyframe_id));
            if (kid) await call('DELETE', `/keyframe/${kid}`);
            await call('DELETE', `/observation/${oid}`);
        } else console.log('the observation did not show up', obs.status, JSON.stringify(obs.json).slice(0, 300));
        await call('DELETE', `/session/${sid}`);
    }

    fs.writeFileSync(out, JSON.stringify(results, null, 1));
    const bad = results.filter((r) => r.status >= 400);
    console.log(`${results.length} calls, ${bad.length} failed`);
    for (const r of bad) console.log(`  ${r.status} ${r.method} ${r.path} ${JSON.stringify(r.body).slice(0, 200)}`);
    return bad.length ? 1 : 0;
}

/** Fields that differ between any two runs, whatever the code. */
const VOLATILE = /^(createdAt|updatedAt|created_at|updated_at|requestId|last_login_at)$/;
const idOf = (o) => o && typeof o === 'object' && (o.observation_id ?? o.session_id ?? o.project_id ?? o.id ?? o.species_list ?? o.taxserial);

/** Where `old` is not reproduced inside `now`; `added` collects the fields only `now` has. */
function diff(old, now, path, out, added) {
    if (old === null || typeof old !== 'object') {
        if (JSON.stringify(old) !== JSON.stringify(now)) out.push(`${path}: ${JSON.stringify(old)} -> ${JSON.stringify(now)}`.slice(0, 160));
        return;
    }
    if (Array.isArray(old)) {
        if (!Array.isArray(now)) { out.push(`${path}: was a list, now ${typeof now}`); return; }
        if (old.every((x) => x === null || typeof x !== 'object')) {
            const have = new Set(now.map((x) => JSON.stringify(x)));
            for (const x of old) if (!have.has(JSON.stringify(x))) out.push(`${path}: ${JSON.stringify(x)} gone`.slice(0, 160));
            return;
        }
        const byId = new Map(now.map((x) => [idOf(x), x]));
        old.forEach((x, i) => {
            const id = idOf(x);
            const match = id !== undefined && byId.has(id) ? byId.get(id) : (id === undefined ? now[i] : undefined);
            if (match === undefined) out.push(`${path}[${id ?? i}]: gone`);
            else diff(x, match, `${path}[${id ?? i}]`, out, added);
        });
        return;
    }
    if (now === null || typeof now !== 'object') { out.push(`${path}: object -> ${JSON.stringify(now)}`.slice(0, 160)); return; }
    for (const k of Object.keys(old)) {
        if (VOLATILE.test(k)) continue;
        if (!(k in now)) out.push(`${path}.${k}: field gone`);
        else diff(old[k], now[k], `${path}.${k}`, out, added);
    }
    for (const k of Object.keys(now)) if (!(k in old)) added.add(k);
}

/** Compare two replays call by call; prints one line per call. */
function compare(beforeFile, afterFile) {
    const [a, b] = [beforeFile, afterFile].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
    const write = /^(POST|PUT|DELETE)$|updateObservationWithCount/;
    let differing = 0;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const x = a[i];
        const y = b[i];
        if (!x || !y) { console.log(`DIFF call ${i + 1}: only in ${x ? 'before' : 'after'}`); differing += 1; continue; }
        const out = [];
        const added = new Set();
        const shape = (p) => p.replace(/\/\d+(?=\/|$)/g, '/#');
        if (x.method !== y.method || shape(x.path) !== shape(y.path)) out.push(`a different call: ${y.method} ${y.path}`);
        if (x.status !== y.status) out.push(`status ${x.status} -> ${y.status}`);
        if (write.test(x.method) || write.test(x.path) || /\/\d+$/.test(x.path) && x.path !== y.path) {
            const objects = (v) => Array.isArray(v) && v.length > 0 && v.every((o) => o && typeof o === 'object');
            if (objects(x.body) && objects(y.body)) {
                // The rows the replay made: the same number, each with every field it had.
                if (x.body.length !== y.body.length) out.push(`${x.body.length} item(s) -> ${y.body.length}`);
                x.body.forEach((o, i) => {
                    for (const k of Object.keys(o)) if (y.body[i] && !(k in y.body[i])) out.push(`[${i}].${k}: field gone`);
                    for (const k of Object.keys(y.body[i] ?? {})) if (!(k in o)) added.add(k);
                });
            } else if (x.body === null || typeof x.body !== 'object' || Array.isArray(x.body)) {
                // A bare count, such as an update's [1], is compared as it is.
                if (JSON.stringify(x.body) !== JSON.stringify(y.body)) out.push(`response ${JSON.stringify(x.body).slice(0, 80)} -> ${JSON.stringify(y.body).slice(0, 80)}`);
            } else if (y.body === null || typeof y.body !== 'object') out.push(`response was an object, now ${JSON.stringify(y.body).slice(0, 80)}`);
            else {
                for (const k of Object.keys(x.body)) if (!(k in y.body)) out.push(`.${k}: field gone`);
                for (const k of Object.keys(y.body)) if (!(k in x.body)) added.add(k);
            }
        } else diff(x.body, y.body, '', out, added);
        const more = Array.isArray(x.body) && Array.isArray(y.body) && y.body.length > x.body.length ? ` (${y.body.length - x.body.length} more items)` : '';
        console.log(`${out.length ? 'DIFF' : 'same'} ${x.method} ${x.path}${more}${added.size ? ` [new fields: ${[...added].join(', ')}]` : ''}`);
        for (const line of out.slice(0, 6)) console.log(`     ${line}`);
        if (out.length > 6) console.log(`     ... ${out.length - 6} more`);
        if (out.length) differing += 1;
    }
    console.log(`${Math.max(a.length, b.length)} calls, ${differing} differ`);
    return differing ? 1 : 0;
}

if (require.main === module) {
    const [command, ...args] = process.argv.slice(2);
    const run = command === 'replay' && args.length === 3 ? replay(...args)
        : command === 'compare' && args.length === 2 ? Promise.resolve(compare(...args))
            : Promise.reject(new Error('usage: replay <baseUrl> <plan.json> <out.json> | compare <before.json> <after.json>'));
    run.then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 2; });
}

module.exports = { diff, compare };
