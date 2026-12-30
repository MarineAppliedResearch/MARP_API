/**
 * The Start work screen's rules (#418), in frontend/apps/dashboard/annotate-start.js.
 */
const {
    SESSION_TYPES, TYPE_GROUPS, typeIcon, typeName, typeLabel, recordedAt, lineSummary, lineIdOf,
    projectByName, diveChoices, lineChoices, secondOf, myLines, personOf, projectLines, sessionDives, sessionLines, libraryFor, diveFolderFor, isVideo, sessionsOnLine, startPlan, newSession, recordingName, lengthOf, videosOf, videoAddress,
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
        // Every type has a list: Other opens Inverts and InvertGULF is GULF_Inverts, as the old program does.
        expect(SESSION_TYPES.filter((t) => t.list === null).map((t) => t.type)).toEqual([]);
        expect(SESSION_TYPES.find((t) => t.type === 'Other').list).toBe('Inverts');
        expect(SESSION_TYPES.find((t) => t.type === 'InvertGULF').list).toBe('GULF_Inverts');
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

    it('finds a project by the name typed, whatever its spacing or case; none means a new one', () => {
        const projects = [{ project_id: 43, name: 'CAMPA 2021 ' }];
        expect(projectByName(projects, 'campa2021')).toBe(projects[0]);
        expect(projectByName(projects, 'CAMPA 2027')).toBeNull();
        expect(projectByName(projects, '  ')).toBeNull();
    });

    const dives = [{ diveNumber: '130', startUtc: '2021-06-24T22:06:57Z', transects: [
        { label: '1300', siteName: 'Point Arena Reference', startUtc: '2021-06-24T23:14:12.000Z' },
        { label: '980', siteName: 'Point Arena Reference', startUtc: '2021-06-24T23:50:00.000Z' }] }];

    it('offers the dives in the position data with date and site, and dives sessions name, with their session counts', () => {
        const choices = diveChoices(dives, [{ dive: '9', line: '1' }, { dive: '130', line: '1300' }, { dive: '130', line: '980' }]);
        expect(choices.map((c) => [c.value, c.label])).toEqual([['9', '9 · 1 session'], ['130', '130 · 2021-06-24 · Point Arena Reference · 2 sessions']]);
        expect(diveChoices(dives, []).map((c) => c.label)).toEqual(['130 · 2021-06-24 · Point Arena Reference']);
    });

    it('offers a dive\'s lines from the position data with site and start, and lines sessions name', () => {
        const choices = lineChoices(dives[0], [{ dive: '130', line: '5' }, { dive: '131', line: '7' }], '130');
        expect(choices.map((c) => [c.value, c.label])).toEqual([
            ['5', '5 · 1 session'], ['980', '980 · Point Arena Reference · 23:50:00 UTC'], ['1300', '1300 · Point Arena Reference · 23:14:12 UTC']]);
        expect(lineChoices(null, [], '1')).toEqual([]);
    });

    it('counts a moment as the position data does, in seconds since 2000', () => {
        expect(secondOf('2021-06-24T23:14:12.000Z')).toBe(677891652);
        expect(secondOf('not a time')).toBeNull();
    });

    it('lists the person\'s own lines, newest first, each with its sessions', () => {
        const rows = myLines([
            { session_id: 3, user_id: 7, dive: '130', line: '1300', type: 'Habitat', createdAt: '2026-12-01' },
            { session_id: 2, user_id: 7, dive: '130', line: '1300', type: 'Fish', createdAt: '2026-12-02' },
            { session_id: 4, user_id: 7, dive: '131', line: '1', type: 'Fish', createdAt: '2026-11-01' },
            { session_id: 5, user_id: 8, dive: '200', line: '2', type: 'Fish', createdAt: '2026-12-30' },
        ], 7);
        expect(rows.map((r) => [r.dive, r.line, r.sessions.map((s) => s.session_id)])).toEqual([['130', '1300', [2, 3]], ['131', '1', [4]]]);
    });

    // Isaac, 2026-12-30: Start work lists every session in a project, not only the person's own.
    const everybody = [
        { session_id: 5, user_id: 8, user: { name: 'Maddy Frost' }, dive: '130', line: '1300', type: 'Habitat', createdAt: '2026-10-01' },
        { session_id: 2, user_id: 7, user: { name: 'Isaac' }, dive: '130', line: '1300', type: 'Fish', updatedAt: '2026-12-02' },
        { session_id: 4, user_id: 7, user: { name: 'Isaac' }, dive: '131', line: '1', type: 'Fish', createdAt: '2026-11-01' },
        { session_id: 6, user_id: null, dive: '9', line: '20', type: 'Fish', createdAt: '2026-01-01' },
        { session_id: 7, user_id: 9, dive: '130', line: '980', type: 'Invert', createdAt: '2026-01-01' },
    ];

    it('lists every line of a project with everybody\'s sessions on it, in dive then line order', () => {
        const rows = projectLines(everybody);
        expect(rows.map((r) => [r.dive, r.line, r.sessions.map((s) => s.session_id), r.people, r.last])).toEqual([
            ['9', '20', [6], ['No processor'], '2026-01-01'],
            ['130', '980', [7], ['User 9'], '2026-01-01'],
            ['130', '1300', [2, 5], ['Maddy Frost', 'Isaac'], '2026-12-02'],
            ['131', '1', [4], ['Isaac'], '2026-11-01'],
        ]);
    });

    it('narrows the lines to a dive, and to one line of it', () => {
        expect(projectLines(everybody, { dive: '130' }).map((r) => r.line)).toEqual(['980', '1300']);
        expect(projectLines(everybody, { dive: '130', line: '1300' }).map((r) => r.sessions.length)).toEqual([2]);
        expect(projectLines(everybody, { dive: '130', line: '7' })).toEqual([]);
    });

    it('offers the dives that have sessions, and a dive\'s lines that do, with how many', () => {
        expect(sessionDives(everybody).map((c) => [c.value, c.label])).toEqual([['9', '9 · 1 session'], ['130', '130 · 3 sessions'], ['131', '131 · 1 session']]);
        expect(sessionLines(everybody, '130').map((c) => [c.value, c.label])).toEqual([['980', '980 · 1 session'], ['1300', '1300 · 2 sessions']]);
        expect(sessionLines(everybody, '200')).toEqual([]);
    });

    it('names a session\'s processor, or says there is none', () => {
        expect(everybody.map(personOf)).toEqual(['Maddy Frost', 'Isaac', 'Isaac', 'No processor', 'User 9']);
        expect(personOf({ user_id: 3, user: { username: 'mfrost' } })).toBe('mfrost');
    });

    it('gives every session type the old program\'s icon, and the icon is in MARP', () => {
        const fs = require('fs');
        const path = require('path');
        for (const t of SESSION_TYPES) {
            const icon = typeIcon(t.type);
            expect([t.type, ['fish', 'invert', 'habitat', 'gulf', 'debris', 'other'].includes(icon.tone)]).toEqual([t.type, true]);
            expect(fs.existsSync(path.join(__dirname, '..', 'frontend', icon.src))).toBe(true);
        }
        expect(typeIcon('GULF_Fish').src).toMatch(/dolphin\.png$/);
        expect(typeIcon('Nothing')).toBeNull();
    });

    it('finds the project\'s video library and its dive folder, and knows a recording from a folder or subtitle', () => {
        const libraries = [{ id: 'a', name: 'CAMPA2020' }, { id: 'b', name: 'CAMPA2021' }];
        expect(libraryFor(libraries, 'CAMPA 2021').id).toBe('b');
        expect(libraryFor(libraries, 'Nothing')).toBeNull();
        const folders = [{ name: 'Dive 13', isFolder: true }, { name: 'Dive 130', isFolder: true }, { name: 'Dive 167 CLUMP RECOVERY', isFolder: true }];
        expect(diveFolderFor(folders, '130').name).toBe('Dive 130');
        expect(diveFolderFor(folders, '167').name).toBe('Dive 167 CLUMP RECOVERY');
        expect(diveFolderFor(folders, '1')).toBeNull();
        expect([isVideo({ name: 'a.mp4' }), isVideo({ name: 'a.srt' }), isVideo({ isFolder: true, name: 'x.mp4' }), isVideo({ mediaType: 'Video', name: 'b' })])
            .toEqual([true, false, false, true]);
    });

    it('opens the video at the moment a line starts', () => {
        const address = videoAddress({ videoSource: 'a.mp4', sessionIds: [3], moment: 11.6 });
        expect(JSON.parse(decodeURIComponent(address.split('#')[1])).moment).toBe(11.6);
        // With the dive, the video joins the Dive map's channel.
        expect(JSON.parse(decodeURIComponent(videoAddress({ videoSource: 'a.mp4', sessionIds: [3], diveId: 8009 }).split('#')[1])).sync).toEqual({ diveId: 8009 });
    });
});

describe('Session Viewer header filters (#418)', () => {
    const { allLines, NO_FILTERS, applyFilters, filterOptions, tickValue, lastWorked } = require('../frontend/apps/dashboard/annotate-start');
    const at = (id, project, dive, line, name, when) => ({ session_id: id, project_id: project, dive, line, type: 'Fish', user: { name }, updatedAt: when });
    const sessions = [
        at(1, 7, '24', '800', 'Maddy Frost', '2026-12-24T00:00:00Z'),
        at(2, 7, '24', '800', 'MARP Inference', '2026-10-01T00:00:00Z'),
        at(3, 9, '24', '800', 'Edith Solorio-Rodriguez', '2026-09-23T00:00:00Z'),
    ];

    it("keeps one project's dive 24 apart from another's, and says which", () => {
        const rows = allLines(sessions, (id) => ({ 7: 'CAMPA 2026-A', 9: 'CAMPA 2019' }[id]));
        expect(rows.map((r) => [r.project, r.dive, r.line, r.sessions.length])).toEqual([['CAMPA 2019', '24', '800', 1], ['CAMPA 2026-A', '24', '800', 2]]);
        expect(rows[1].projectId).toBe(7);
    });

    const ctx = { projectName: (id) => ({ 7: 'CAMPA 2026-A', 9: 'CAMPA 2019' }[id]), siteOf: (r) => (r.projectId === 7 ? 'East Point' : '') };

    it('shows everything until a column is filtered, and nothing when a column has none ticked', () => {
        expect(applyFilters(sessions, NO_FILTERS, ctx)).toHaveLength(2);
        expect(applyFilters(sessions, { ...NO_FILTERS, projects: [] }, ctx)).toHaveLength(0);
    });

    it('narrows the lines by one or several projects or sites', () => {
        expect(applyFilters(sessions, { ...NO_FILTERS, projects: ['CAMPA 2019'] }, ctx).map((r) => r.projectId)).toEqual([9]);
        expect(applyFilters(sessions, { ...NO_FILTERS, projects: ['CAMPA 2019', 'CAMPA 2026-A'] }, ctx)).toHaveLength(2);
        expect(applyFilters(sessions, { ...NO_FILTERS, sites: ['East Point'] }, ctx).map((r) => r.site)).toEqual(['East Point']);
    });

    it('narrows the sessions on a line by processor and by day last worked', () => {
        const [row] = applyFilters(sessions, { ...NO_FILTERS, people: ['Maddy Frost'] }, ctx);
        expect(row.sessions.map((x) => x.session_id)).toEqual([1]);
        expect(applyFilters(sessions, { ...NO_FILTERS, dates: ['2026-10-01', '2026-09-23'] }, ctx).flatMap((r) => r.sessions.map((x) => x.session_id))).toEqual([3, 2]);
        expect(lastWorked({ createdAt: '2026-01-02T10:00:00Z' })).toBe('2026-01-02');
    });

    it("lists a column's values with their session counts, under the other columns' filters only", () => {
        expect(filterOptions('projects', sessions, { ...NO_FILTERS, projects: ['CAMPA 2019'] }, ctx)).toEqual([{ value: 'CAMPA 2019', count: 1 }, { value: 'CAMPA 2026-A', count: 2 }]);
        expect(filterOptions('people', sessions, { ...NO_FILTERS, projects: ['CAMPA 2019'] }, ctx)).toEqual([{ value: 'Edith Solorio-Rodriguez', count: 1 }]);
        expect(filterOptions('dates', sessions, NO_FILTERS, ctx).map((o) => o.value)).toEqual(['2026-12-24', '2026-10-01', '2026-09-23']);
    });

    it('ticks and unticks one value, and all ticked is no filter', () => {
        const all = ['a', 'b', 'c'];
        expect(tickValue(null, 'b', false, all)).toEqual(['a', 'c']);
        expect(tickValue([], 'b', true, all)).toEqual(['b']);
        expect(tickValue(['a', 'c'], 'b', true, all)).toBeNull();
    });

    it('hands the video the other sessions ticked to show, only when there are some', () => {
        const read = (a) => JSON.parse(decodeURIComponent(a.split('#')[1]));
        expect(read(videoAddress({ videoSource: 'a.mp4', sessionIds: [3], showIds: [5, 6] })).showIds).toEqual([5, 6]);
        expect(read(videoAddress({ videoSource: 'a.mp4', sessionIds: [3] }))).not.toHaveProperty('showIds');
    });
});

describe('Start work windows (#418)', () => {
    const { WINDOWS, placeOf, features } = require('../frontend/apps/dashboard/annotate-windows');

    it('opens a window where it was left, or at its usual size', () => {
        expect(features('data', { left: 1920, top: -170, width: 1600, height: 1000 })).toBe('popup,left=1920,top=-170,width=1600,height=1000');
        expect(features('data', null)).toBe('popup,width=1400,height=900');
    });

    it('takes no place that is not one', () => {
        expect(placeOf({ left: 'a', top: 0, width: 800, height: 600 })).toBeNull();
        expect(placeOf({ left: 0, top: 0, width: 50, height: 600 })).toBeNull();
        expect(placeOf({ left: 10.4, top: 0, width: 800.6, height: 600 })).toEqual({ left: 10, top: 0, width: 801, height: 600 });
    });

    it('names the video window as the Dive map does, so the map reuses it', () => {
        expect(WINDOWS.video.name).toBe('marp-dive-video');
    });
});
