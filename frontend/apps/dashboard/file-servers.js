/**
 * The admin page's File servers section (MARP#40): the servers that have joined, what each is
 * doing, which files are kept where, and where they are backed up.
 *
 * Every change is answered with how everything is afterwards, and the page draws that.
 */

'use strict';

window.MarpFileServers = (() => {
    const EVERY_MS = 10000;
    const byId = (id) => document.getElementById(id);
    let tools;                        // formatBytes, readErrorMessage, onRefresh
    let now = null;                   // the last answer
    const open = new Set();           // servers whose settings are showing
    let drafts = {};                  // group -> { mode, servers }, changed and not saved yet

    /** An element, its attributes and what is in it. Text is only ever text. */
    function el(tag, attributes = {}, ...inside) {
        const node = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) {
            if (value === null || value === undefined || value === false) continue;
            if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
            else if (name === 'state') node.dataset.state = value;
            else node.setAttribute(name, value === true ? '' : value);
        }
        node.append(...inside.filter((x) => x !== null && x !== undefined));
        return node;
    }
    const icon = (name) => el('i', { class: `bi bi-${name}`, 'aria-hidden': 'true' });
    const button = (label, picture, title, onclick, look = 'btn-outline-secondary') => el('button', { type: 'button', class: `btn ${look} btn-sm`, title, onclick }, icon(picture), ` ${label}`);
    const badge = (text, state, title) => el('span', { class: 'badge storage-badge', state, title }, text);
    const stat = (label, picture, title, value) => el('div', { title }, el('div', { class: 'storage-label' }, icon(picture), ` ${label}`), el('div', { class: 'storage-value' }, value ?? '—'));

    function ago(time) {
        if (!time) return '—';
        const seconds = Math.max(0, Math.round((Date.now() - new Date(time)) / 1000));
        if (seconds < 90) return `${seconds} s ago`;
        if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
        return new Date(time).toLocaleString();
    }

    /* ---------------------------------------------------------------- asking MARP */

    async function send(path, method = 'GET', body = undefined) {
        const response = await fetch(`/api/v2/admin/file-servers${path}`, {
            method, credentials: 'same-origin', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
        if (!response.ok) await refused(response);
        now = await response.json();
        draw();
        return now;
    }
    /** What MARP said when it would not, with anything more it told. */
    async function refused(response) {
        const { error = {} } = await response.json().catch(() => ({}));
        throw Object.assign(new Error(error.message || `Request failed (${response.status}).`), { code: error.code, details: error.details });
    }
    function say(where, message) { byId(where).hidden = !message; byId(where).textContent = message || ''; }
    /** Does something, and says so beside it when it could not. */
    async function trying(work, where = 'fsError') {
        say(where, '');
        try { await work(); return true; } catch (error) { say(where, error.message); draw(); return false; }
    }

    /* ------------------------------------------------------------------ one server */

    function stateOf(s) {
        if (s.state === 'waiting') return ['Waiting', 'wait', 'It has joined. Nothing is stored on it until you use it'];
        if (s.state === 'standby') return ['Standby', '', 'Used when there is no other file server'];
        if (s.state === 'removed') return ['Removed', '', 'Nothing is stored on it, and it cannot join again'];
        const { update } = s;
        if (update && update.state === 'restarting' && Date.now() - new Date(s.lastSeenAt) < 60000) return ['Updating', 'wait', 'Changing to a newer version. It takes a few seconds'];
        if (!s.answering) return ['Not answering', 'bad', s.error || ''];
        if (s.storage && s.storage.state !== 'running') return ['Storage restarting', 'bad', ''];
        const total = s.disk?.totalBytes || 0;
        const left = total ? s.disk.freeBytes - s.disk.keepFreeBytes : Infinity;
        if (left <= 0) return ['Disk full', 'bad', 'It takes no more files until there is room'];
        if (left < Math.min(total / 50, 50 * 1024 ** 3)) return ['Disk nearly full', 'bad', `It takes ${tools.formatBytes(left)} more, and then no files`];
        if (update && update.state === 'failed') return ['Update failed', 'bad', `${update.reason}. It goes on with the version it had, and tries again by itself`];
        if (update && update.state === 'fetching') return ['Updating', 'wait', 'Getting a newer version from MARP. Files can be used all the while'];
        if (s.missed) return ['Catching up', 'wait', `${s.missed.toLocaleString()} files changed while it was away`];
        const tasks = now.groups.flatMap((g) => g.members.filter((m) => m.id === s.id && m.task).map((m) => m.task));
        if (tasks.includes('leave')) return ['Moving files off', 'wait', 'Each file goes once another server has it'];
        if (tasks.length) return ['Copying files', 'wait', 'Files can be used all the while'];
        if (!now.groups.some((g) => g.members.some((m) => m.id === s.id))) return ['Empty', '', 'No files are kept on it. It can be removed'];
        if (update && update.state === 'by hand' && update.behind) return ['Needs updating', 'wait', 'It does not update itself, because it was not started as a service'];
        return ['Running', 'good', ''];
    }

    function diskOf({ disk }) {
        if (!disk || !disk.totalBytes) return stat('Free disk', 'device-hdd', 'Free space on the disk the files are on');
        const used = 1 - disk.freeBytes / disk.totalBytes;
        const box = stat('Free disk', 'device-hdd', `It stops taking files when ${tools.formatBytes(disk.keepFreeBytes)} is left`, `${tools.formatBytes(disk.freeBytes)} of ${tools.formatBytes(disk.totalBytes)}`);
        const bar = el('div', { class: 'storage-bar', role: 'progressbar', 'aria-label': 'Disk used', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(used * 100) }, el('span'));
        bar.firstChild.style.width = `${used * 100}%`;
        box.append(bar);
        return box;
    }

    function phoneSwitch(id, on, title, change) {
        const input = el('input', { class: 'form-check-input', type: 'checkbox', role: 'switch', id, checked: on, onchange: () => change(input.checked) });
        return el('div', { class: 'form-check form-switch mb-0', title }, input, el('label', { class: 'form-check-label small', for: id }, 'Phones home'));
    }

    function serverBox(s) {
        const [label, state, why] = stateOf(s);
        const path = `/${s.id}`;
        const act = (what) => () => trying(() => send(`${path}/${what}`, 'POST'));
        const others = now.servers.filter((o) => o.state === 'used' && o.id !== s.id);
        const member = now.groups.some((g) => g.members.some((m) => m.id === s.id && m.task !== 'leave'));
        const actions = el('div', { class: 'fs-actions' });
        if (s.state === 'standby') actions.append(button('Use', 'check-lg', 'Keep files here too, beside the others', act('use')));
        if (s.state === 'waiting') actions.append(button('Use', 'check-lg', 'Start keeping files on it', act('use'), 'btn-primary'), button('Remove', 'x-lg', 'It should not be here', act('remove')));
        if (s.state === 'removed') actions.append(button('Allow', 'arrow-counterclockwise', 'Let it wait to be used again', act('allow')));
        if (s.state === 'used') {
            if (member && (others.length || (!s.builtIn && now.servers.some((o) => o.builtIn)))) actions.append(button('Empty', 'box-arrow-right', 'Move its files to the other servers, so that it can be taken away', () => { if (window.confirm(others.length ? `Move every file from ${s.name} to the other file servers?` : `Move every file from ${s.name} to MARP itself?`)) act('empty')(); }));
            if (!member && !s.fromEnv && !s.builtIn) actions.append(button('Remove', 'x-lg', 'Stop using it', act('remove')));
            if (!s.builtIn) actions.append(button('Settings', 'gear', 'Its name, addresses and other MARPs', () => { if (!open.delete(s.id)) open.add(s.id); draw(); }));
        }
        const box = el('div', { class: 'fs-server', state: s.state },
            el('div', { class: 'fs-head' }, icon(s.builtIn ? 'pc-display' : 'server'), el('span', { class: 'fs-name' }, s.name), badge(label, state, why), actions),
            el('div', { class: 'storage-stats' },
                stat('Address', 'link-45deg', s.builtIn ? 'It runs on the same computer as MARP, and only MARP can reach it' : s.fromEnv ? 'Set in MARP\'s .env file' : 'Where MARP reaches it', s.address),
                diskOf(s),
                s.state === 'used' ? stat('Files here', 'files', 'What this MARP keeps on it', s.files === null ? '—' : `${s.files.toLocaleString()} · ${tools.formatBytes(s.bytes)}`) : null,
                stat('Phoned home', 'telephone-inbound', 'The last time it reported to this MARP', ago(s.lastSeenAt)),
                stat('Version', 'tag', s.startedAt ? `Running since ${new Date(s.startedAt).toLocaleString()}` : 'The file server\'s version', s.released ? `${s.version} · ${new Date(s.released).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : s.version)));
        if (s.state === 'used' && open.has(s.id)) box.append(settingsOf(s, path));
        return box;
    }

    /** Whether this browser can get files from an address. Only a browser can tell. */
    async function reaches(publicUrl) {
        const answers = await fetch(`${publicUrl.replace(/\/$/, '')}/healthz`, { mode: 'no-cors', cache: 'no-store' }).then(() => true, () => false);
        if (!answers) throw new Error(`This browser could not reach ${publicUrl}, so files still go through MARP.`);
    }

    function settingsOf(s, path) {
        const field = (id, label, title, value, more = {}) => {
            const input = el('input', { class: 'form-control', id: `fs${id}${s.id}`, value: value || '', ...more });
            return [input, el('div', { class: 'col-12 col-md-3' }, el('label', { class: 'form-label', for: input.id, title }, label, ' ', icon('info-circle')), input)];
        };
        const [name, nameBox] = field('Name', 'Name', 'What it is called here', s.name, { maxlength: 100 });
        const [address, addressBox] = field('Address', 'Address for MARP', s.fromEnv ? 'Set in MARP\'s .env file' : 'Empty is wherever it phones from', s.fromEnv || s.addressIsSet ? s.address : '', { placeholder: s.address, disabled: s.fromEnv });
        const [direct, directBox] = field('Direct', 'Address for browsers', 'Empty sends files through MARP. With an address, browsers get them from the file server itself', s.publicUrl, { type: 'url', placeholder: 'Through MARP' });
        const save = async () => {
            const wanted = { name: name.value.trim(), publicUrl: direct.value.trim() || null };
            if (!s.fromEnv && address.value.trim() !== (s.addressIsSet ? s.address : '')) wanted.address = address.value.trim() || null;
            if (wanted.publicUrl && wanted.publicUrl !== s.publicUrl) await reaches(wanted.publicUrl);
            open.delete(s.id);
            await send(path, 'PUT', wanted);
        };
        const form = el('form', { class: 'row g-3 align-items-end', onsubmit: (event) => { event.preventDefault(); trying(save); } }, nameBox, addressBox, directBox,
            el('div', { class: 'col-12 col-md-3' }, el('button', { class: 'btn btn-primary w-100', type: 'submit' }, 'Save')));
        const more = el('div', { class: 'fs-more' }, form);

        const marps = el('div', { class: 'mt-3' }, el('div', { class: 'storage-label', title: 'Each keeps its own files on it, and none can see another\'s' }, icon('diagram-2'), ' MARPs it works for'));
        const line = (what, state, detail, ...rest) => el('div', { class: 'fs-marp' }, el('span', { class: 'fs-name' }, what), badge(state, state === 'joined' ? 'good' : 'wait', detail), ...rest);
        marps.append(line('This MARP', s.phoneHome === false ? 'not phoning' : 'joined', '', s.phoneHome === null ? null : phoneSwitch(`fsPhone${s.id}`, s.phoneHome, 'It reports here every few seconds. Without it, MARP asks it instead', (on) => trying(() => send(path, 'PUT', { phoneHome: on })))));
        for (const m of s.otherMarps) {
            marps.append(line(m.name ? `${m.name} · ${m.address}` : m.address, m.home.state, m.home.reason, el('span', { class: 'small' }, `${m.files.toLocaleString()} ${m.files === 1 ? 'file' : 'files'} · ${tools.formatBytes(m.bytes)}`),
                phoneSwitch(`fsPhone${s.id}-${m.id}`, m.phoneHome, 'It reports to that MARP every few seconds', (on) => trying(() => send(`${path}/marps/${m.id}`, 'PUT', { phoneHome: on }))),
                m.files ? null : button('Remove', 'x-lg', 'Stop working for that MARP', () => trying(() => send(`${path}/marps/${m.id}/remove`, 'POST')))));
        }
        if (s.manages) {
            const other = el('input', { class: 'form-control form-control-sm', style: 'max-width: 20rem', type: 'url', placeholder: 'https://…:3000', 'aria-label': 'Address of another MARP', title: 'The address and port of another MARP. Somebody there then has to use it', required: true });
            marps.append(el('form', { class: 'fs-marp', onsubmit: (event) => { event.preventDefault(); trying(() => send(`${path}/marps`, 'POST', { address: other.value.trim() })); } }, other, el('button', { class: 'btn btn-outline-secondary btn-sm', type: 'submit' }, icon('plus-lg'), ' Add a MARP')));
        }
        more.append(marps);
        return more;
    }

    /* ------------------------------------------------------------------------- backups */

    const DRIVES = { disk: 'device-hdd', removable: 'usb-drive', network: 'hdd-network', 'google drive': 'google' };
    const plural = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;
    const everyBackup = () => now.servers.filter((s) => s.state === 'used').flatMap((s) => s.backups.map((b) => ({ ...b, server: s })));

    function backupState(b) {
        if (b.restoring?.going) return ['Restoring', 'wait', `${b.restoring.done.toLocaleString()} of ${b.restoring.of.toLocaleString()} files`];
        if (b.state === 'unavailable') return ['Not connected', 'bad', `${b.reason}. It carries on when the drive is back`];
        if (b.state === 'full') return ['Full', 'bad', `${plural(b.waiting, 'file')} still to copy. It carries on when there is room`];
        if (b.state === 'starting') return ['Starting', 'wait', ''];
        if (b.damaged.length) return ['Damaged files', 'bad', `Damaged on the file server: ${b.damaged.slice(0, 5).join(', ')}`];
        if (b.missing) return [`${b.missing.toLocaleString()} missing`, 'bad', `${plural(b.missing, 'file')} here ${b.missing === 1 ? 'is' : 'are'} not on the file server any more`];
        if (b.failed.files) return ['Some not copied', 'bad', `${plural(b.failed.files, 'file')}. ${b.failed.reason}`];
        if (!b.kinds.length) return ['Nothing chosen', '', 'Choose files for it below'];
        if (b.waiting) return ['Backing up', 'wait', `${plural(b.waiting, 'file')} to go`];
        return ['Up to date', 'good', ''];
    }

    function backupSpace(b) {
        const google = b.kind === 'google drive';
        const box = stat(google ? 'Free on this computer' : 'Free on the drive', DRIVES[b.kind] || 'device-hdd', google ? 'Google Drive does not say how much is left in your account. Files wait on this computer\'s disk until they are sent' : 'It stops when the drive is full, and carries on when there is room', b.totalBytes ? `${tools.formatBytes(b.freeBytes)} of ${tools.formatBytes(b.totalBytes)}` : null);
        if (!b.totalBytes) return box;
        const used = 100 * (1 - b.freeBytes / b.totalBytes);
        const bar = el('div', { class: 'storage-bar', role: 'progressbar', 'aria-label': 'Drive used', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(used) }, el('span'));
        bar.firstChild.style.width = `${used}%`;
        box.append(bar);
        return box;
    }

    function backupBox(b) {
        const [label, state, why] = backupState(b);
        const path = `/${b.server.id}/backups/${b.id}`;
        const act = (what) => () => trying(() => send(`${path}/${what}`, 'POST'), 'fsBackupError');
        const actions = el('div', { class: 'fs-actions' });
        if ((b.missing || b.damaged.length) && !b.restoring?.going && ['running', 'full'].includes(b.state)) actions.append(button('Restore', 'arrow-counterclockwise', 'Put them back on the file server. A good file there is never replaced', act('restore'), 'btn-primary'));
        if (b.server.choosesBackups) actions.append(button('Stop', 'x-lg', 'Stop backing up here. What is there stays there', () => { if (window.confirm(`Stop backing up to ${b.name}? What is there stays there.`)) act('remove')(); }));
        const restored = b.restoring && !b.restoring.going ? stat('Restored', 'arrow-counterclockwise', b.restoring.reason || 'The last time', `${b.restoring.done.toLocaleString()}${b.restoring.failed ? ` · ${b.restoring.failed.toLocaleString()} failed` : ''}`) : null;
        return el('div', { class: 'fs-server' },
            el('div', { class: 'fs-head' }, icon(DRIVES[b.kind] || 'device-hdd'), el('span', { class: 'fs-name' }, b.name), badge(label, state, why), b.sameDisk ? badge('Same disk', 'wait', 'It is on the same disk as the files, so both would be lost together') : null, actions),
            el('div', { class: 'storage-stats' },
                stat('Folder', 'folder', now.servers.length > 1 ? `On ${b.server.name}` : 'On the file server\'s computer', b.folder),
                backupSpace(b),
                stat('Backed up', 'files', 'This MARP\'s files there', `${b.files.toLocaleString()} · ${tools.formatBytes(b.bytes)}`),
                stat('Still to copy', 'hourglass-split', 'They are copied in the background', b.waiting.toLocaleString()),
                restored));
    }

    function drawBackups(used) {
        const all = everyBackup();
        const can = used.filter((s) => s.choosesBackups);
        byId('fsBackups').hidden = !can.length && !all.length;
        const add = byId('fsBackupAdd');
        add.hidden = !can.length;
        add.onclick = () => picker.open(can);
        byId('fsBackupList').replaceChildren(...all.map(backupBox));
        const states = all.map((b) => backupState(b)[1]);
        const badgeFor = byId('fsBackupState');
        const [text, state] = !all.length ? ['None', 'bad'] : states.includes('bad') ? ['Needs attention', 'bad'] : states.includes('wait') ? ['Backing up', 'wait'] : states.includes('good') ? ['Up to date', 'good'] : ['Nothing chosen', ''];
        badgeFor.textContent = text; badgeFor.dataset.state = state;
    }

    /** Choosing a folder on a file server's computer. */
    const picker = (() => {
        let server = null;
        let at = null;                   // the folder being looked at, or null for the drives
        const dialog = () => window.bootstrap.Modal.getOrCreateInstance(byId('fsPicker'));

        async function ask(path = '', options = {}) {
            const response = await fetch(`/api/v2/admin/file-servers/${server.id}/folders${path}`, { credentials: 'same-origin', ...options });
            if (!response.ok) await refused(response);
            return response.json();
        }
        const busyWhile = async (work) => {
            byId('fsPicker').setAttribute('aria-busy', 'true');
            for (const id of ['fsPickUse', 'fsPickNew']) byId(id).disabled = true;
            try { return await trying(work, 'fsPickError'); } finally { byId('fsPicker').removeAttribute('aria-busy'); buttons(); }
        };
        const buttons = () => { for (const id of ['fsPickUse', 'fsPickNew']) byId(id).disabled = !at; };
        const row = (picture, name, more, onclick, title) => el('button', { type: 'button', class: 'fs-folder', onclick, disabled: !onclick, title }, icon(picture), el('span', { class: 'fs-name' }, name), el('span', { class: 'fs-folder-more' }, more || ''));

        function show(answer) {
            byId('fsPickFound').hidden = true;
            byId('fsPickMake').hidden = true;
            const list = byId('fsPickList');
            if (answer.drives) {
                at = null;
                byId('fsPickAt').textContent = `Drives on ${server.name}`;
                byId('fsPickFree').textContent = '';
                list.replaceChildren(...answer.drives.map((d) => row(DRIVES[d.kind] || 'device-hdd', d.name ? `${d.name} (${d.path.replace(/\\$/, '')})` : d.path.replace(/\\$/, '') || d.path,
                    d.totalBytes ? `${tools.formatBytes(d.freeBytes)} free` : 'Not connected', d.totalBytes ? () => go(d.path) : null,
                    d.kind === 'google drive' ? 'Google Drive says how much is free on this computer, not in your account' : '')));
            } else {
                at = answer;
                byId('fsPickAt').textContent = answer.folder;
                byId('fsPickFree').textContent = answer.freeBytes === null ? '' : `${tools.formatBytes(answer.freeBytes)} free`;
                list.replaceChildren(row('arrow-90deg-up', answer.up ? 'Up' : 'Drives', '', () => go(answer.up)), ...answer.folders.map((f) => row('folder', f.name, '', () => go(f.folder))));
            }
            list.scrollTop = 0;
            buttons();
        }
        const go = (folder) => busyWhile(async () => show(await ask(folder ? `?in=${encodeURIComponent(folder)}` : '')));

        /** @param {string|null} [carryOn] an earlier backup to carry on with, or null to begin another. */
        const use = (carryOn) => busyWhile(async () => {
            try {
                await send(`/${server.id}/backups`, 'POST', { folder: at.folder, ...(carryOn === undefined ? {} : { carryOn }) });
                dialog().hide();
            } catch (error) {
                if (error.code !== 'BACKUP_FOUND') throw error;
                const found = byId('fsPickFound');
                found.hidden = false;
                found.replaceChildren(el('div', { class: 'storage-label', title: 'Carry on with it when this file server was set up again, and its files can then be restored. Do not when another file server still uses it' }, icon('info-circle'), ' There is a backup here already'),
                    ...(error.details || []).map((f) => el('div', { class: 'fs-marp' }, el('span', { class: 'fs-name' }, f.dir), el('span', { class: 'small' }, f.lastBackedUpAt ? `Last used ${new Date(f.lastBackedUpAt).toLocaleString()}` : ''), button('Carry on with it', 'check-lg', 'It becomes this file server\'s', () => use(f.dir)))),
                    button('Start a new one', 'plus-lg', 'Beside it. What is there is not touched', () => use(null)));
            }
        });

        function open(servers) {
            server = servers[0];
            say('fsPickError', '');
            const choose = byId('fsPickServer');
            choose.hidden = servers.length < 2;
            choose.replaceChildren(...servers.map((s) => el('option', { value: s.id }, s.name)));
            choose.onchange = () => { server = servers.find((s) => s.id === Number(choose.value)); go(null); };
            byId('fsPickList').replaceChildren();
            byId('fsPickUse').onclick = () => use();
            byId('fsPickNew').onclick = () => { byId('fsPickMake').hidden = false; byId('fsPickName').value = ''; byId('fsPickName').focus(); };
            byId('fsPickMake').onsubmit = (event) => { event.preventDefault(); const name = byId('fsPickName').value.trim(); busyWhile(async () => show(await ask('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ in: at.folder, name }) }))); };
            dialog().show();
            go(null);
        }
        return { open };
    })();

    /** One tick for each place the servers of a group back up to. */
    function backupTicks(g) {
        const keepers = g.members.filter((m) => m.task !== 'leave').map((m) => m.id);
        const ticks = everyBackup().filter((b) => keepers.includes(b.server.id)).map((b) => {
            const id = `fsBackup-${b.server.id}-${b.id}-${g.name}`;
            const input = el('input', { class: 'form-check-input', type: 'checkbox', id, checked: b.groups.includes(g.name), onchange: () => trying(() => send(`/${b.server.id}/backups/${b.id}`, 'PUT', { groups: input.checked ? [...b.groups, g.name] : b.groups.filter((n) => n !== g.name) }), 'fsGroupError') });
            return el('div', { class: 'form-check mb-0 text-nowrap', title: input.checked ? 'Untick to stop. What is there stays there' : g.limited ? 'These can be made again, so they need no backup' : 'Not backed up here' }, input, el('label', { class: 'form-check-label', for: id }, b.name));
        });
        return ticks.length ? ticks : [el('span', { class: 'storage-label', title: g.limited ? 'These can be made again, so they need no backup' : 'Add a place for backups above' }, 'Nowhere')];
    }

    /* ------------------------------------------------------------ where files are kept */

    const MODES = { spread: ['Spread', 'Each file is on one of them, so there is more room'], mirror: ['Mirror', 'Each file is on all of them, so they share the work and one can be away'] };
    const TASKS = { fill: 'copying', leave: 'moving off', thin: 'tidying' };

    function drawGroups(used) {
        byId('fileServerGroups').hidden = !used.length;
        byId('fsGroupHead').replaceChildren(el('th', {}, 'Files'), ...used.map((s) => el('th', {}, s.name)), el('th', {}, 'Kept as'), el('th', { title: 'Copies on other drives' }, 'Backed up to'), el('th'));
        byId('fsGroupRows').replaceChildren(...now.groups.map((g) => {
            const saved = { mode: g.mode, servers: g.members.filter((m) => m.task !== 'leave').map((m) => m.id) };
            const draft = drafts[g.name] || saved;
            const changed = draft.mode !== saved.mode || [...draft.servers].sort().join() !== [...saved.servers].sort().join();
            const edit = (more) => { drafts[g.name] = { ...draft, ...more }; draw(); };
            const boxes = used.map((s) => {
                const task = g.members.find((m) => m.id === s.id && m.task);
                return el('td', {}, el('input', { class: 'form-check-input', type: 'checkbox', checked: draft.servers.includes(s.id), 'aria-label': `${g.label} on ${s.name}`, onchange: (event) => edit({ servers: event.target.checked ? [...draft.servers, s.id] : draft.servers.filter((id) => id !== s.id) }) }),
                    task ? el('span', { class: 'small ms-2', title: `${task.done.toLocaleString()} files so far` }, TASKS[task.task]) : null);
            });
            const one = draft.servers.length < 2;
            const mode = el('select', { class: 'form-select form-select-sm', style: 'min-width: 7rem', 'aria-label': `How ${g.label} are kept`, title: one ? 'Choose two servers or more' : MODES[draft.mode][1], disabled: one && !changed, onchange: (event) => edit({ mode: event.target.value }) },
                ...Object.entries(MODES).map(([value, [text, why]]) => el('option', { value, title: why, selected: value === draft.mode }, text)));
            const save = () => trying(async () => { await send(`/groups/${g.name}`, 'PUT', draft); delete drafts[g.name]; draw(); }, 'fsGroupError');
            return el('tr', {}, el('td', { title: g.limited ? 'These have a size limit, set below. Spread, it is for all the servers together; mirrored, for each' : 'Kept for good' }, g.label, g.older ? el('span', { class: 'small ms-2', title: `${g.older.done.toLocaleString()} of ${g.older.of.toLocaleString()} files from before there was a file server. They can be used all the while` }, `sending ${Math.floor(100 * g.older.done / g.older.of)}%`) : null), ...boxes, el('td', {}, mode), el('td', {}, ...backupTicks(g)),
                el('td', { class: 'text-end text-nowrap' }, changed ? button('Save', 'check-lg', draft.servers.length ? 'Files move in the background, and can be used all the while' : 'Choose at least one', save, 'btn-primary') : null, changed ? el('button', { type: 'button', class: 'btn btn-outline-secondary btn-sm ms-1', title: 'Undo', 'aria-label': 'Undo', onclick: () => { delete drafts[g.name]; draw(); } }, icon('arrow-counterclockwise')) : null));
        }));
    }

    function draw() {
        if (!now) return;
        const used = now.servers.filter((s) => s.state === 'used');
        const waiting = now.servers.filter((s) => s.state === 'waiting').length;
        const down = used.filter((s) => !s.answering).length;
        const trouble = used.filter((s) => stateOf(s)[1] === 'bad').length;
        const all = byId('fsState');
        all.textContent = waiting ? `${waiting} waiting` : !used.length ? 'Not set up' : used.length === 1 && used[0].builtIn && !trouble ? 'On this MARP' : down ? `${down} of ${used.length} not answering` : trouble ? `${trouble} of ${used.length} need${trouble === 1 ? 's' : ''} attention` : used.length > 1 ? `${used.length} running` : 'Running';
        all.dataset.state = waiting ? 'wait' : !used.length ? '' : down || trouble ? 'bad' : 'good';
        all.title = used.length ? '' : 'MARP keeps files on its own disk';
        const order = { waiting: 0, used: 1, standby: 2, removed: 3 };
        byId('fsServers').replaceChildren(...[...now.servers].sort((a, b) => order[a.state] - order[b.state] || a.id - b.id).map(serverBox));
        drawBackups(used);
        drawGroups(used);
    }

    const busy = () => document.hidden || open.size || Object.keys(drafts).length;

    function start(given) {
        tools = given;
        byId('fsCommand').textContent = `npm run marps -- add ${window.location.origin}`;
        byId('fsConnect').addEventListener('click', () => { const how = byId('fsHow'); how.hidden = !how.hidden; byId('fsConnect').setAttribute('aria-expanded', String(!how.hidden)); });
        byId('fsCopy').addEventListener('click', () => navigator.clipboard?.writeText(byId('fsCommand').textContent));
        byId('fsRefresh').addEventListener('click', () => { drafts = {}; trying(() => send('')); tools.onRefresh(); });
        trying(() => send(''));
        // Not under somebody's hands.
        setInterval(() => { if (!busy()) send('').catch(() => {}); }, EVERY_MS);
    }

    return { start };
})();
