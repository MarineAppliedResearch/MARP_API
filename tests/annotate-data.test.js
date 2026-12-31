/**
 * The data screen's rules (#418), in frontend/apps/dashboard/annotate-data-model.js.
 */
const { kindOf, columnsFor, columnsShown, secondsOf, spanOf, followed, byTime, etcValue } = require('../frontend/apps/dashboard/annotate-data-model');

const keys = (type) => columnsFor(type).map((c) => c.key);

describe('Data screen (#418)', () => {
    it('shows the old data screen\'s columns for fish, in its order', () => {
        expect(keys('Fish')).toEqual(['goto', 'obsID', 'tc', 'frame', 'taxserial', 'comname', 'count', 'sex', 'coarsesize', 'etc', 'taxReview', 'sizereview', 'note', 'delete']);
    });

    it('hides what each type hid there: inverts no sex or size, habitat only its name and times', () => {
        expect(keys('Invert')).not.toEqual(expect.arrayContaining(['sex']));
        expect(keys('Invert')).not.toContain('coarsesize');
        expect(keys('Habitat')).toEqual(['goto', 'obsID', 'tc', 'comname', 'etc', 'note', 'delete']);
        expect(columnsFor('Habitat').find((c) => c.key === 'comname').title).toBe('Habitat');
        expect(columnsFor('PatchCover').find((c) => c.key === 'coarsesize').title).toBe('Cover category');
        expect(keys('Substrate60Second')).toContain('substrate_sand');
        expect(keys('Substrate60Second')).not.toContain('etc');
        expect([kindOf('GULF_Fish'), kindOf('HAWAII_Habitat'), kindOf('MarineDebris'), kindOf('VideoQuality')]).toEqual(['fish', 'habitat', 'debris', 'quality']);
        // Rugosity is recorded as habitat is: a range with an ETC, no count or size.
        expect(kindOf('Rugosity')).toBe('rugosity');
        expect(keys('Rugosity')).toEqual(['goto', 'obsID', 'tc', 'comname', 'etc', 'note', 'delete']);
        expect(columnsFor('Rugosity').find((c) => c.key === 'comname').title).toBe('Rugosity');
        // The island lists keep their own kinds.
        expect([kindOf('HAWAII_Fish'), kindOf('HAWAII_Inverts'), kindOf('BVI_Inverts'), kindOf('BVI_Habitat')]).toEqual(['fish', 'invert', 'invert', 'habitat']);
    });

    it('reads media positions and clock times', () => {
        expect(secondsOf('00:01:15.6000000')).toBeCloseTo(75.6);
        expect(secondsOf('1.00:00:04')).toBe(86404);
        expect(secondsOf('')).toBeNull();
    });

    it('places a row from its media position for as long as its time code runs to its ETC', () => {
        expect(spanOf({ mediaPosition: '00:00:11.6', tc: '23:14:12', etc: '23:14:20' })).toEqual({ start: 11.6, end: 19.6 });
        expect(spanOf({ mediaPosition: '00:00:11.6', tc: '23:14:12', etc: null })).toEqual({ start: 11.6, end: 11.6 });
        // Across midnight.
        expect(spanOf({ mediaPosition: '00:00:00', tc: '23:59:58', etc: '00:00:02' })).toEqual({ start: 0, end: 4 });
    });

    it('follows the video: the rows it is inside, and the one it last passed', () => {
        const rows = [
            { observation_id: 1, video_source: 'a.mp4', mediaPosition: '00:00:10', tc: '23:00:10', etc: '23:00:30' },
            { observation_id: 2, video_source: 'a.mp4', mediaPosition: '00:00:20', tc: '23:00:20', etc: null },
            { observation_id: 3, video_source: 'b.mp4', mediaPosition: '00:00:21', tc: '23:00:21', etc: null },
        ];
        const at = followed(rows, 'a.mp4', 21);
        expect([...at.inside]).toEqual([1]);
        expect(at.current).toBe(2);
        expect(followed(rows, 'a.mp4', 5).current).toBeNull();
    });

    it('orders rows by time code, then obs ID, and checks a typed ETC', () => {
        const rows = [{ tc: '23:00:02', obsID: 1 }, { tc: '23:00:01', obsID: 5 }, { tc: '23:00:01', obsID: 2 }];
        expect(rows.sort(byTime).map((r) => r.obsID)).toEqual([2, 5, 1]);
        expect(etcValue('9:14:20')).toEqual({ ok: true, value: '09:14:20' });
        expect(etcValue('')).toEqual({ ok: true, value: null });
        expect(etcValue('soon').ok).toBe(false);
    });

    it('shows the columns of every type on screen, with a Type column when there is more than one', () => {
        const both = columnsShown(['Fish', 'Habitat']).map((c) => c.key);
        expect(both.slice(0, 3)).toEqual(['goto', 'session_type', 'obsID']);
        expect(both).toEqual(expect.arrayContaining(['sex', 'coarsesize', 'etc']));
        expect(columnsShown(['Fish', 'Habitat']).find((c) => c.key === 'comname').title).toBe('Name');
        // Filtered down to one type: that type's own columns, nothing else.
        expect(columnsShown(['Habitat']).map((c) => c.key)).toEqual(['goto', 'obsID', 'tc', 'comname', 'etc', 'note', 'delete']);
        expect(columnsShown([])).toEqual([]);
    });

    it('shows cover on a habitat session that already holds cover values, as the old screen did', () => {
        const cols = columnsShown(['Habitat'], [{ session_type: 'Habitat', coarsesize: 40 }]);
        expect(cols.find((c) => c.key === 'coarsesize').title).toBe('% Cover');
    });
});
