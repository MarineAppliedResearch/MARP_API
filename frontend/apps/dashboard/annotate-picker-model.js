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
    function pictureOf(entry) {
        const pictures = (entry && entry.pictures) || [];
        const picture = pictures.find((p) => p.is_default) || pictures[0];
        return picture ? `/api/v2/species/pictures/${picture.id}` : null;
    }

    /* A clock reading as the picker shows it: the time of day, to the second. */
    function clockOf(reading) {
        const m = /(\d{2}:\d{2}:\d{2})/.exec(text(reading));
        return m ? m[1] : '';
    }

    const api = { HOME_SUBTABS, displayName, placements, homePlacements, forSessionType, buildTabs, search, pictureOf, clockOf };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AnnotatePicker = api;
}(typeof self !== 'undefined' ? self : this));
