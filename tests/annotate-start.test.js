/**
 * The Start work screen's rules (#418), in frontend/apps/dashboard/annotate-start.js.
 */
const {
    SESSION_TYPES, TYPE_GROUPS, typeName, typeLabel, recordedAt, lineSummary, lineIdOf, sessionsOnLine, startPlan, newSession, recordingName, lengthOf, videosOf, videoAddress,
} = require('../frontend/apps/dashboard/annotate-start');

describe('Start work (#418)', () => {
    it('offers every session type in use, Fish, Inverts and Habitat first (R1)', () => {
        const types = SESSION_TYPES.map((t) => t.type);
        expect(types.slice(0, 3)).toEqual(['Fish', 'Invert', 'Habitat']);
        for (const t of ['Substrate60Second', 'GULF_Fish', 'GULF_Inverts', 'MarineDebris', 'PatchCover', 'VideoQuality',
            'Rugosity', 'HAWAII_Fish', 'HAWAII_Inverts', 'HAWAII_Habitat', 'BVI_Inverts', 'BVI_Habitat', 'Other', 'InvertGULF']) {
            expect(types).toContain(t);
        }
        expect(new Set(types).size).toBe(types.length);
        expect(typeLabel('Invert')).toBe('Inverts');
    });

    it('groups the types as a biologist picks them, and names each in full (R1)', () => {
        expect(TYPE_GROUPS).toEqual(['Survey', 'Habitat detail', 'Gulf', 'Hawaii', 'BVI', 'Other']);
        expect([typeName('GULF_Fish'), typeName('HAWAII_Habitat'), typeName('Fish'), typeName('PatchCover')])
            .toEqual(['Gulf Fish', 'Hawaii Habitat', 'Fish', 'Patch Cover']);
        // The two with no species list say so rather than pretending to one.
        expect(SESSION_TYPES.filter((t) => t.list === null).map((t) => t.type)).toEqual(['InvertGULF', 'Other']);
    });

    it('reads when a recording started from its file name', () => {
        expect(recordedAt('20210624_231401_Fwd.mp4')).toBe('2021-06-24 23:14:01');
        expect(recordedAt('12_3.mp4')).toBe('');
    });

    it('sums up the line: sessions, people, observations, and the person\'s own', () => {
        expect(lineSummary([
            { user_id: 7, observationCount: 10 }, { user_id: 8, observationCount: 5 }, { user_id: 7, observationCount: 0 },
        ], 7)).toEqual({ sessions: 3, people: 2, observations: 15, mine: 2 });
        expect(lineSummary([], 7)).toEqual({ sessions: 0, people: 0, observations: 0, mine: 0 });
    });

    it('names a line dive_line, as the old program does', () => {
        expect(lineIdOf(' 130 ', '1300 ')).toBe('130_1300');
    });

    const sessions = [
        { session_id: 10, dive: '130', line: '1300', type: 'Fish', user_id: 7 },
        { session_id: 12, dive: '130', line: '1300', type: 'Fish', user_id: 7 },
        { session_id: 11, dive: '130', line: '1300', type: 'Invert', user_id: 8 },
        { session_id: 13, dive: '131', line: '1300', type: 'Habitat', user_id: 7 },
    ];

    it('lists the line\'s sessions newest first, however the dive and line were typed', () => {
        expect(sessionsOnLine(sessions, '130', ' 1300').map((s) => s.session_id)).toEqual([12, 11, 10]);
    });

    it('resumes the person\'s own newest session of a type, never another processor\'s (R2)', () => {
        const plan = startPlan({ sessions, dive: '130', line: '1300', userId: 7, types: ['Fish', 'Invert', 'Habitat'] });
        expect(plan.map((p) => [p.type, p.resume && p.resume.session_id])).toEqual([['Fish', 12], ['Invert', null], ['Habitat', null]]);
    });

    it('makes a new session with the project, the person, the line and its id (R2)', () => {
        expect(newSession({ projectId: 4, userId: 7, dive: '130', line: '1300 ', type: 'Habitat' })).toEqual({
            project_id: 4, user_id: 7, created_by: 7, dive: '130', line: '1300', lineId: '130_1300', type: 'Habitat',
        });
    });

    it('names a recording by its file name, as MARP records video_source, with its length (R3)', () => {
        expect(recordingName({ path: '/media/CAMPA/2021/20210624_200455_Fwd.mp4', name: '20210624_200455_Fwd' })).toBe('20210624_200455_Fwd.mp4');
        expect(recordingName({ path: 'D:\\Video\\x.mp4' })).toBe('x.mp4');
        expect(recordingName({ name: 'only a name' })).toBe('only a name');
        expect(lengthOf(1370240000 * 10)).toBe('0:22:50');
        expect(lengthOf(null)).toBe('');
    });

    it('offers the resumed sessions\' videos, most used first (R3)', () => {
        expect(videosOf([{ video_sources: ['a.mp4', 'b.mp4'] }, { video_sources: ['b.mp4'] }, {}])).toEqual(['b.mp4', 'a.mp4']);
    });

    it('opens the video page on the recording with the sessions (R4)', () => {
        const address = videoAddress({ videoSource: 'a.mp4', sessionIds: [3, 4] });
        expect(address.startsWith('/apps/marp-mosaic-review/inspect.html#')).toBe(true);
        expect(JSON.parse(decodeURIComponent(address.split('#')[1])))
            .toEqual({ type: 'show', videoSource: 'a.mp4', moment: 0, sessionIds: [3, 4], filters: {} });
    });
});
