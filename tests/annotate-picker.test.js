/**
 * The species picker's rules (#418), in frontend/apps/dashboard/annotate-picker-model.js:
 * the old program's tabs and tiles from the same gui_* columns.
 */
const { placements, homePlacements, forSessionType, buildTabs, search, pictureOf, clockOf, displayName, placesOf, ordersOf, encodePlaces, applyLayout, reorder } = require('../frontend/apps/dashboard/annotate-picker-model');

const fish = (id, over) => ({ id, comname: `Fish ${id}`, is_active: true, pictures: [], ...over });

describe('Species picker (#418)', () => {
    it('places a species once per main tab its underscores name, as the old program did', () => {
        expect(placements(fish(1, { gui_maintab: 'Rockfish_Reef Fish', gui_subtab: 'Home_Lings', gui_main_tab_order: '2_3', gui_sub_tab_order: '1', gui_item_order: '5_7' })))
            .toEqual([
                { tab: 'Rockfish', sub: 'Home', tabOrder: 2, subOrder: 1, order: 5 },
                { tab: 'Reef Fish', sub: 'Lings', tabOrder: 3, subOrder: 1, order: 7 },
            ]);
        expect(placements(fish(2, {}))).toEqual([]);
    });

    it('reads Home orders as North, South, East, West, with x for none', () => {
        expect(homePlacements(fish(1, { gui_home_order: '3_x_7' }))).toEqual([{ sub: 'North', order: 3 }, { sub: 'East', order: 7 }]);
        expect(homePlacements(fish(1, { gui_home_order: '12' }))).toEqual([{ sub: 'North', order: 12 }]);
        expect(homePlacements(fish(1, { gui_home_order: null }))).toEqual([]);
    });

    it('builds Home first, then the main tabs, sub-tabs and tiles by their orders, numbers sorted as numbers', () => {
        const tabs = buildTabs([
            fish(1, { gui_home_order: '10', gui_maintab: 'Perch', gui_subtab: 'Home', gui_main_tab_order: '4', gui_item_order: '2' }),
            fish(2, { gui_home_order: '2', gui_maintab: 'Rockfish', gui_subtab: 'Home', gui_main_tab_order: '2', gui_item_order: '1' }),
            fish(3, { gui_maintab: 'Perch', gui_subtab: 'Home', gui_main_tab_order: '4', gui_item_order: '1' }),
            fish(4, { gui_display_name: 'Shown name' }),
        ]);
        expect(tabs.map((t) => t.name)).toEqual(['Home', 'Rockfish', 'Perch']);
        expect(tabs[0].subs.map((s) => s.name)).toEqual(['North', 'South', 'East', 'West']);
        // 2 before 10: the old program sorted these as text and put 10 first.
        expect(tabs[0].subs[0].items.map((t) => t.entry.id)).toEqual([2, 1]);
        expect(tabs[2].subs[0].items.map((t) => t.entry.id)).toEqual([3, 1]);
    });

    it('lays out a list with no tab layout as one tab of every species by name (Hawaii, BVI, Rugosity)', () => {
        const tabs = buildTabs([fish(1, { comname: 'Zebra' }), fish(2, { comname: 'Angel' })]);
        expect(tabs).toHaveLength(1);
        expect(tabs[0].subs[0].items.map((t) => t.name)).toEqual(['Angel', 'Zebra']);
    });

    it('splits the Habitat list as the old program does: Patch Cover, Video Quality and the rest (#228)', () => {
        const list = [
            fish(1, { comname: 'Sand', gui_maintab: 'HAB' }), fish(2, { comname: 'Club-Tipped Anemone', gui_maintab: 'Patch' }),
            fish(3, { comname: 'TYPE 2' }), fish(4, { comname: 'Gone', is_active: false }),
        ];
        expect(forSessionType('PatchCover', list).map((e) => e.id)).toEqual([2]);
        expect(forSessionType('VideoQuality', list).map((e) => e.id)).toEqual([3]);
        expect(forSessionType('Habitat', list).map((e) => e.id)).toEqual([1]);
        expect(forSessionType('Fish', list).map((e) => e.id)).toEqual([1, 2, 3]);
    });

    it('finds species by name, scientific name or tax serial', () => {
        const list = [fish(1, { comname: 'Canary Rockfish', species: 'Sebastes pinniger', taxserial: 166734 }), fish(2, { comname: 'Lingcod' })];
        expect(search(list, 'pinni').map((t) => t.entry.id)).toEqual([1]);
        expect(search(list, '16673').map((t) => t.entry.id)).toEqual([1]);
        expect(search(list, '')).toEqual([]);
    });

    it('shows the default picture, the display name, and the clock to the second', () => {
        expect(pictureOf(fish(1, { pictures: [{ id: 5 }, { id: 9, is_default: true }] }))).toBe('/api/v2/species/pictures/9/tile?v=2');
        expect(pictureOf(fish(1))).toBeNull();
        // The events no photograph shows get MARP's own drawing; an uploaded picture still wins.
        expect(pictureOf({ id: 2, comname: 'Pull' })).toBe('/apps/dashboard/annotate-icons/pull.svg');
        expect(pictureOf({ id: 2, comname: '15-Off-Transect' })).toBe('/apps/dashboard/annotate-icons/off-transect.svg');
        expect(pictureOf({ id: 2, comname: 'Stop', pictures: [{ id: 4 }] })).toBe('/api/v2/species/pictures/4/tile?v=2');
        // Substrate classes 10-14, which have no uploaded picture, and every drawing exists on disk.
        const fs = require('fs'); const path = require('path');
        for (const [name, file] of [['10-Algal', 'algal'], ['11-Coral-Reef', 'coral-reef'], ['12-Coral-Rubble', 'coral-rubble'], ['13-Shell-Hash', 'shell-hash'], ['14-Shell-Rubble', 'shell-rubble']]) {
            expect(pictureOf({ id: 3, comname: name })).toBe(`/apps/dashboard/annotate-icons/${file}.svg`);
        }
        for (const name of ['Pull', '15-Off-Transect', '10-Algal', '11-Coral-Reef', '12-Coral-Rubble', '13-Shell-Hash', '14-Shell-Rubble', 'Highlight', 'Gravel', 'Ledge']) {
            const url = pictureOf({ id: 3, comname: name });
            expect(fs.existsSync(path.join(__dirname, '..', 'frontend', url.replace(/^\/apps\//, 'apps/')))).toBe(true);
        }
        expect(displayName(fish(1, { gui_display_name: ' Canary RF ' }))).toBe('Canary RF');
        expect(clockOf('2021-06-24 23:14:00.400 UTC')).toBe('23:14:00');
    });

    describe('layout editing', () => {
        const list = [
            fish(1, { gui_home_order: '1', gui_maintab: 'Rockfish', gui_subtab: 'Home', gui_main_tab_order: '2', gui_sub_tab_order: '1', gui_item_order: '1' }),
            fish(2, { gui_home_order: '2', gui_maintab: 'Rockfish', gui_subtab: 'Home', gui_main_tab_order: '2', gui_sub_tab_order: '1', gui_item_order: '2' }),
            fish(3, { gui_maintab: 'Perch', gui_subtab: 'Home', gui_main_tab_order: '4', gui_sub_tab_order: '1', gui_item_order: '1', pictures: [{ id: 7, is_default: true }, { id: 8 }] }),
        ];

        it('writes places back into the old columns, which read back as the same places', () => {
            const places = [{ tab: 'Home', sub: 'North', order: 3 }, { tab: 'Home', sub: 'East', order: 7 }, { tab: 'Rockfish', sub: 'Home', order: 5 }, { tab: 'Perch', sub: 'Home', order: 2 }];
            const cols = encodePlaces(places, ordersOf(list));
            expect(cols).toEqual({ gui_home_order: '3_x_7', gui_maintab: 'Rockfish_Perch', gui_subtab: 'Home_Home', gui_main_tab_order: '2_4', gui_sub_tab_order: '1_1', gui_item_order: '5_2' });
            expect(placesOf({ id: 9, ...cols })).toEqual(places);
            expect(encodePlaces([], ordersOf(list))).toEqual({ gui_home_order: null, gui_maintab: null, gui_subtab: null, gui_main_tab_order: null, gui_sub_tab_order: null, gui_item_order: null });
        });

        it("draws a person's layout over the default: a rename, a picture, a move", () => {
            const tiles = { 3: { name: 'Pile perch', picture: 8, places: [{ tab: 'Rockfish', sub: 'Home', order: 3 }] } };
            const tabs = buildTabs(applyLayout(list, tiles));
            const rock = tabs.find((t) => t.name === 'Rockfish').subs[0].items;
            expect(rock.map((i) => i.name)).toEqual(['Fish 1', 'Fish 2', 'Pile perch']);
            expect(pictureOf(rock[2].entry)).toBe('/api/v2/species/pictures/8/tile?v=2');
            expect(tabs.find((t) => t.name === 'Perch')).toBeUndefined();
        });

        it('reorders a sub-tab by dragging one tile before another', () => {
            const tiles = reorder(list, {}, 'Rockfish', 'Home', 2, 1);
            const items = buildTabs(applyLayout(list, tiles)).find((t) => t.name === 'Rockfish').subs[0].items;
            expect(items.map((i) => i.entry.id)).toEqual([2, 1]);
            // Its Home place is kept.
            expect(tiles[2].places).toContainEqual({ tab: 'Home', sub: 'North', order: 2 });
        });
    });
});
