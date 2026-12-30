/**
 * The species picker's rules (#418): how a species list becomes the old program's tabs and
 * tiles. Ported from VIDEO_PROCESSING_GUI's Functions.cs and SpeciesCatalog.cs so the layout a
 * biologist knows comes out the same from the same `gui_*` columns.
 *
 * Loaded by the page as a plain script and by its test through `require`.
 */
(function (root) {
    'use strict';

    /* Home's four sub-tabs, always there, in this order (Functions.cs getDefaultHomeTabItems). */
    const HOME_SUBTABS = Object.freeze(['North', 'South', 'East', 'West']);
    const PLACEMENT_FIELDS = ['gui_maintab', 'gui_subtab', 'gui_main_tab_order', 'gui_sub_tab_order', 'gui_item_order'];
    const VIDEO_QUALITY = ['TYPE 1', 'TYPE 2', 'TYPE 3', 'TYPE 4'];

    const text = (v) => (v == null ? '' : String(v).trim());
    const number = (v) => { const n = Number(text(v)); return text(v) !== '' && Number.isFinite(n) ? n : Infinity; };

    function displayName(entry) {
        return text(entry.gui_display_name) || text(entry.comname);
    }

    /**
     * Where one entry goes. An underscore in a placement field holds one value per place, so
     * "Rockfish_Rockfish" with item order "3_17" is two tiles (breakIntoMultipleFields): the
     * count comes from the main tab, and a field without underscores is the same for each.
     */
    function placements(entry) {
        const tab = text(entry.gui_maintab);
        if (!tab) return [];
        const count = tab.split('_').length;
        const out = [];
        for (let i = 0; i < count; i += 1) {
            const at = {};
            for (const field of PLACEMENT_FIELDS) {
                const value = text(entry[field]);
                const parts = value.split('_');
                at[field] = parts.length > 1 ? text(parts[i]) : value;
            }
            out.push({ tab: at.gui_maintab, sub: at.gui_subtab, tabOrder: number(at.gui_main_tab_order), subOrder: number(at.gui_sub_tab_order), order: number(at.gui_item_order) });
        }
        return out;
    }

    /**
     * Where one entry sits on Home: "3_x_7" is 3rd on North, not on South, 7th on East; a
     * single number is North. A fifth value and on go to West, as the old program did.
     */
    function homePlacements(entry) {
        const value = text(entry.gui_home_order);
        if (!value) return [];
        return value.split('_').map((part, i) => ({ part: text(part), i }))
            .filter(({ part }) => part && part.toLowerCase() !== 'x')
            .map(({ part, i }) => ({ sub: HOME_SUBTABS[Math.min(i, 3)], order: number(part) }));
    }

    /**
     * The part of a list a session type shows (SpeciesCatalog.forSessionType, #228): Patch
     * Cover is the Patch tab, Video Quality is TYPE 1 to 4, Habitat is the rest of that list.
     */
    function forSessionType(type, entries) {
        const isPatch = (e) => text(e.gui_maintab).toLowerCase() === 'patch';
        const isQuality = (e) => VIDEO_QUALITY.includes(text(e.comname).toUpperCase());
        const active = (entries || []).filter((e) => e.is_active !== false);
        if (type === 'PatchCover') return active.filter(isPatch);
        if (type === 'VideoQuality') return active.filter(isQuality);
        if (type === 'Habitat') return active.filter((e) => !isPatch(e) && !isQuality(e));
        return active;
    }

    const byOrder = (a, b) => (a.order - b.order) || a.name.localeCompare(b.name);

    /**
     * The tabs: Home first with its four sub-tabs, then each main tab by its order, each
     * sub-tab by its order, each tile by its order. A list with no layout at all is one tab of
     * every species by name, so the Hawaii, BVI and Rugosity lists still work.
     */
    function buildTabs(entries) {
        const list = entries || [];
        const tabs = new Map();
        const home = new Map(HOME_SUBTABS.map((name, i) => [name, { name, order: i, items: [] }]));
        let placed = 0;
        for (const entry of list) {
            const tile = { entry, name: displayName(entry) };
            for (const at of homePlacements(entry)) {
                const sub = home.get(at.sub);
                if (!sub.items.some((t) => t.entry.id === entry.id)) { sub.items.push({ ...tile, order: at.order }); placed += 1; }
            }
            for (const at of placements(entry)) {
                if (!tabs.has(at.tab)) tabs.set(at.tab, { name: at.tab, order: at.tabOrder, subs: new Map() });
                const tab = tabs.get(at.tab);
                tab.order = Math.min(tab.order, at.tabOrder);
                const subName = at.sub || at.tab;
                if (!tab.subs.has(subName)) tab.subs.set(subName, { name: subName, order: at.subOrder, items: [] });
                const sub = tab.subs.get(subName);
                sub.order = Math.min(sub.order, at.subOrder);
                if (!sub.items.some((t) => t.entry.id === entry.id)) { sub.items.push({ ...tile, order: at.order }); placed += 1; }
            }
        }
        if (!placed) {
            const items = list.map((entry) => ({ entry, name: displayName(entry), order: Infinity })).sort(byOrder);
            return [{ name: 'All', subs: [{ name: 'All', items }] }];
        }
        const out = [];
        if ([...home.values()].some((s) => s.items.length)) {
            out.push({ name: 'Home', subs: [...home.values()].map((s) => ({ name: s.name, items: s.items.sort(byOrder) })) });
        }
        const rest = [...tabs.values()].sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));
        for (const tab of rest) {
            out.push({
                name: tab.name,
                subs: [...tab.subs.values()].sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name))
                    .map((s) => ({ name: s.name, items: s.items.sort(byOrder) })),
            });
        }
        return out;
    }

    /* Every species on the list whose name, scientific name or tax serial holds the text. */
    function search(entries, query, limit = 60) {
        const q = text(query).toLowerCase();
        if (!q) return [];
        return (entries || [])
            .filter((e) => [displayName(e), e.comname, e.species, e.taxserial].some((v) => text(v).toLowerCase().includes(q)))
            .map((entry) => ({ entry, name: displayName(entry), order: Infinity }))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, limit);
    }

    /* The picture a tile shows: the species' default, or none. */
    /*
     * MARP's own drawings for the items that are events, not animals or ground -- a pull, a stop,
     * off bottom, off transect -- which no photograph shows (Isaac, 2026-12-29). Used where the
     * item has no picture of its own; an uploaded picture always wins.
     */
    const DRAWN = [
        [/^pull$/i, 'pull'], [/^stop$/i, 'stop'], [/off[\s-]*bottom/i, 'off-bottom'], [/off[\s-]*transect/i, 'off-transect'],
        [/^highlight$/i, 'highlight'], [/^unknown$/i, 'unknown'], [/^ledge$/i, 'ledge'], [/^gravel$/i, 'gravel'],
        [/bottom impact/i, 'bottom-impact'], [/^(other|unidentified)$/i, 'other'],
        // The 60-second substrate classes with no picture uploaded (10-14 of Substrate_60Seconds).
        [/(^|-)algal$/i, 'algal'], [/coral[\s-]*reef/i, 'coral-reef'], [/coral[\s-]*rubble/i, 'coral-rubble'],
        [/shell[\s-]*hash/i, 'shell-hash'], [/shell[\s-]*rubble/i, 'shell-rubble'],
    ];
    function drawnPicture(entry) {
        const name = text(entry && entry.comname).trim();
        const hit = DRAWN.find(([re]) => re.test(name));
        return hit ? `/apps/dashboard/annotate-icons/${hit[1]}.svg` : null;
    }

    function pictureOf(entry) {
        const pictures = (entry && entry.pictures) || [];
        const picture = pictures.find((p) => p.is_default) || pictures[0];
        // The tile size, compressed: a tab of them loads quickly (Isaac, 2026-12-30). `?v=2`: the
        // pictures were re-stored from seed-data that day, and browsers keep old ones for a year.
        return picture ? `/api/v2/species/pictures/${picture.id}/tile?v=2` : drawnPicture(entry);
    }

    /* A clock reading as the picker shows it: the time of day, to the second. */
    function clockOf(reading) {
        const m = /(\d{2}:\d{2}:\d{2})/.exec(text(reading));
        return m ? m[1] : '';
    }

    /* ---------------------------------------------------------------- layout editing (#418) */

    /* Every place an entry has: its tabs, and Home's sub-tabs as the tab "Home". */
    function placesOf(entry) {
        return [
            ...homePlacements(entry).map((p) => ({ tab: 'Home', sub: p.sub, order: p.order })),
            ...placements(entry).map((p) => ({ tab: p.tab, sub: p.sub || p.tab, order: p.order })),
        ];
    }

    /* The order of each tab and each tab's sub-tabs in a list, as its entries hold them. */
    function ordersOf(entries) {
        const tabs = new Map();
        const subs = new Map();
        for (const e of entries || []) {
            for (const p of placements(e)) {
                if (Number.isFinite(p.tabOrder)) tabs.set(p.tab, Math.min(tabs.get(p.tab) ?? Infinity, p.tabOrder));
                const key = `${p.tab}\u0000${p.sub || p.tab}`;
                if (Number.isFinite(p.subOrder)) subs.set(key, Math.min(subs.get(key) ?? Infinity, p.subOrder));
            }
        }
        const maxTab = Math.max(0, ...[...tabs.values()].filter(Number.isFinite));
        return {
            tab: (name) => (tabs.has(name) ? tabs.get(name) : maxTab + 1),
            sub: (tab, sub) => { const k = `${tab}\u0000${sub}`; return subs.has(k) ? subs.get(k) : 1; },
        };
    }

    const num = (n) => (Number.isFinite(n) ? String(Math.round(n)) : '');

    /*
     * Places back into the old program's columns, the encoding placements() and homePlacements()
     * read: one underscore-joined value per tab placement, and Home as "3_x_7".
     */
    function encodePlaces(places, orders) {
        const home = (places || []).filter((p) => p.tab === 'Home');
        const rest = (places || []).filter((p) => p.tab !== 'Home');
        const homeSlots = HOME_SUBTABS.map((sub) => { const p = home.find((h) => h.sub === sub); return p ? num(p.order) || '1' : 'x'; });
        while (homeSlots.length && homeSlots[homeSlots.length - 1] === 'x') homeSlots.pop();
        const join = (f) => (rest.length ? rest.map(f).join('_') : null);
        return {
            gui_home_order: homeSlots.length ? homeSlots.join('_') : null,
            gui_maintab: join((p) => p.tab),
            gui_subtab: join((p) => p.sub || p.tab),
            gui_main_tab_order: join((p) => num(orders.tab(p.tab))),
            gui_sub_tab_order: join((p) => num(orders.sub(p.tab, p.sub || p.tab))),
            gui_item_order: join((p) => num(p.order)),
        };
    }

    /*
     * A person's own layout over the default: `tiles` holds, per species id, its `places`, its
     * shown `name` and its `picture`. Entries come back with their gui_* columns rewritten, so
     * buildTabs draws the person's layout from the same code as the default.
     */
    function applyLayout(entries, tiles) {
        const list = entries || [];
        if (!tiles || !Object.keys(tiles).length) return list;
        const orders = ordersOf(list);
        return list.map((entry) => {
            const t = tiles[entry.id];
            if (!t) return entry;
            const out = { ...entry };
            if (Array.isArray(t.places)) Object.assign(out, encodePlaces(t.places, orders));
            if (typeof t.name === 'string' && t.name.trim()) out.gui_display_name = t.name.trim();
            if (t.picture != null && Array.isArray(entry.pictures)) {
                out.pictures = entry.pictures.map((p) => ({ ...p, is_default: p.id === t.picture }));
            }
            return out;
        });
    }

    /* Move one entry's place within a sub-tab to a new position, renumbering that sub-tab 1..n. */
    function reorder(entries, tiles, tab, sub, fromId, toId) {
        const shown = buildTabs(applyLayout(entries, tiles));
        const t = shown.find((x) => x.name === tab);
        const s = t && t.subs.find((x) => x.name === sub);
        if (!s) return tiles;
        const ids = s.items.map((i) => i.entry.id);
        const from = ids.indexOf(fromId);
        if (from < 0) return tiles;
        ids.splice(from, 1);
        const to = toId == null ? ids.length : Math.max(0, ids.indexOf(toId));
        ids.splice(to, 0, fromId);
        const next = { ...(tiles || {}) };
        const byId = new Map(applyLayout(entries, tiles).map((e) => [e.id, e]));
        ids.forEach((id, i) => {
            const places = placesOf(byId.get(id)).map((p) => (p.tab === tab && p.sub === sub ? { ...p, order: i + 1 } : p));
            next[id] = { ...(next[id] || {}), places };
        });
        return next;
    }

    const api = {
        HOME_SUBTABS, displayName, placements, homePlacements, forSessionType, buildTabs, search, pictureOf, clockOf,
        placesOf, ordersOf, encodePlaces, applyLayout, reorder,
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotatePicker = api;
}(typeof self !== 'undefined' ? self : this));
