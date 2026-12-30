/**
 * When MARP's own file server is used (MARP#40).
 *
 * **It stands in whenever there is no other.** As soon as an administrator uses another, or one
 * is named in .env, it hands its files over and stops. When the last other one is emptied, the
 * files come back to it. An administrator may also choose to use it beside others.
 *
 * Where it cannot run, MARP keeps files in folders, as it did before there were file servers.
 *
 * @module service/file-servers/standby
 */

'use strict';

const builtIn = require('./built-in');
const fileServer = require('../file-server.service');
const { GROUPS } = require('./groups');
const repository = () => require('../../repository/file-server.repository');

const others = (servers) => [...servers.values()].filter((s) => s.state === 'used' && !s.built_in && !s.emptied);
const isIn = (group, id) => group.explicit && group.members.some((m) => m.server.id === id && m.task !== 'leave');

/** Give it every group that nobody else is keeping, and say it is in use. */
async function bring() {
    const row = await repository().builtInRow(true);
    if (!await builtIn.start()) return null;
    if (row.state !== 'used') await repository().update(row.id, { state: 'used' });
    const { groups } = await fileServer.ready(true);
    for (const group of groups.values()) {
        if (isIn(group, row.id)) continue;
        const kept = group.explicit ? group.members.filter((m) => m.server.id !== row.id) : [];
        if (kept.some((m) => m.task !== 'leave')) continue;
        await repository().arrange(group.name, group.mode, [...kept.map((m) => ({ id: m.server.id, task: m.task, task_at: m.taskAt, task_done: m.taskDone })), { id: row.id }], null);
    }
    await fileServer.ready(true);
    return row.id;
}

/** Take it off every group, its files going to the others. Stop it once it has nothing left. */
async function relieve(row, them) {
    if (!row.chosen) {
        const { groups } = await fileServer.ready();
        for (const group of groups.values()) {
            if (!isIn(group, row.id)) continue;
            const rest = group.members.filter((m) => m.server.id !== row.id && m.task !== 'leave' && !m.server.emptied).map((m) => m.server.id);
            await require('./joining.service').arrange(group.name, { mode: group.mode, servers: rest.length ? rest : them.map((s) => s.id) }, null);
        }
    }
    const { groups } = await fileServer.ready(true);
    if ([...groups.values()].some((g) => g.explicit && g.members.some((m) => m.server.id === row.id))) { builtIn.start().catch(() => {}); return; }
    await repository().update(row.id, { state: 'waiting', chosen: false });
    await builtIn.stop();
    await fileServer.ready(true);
}

let settling = null;
/** Put it to use or relieve it, as things are now. */
function settle() {
    settling ??= (async () => {
        if (!builtIn.program().file) return;
        const { servers } = await fileServer.ready(true);
        const row = await repository().builtInRow(true);
        if (!row) return;                                    // the migration has not run
        const them = others(servers);
        if (them.length) { if (row.state === 'used') await relieve(row, them); return; }
        const { groups } = await fileServer.ready();
        const settled = row.state === 'used' && builtIn.status().state === 'running' && Object.keys(GROUPS).every((g) => isIn(groups.get(g), row.id));
        if (!settled) await bring();
    })().finally(() => { settling = null; builtIn.expect(false); });
    return settling;
}

module.exports = { settle, bring };
