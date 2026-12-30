/**
 * The old program's checks (#418), in frontend/apps/dashboard/annotate-checks.js. Each case
 * here is one of ObservationQa.cs's rules, with its words.
 */
const { problems, duplicateIds, overlappingIds, shortCount, checkSession } = require('../frontend/apps/dashboard/annotate-checks');

const fish = (over) => ({ observation_id: 1, tc: '23:00:00', etc: null, taxserial: 166734, comname: 'Canary Rockfish', count: 1, coarsesize: 30, sex: 'U', note: null, ...over });

describe('The old program\'s checks (#418)', () => {
    it('passes a sized fish with nothing wrong', () => {
        expect(problems(fish(), 'Fish')).toEqual([]);
    });

    it('finds a time lost after midnight, in every type (#185)', () => {
        expect(problems(fish({ tc: '1' }), 'Invert')).toContain("TC '1' lost its time (saved after midnight); re-enter it");
    });

    it('wants a habitat\'s TC and ETC (#242)', () => {
        expect(problems({ observation_id: 1, tc: '23:00:00', etc: '', comname: 'Sand' }, 'Habitat')).toEqual(['Missing ETC']);
        expect(problems({ observation_id: 1, tc: '', etc: '', comname: 'Sand' }, 'PatchCover')).toEqual(['Missing TC', 'Missing ETC']);
        expect(problems({ observation_id: 1, tc: '23:00:00', etc: '', comname: 'High' }, 'Rugosity')).toEqual(['Missing ETC']);
    });

    it('wants a sex for sheephead, kelp greenling and rock wrasse (#235)', () => {
        expect(problems(fish({ taxserial: 167110, sex: '' }), 'Fish')).toContain('Sex is required for this species');
        expect(problems(fish({ taxserial: 167110, sex: 'M' }), 'Fish')).toEqual([]);
    });

    it('flags equal times, and an ETC before the TC, but not a span across midnight (#241, #264)', () => {
        expect(problems(fish({ etc: '23:00:00' }), 'Fish')).toContain('TC and ETC are the same time');
        expect(problems(fish({ etc: '22:59:00' }), 'Fish')).toContain('ETC is earlier than TC');
        expect(problems(fish({ tc: '23:50:00', etc: '1.00:05:00' }), 'Fish')).toEqual([]);
    });

    it('gives one size warning, most specific first (#236-#240)', () => {
        expect(problems(fish({ taxserial: 999996, coarsesize: 12 }), 'Fish')).toContain('YOY should be 5-9 cm, not 12');
        expect(problems(fish({ taxserial: 32, coarsesize: 8 }), 'Fish')).toContain('Small schooling rockfish should be 10-15 cm, not 8');
        expect(problems(fish({ taxserial: 166705, coarsesize: 9 }), 'Fish')).toContain('UI rockfish should be at least 10 cm, not 9');
        expect(problems(fish({ coarsesize: 3 }), 'Fish')).toContain('Fish should be at least 5 cm, not 3');
        expect(problems(fish({ coarsesize: 90 }), 'Fish', { recordMax: 76 })).toContain("90 cm is bigger than this species' record of 76 cm");
        expect(problems(fish({ coarsesize: 3 }), 'Invert')).toEqual([]);
    });

    it('wants a fish sized or noted Not Sizeable, and a count over 10 given an ETC or noted (#233, #231)', () => {
        expect(problems(fish({ coarsesize: null }), 'GULF_Fish')).toContain('Needs a size, or the note Not Sizeable');
        expect(problems(fish({ coarsesize: null, note: 'not sizable' }), 'Fish')).toEqual([]);
        expect(problems(fish({ count: 12 }), 'Fish')).toContain('A count over 10 needs an ETC, or the note No ETC Needed');
        expect(problems(fish({ count: 12, note: 'No ETC Needed' }), 'Fish')).toEqual([]);
        expect(problems(fish({ count: 12, etc: '23:00:20' }), 'Fish')).toEqual([]);
    });

    it('notes a comma, which becomes a semicolon when saved (#244)', () => {
        expect(problems(fish({ note: 'a, b' }), 'Fish')).toContain('Note has a comma; it becomes a semicolon when the row is next saved');
    });

    it('finds the same species twice in a second unless the sizes differ (#232)', () => {
        const rows = [fish({ observation_id: 1, tc: '23:00:00' }), fish({ observation_id: 2, tc: '23:00:00' }), fish({ observation_id: 3, tc: '23:00:00', coarsesize: 40 }), fish({ observation_id: 4, tc: '23:00:01' })];
        expect([...duplicateIds(rows, 'Fish')].sort()).toEqual([1, 2]);
        expect([...duplicateIds(rows, 'Habitat')]).toEqual([]);
    });

    it('finds a substrate overlapping itself, not one touching the next (#268)', () => {
        const rows = [
            { observation_id: 1, comname: 'Sand', tc: '23:00:00', etc: '23:00:10' },
            { observation_id: 2, comname: 'sand', tc: '23:00:05', etc: '23:00:20' },
            { observation_id: 3, comname: 'Sand', tc: '23:00:20', etc: '23:00:30' },
            { observation_id: 4, comname: 'Mud', tc: '23:00:00', etc: '23:00:30' },
        ];
        expect([...overlappingIds(rows, 'Habitat')].sort()).toEqual([1, 2]);
    });

    it('colours a count short of the seconds it spans, counted inclusively (#234)', () => {
        expect(shortCount(fish({ etc: '23:00:02', count: 2 }), 'Fish')).toBe(true);
        expect(shortCount(fish({ etc: '23:00:02', count: 3 }), 'Fish')).toBe(false);
        expect(shortCount(fish({ etc: '23:00:02', count: 0 }), 'Fish')).toBe(false);
        expect(shortCount({ observation_id: 1, tc: '23:00:00', etc: '23:00:09', count: 1 }, 'Habitat')).toBe(false);
    });

    it('judges a highlight only by its times and note (#298)', () => {
        expect(problems({ observation_id: 1, comname: 'Highlight', tc: '23:00:00', etc: '' }, 'Fish')).toEqual(['A highlight needs an end: press Stop HL']);
    });

    it('judges a session\'s rows together', () => {
        const judged = checkSession([fish({ observation_id: 1 }), fish({ observation_id: 2 })], 'Fish', () => null);
        expect(judged.get(1).problems).toEqual(['The same species is recorded again in this second']);
    });
});
