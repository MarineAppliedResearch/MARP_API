/**
 * The old program's stops-and-pulls import (#418), in frontend/apps/dashboard/annotate-stops-pulls.js.
 * Each case is one of StopPullImport.cs's rules, with its words.
 */
const { parse, decode, plan, summary, timeOfDay } = require('../frontend/apps/dashboard/annotate-stops-pulls');

const HEADER = 'Dive,Line,BTC,ETC,Type,Note';
const HABITAT = { Pull: 900001, Stop: 900002, 'Off Transect': 900003, Sand: 1 };
const csv = (...lines) => [HEADER, ...lines].join('\r\n');
const row = (over) => ({ fileLine: 2, dive: '2', line: '130', btc: '12/30/1899 16:10:00', etc: '12/30/1899 16:11:00', type: 'Pull', note: '', ...over });
// A 30-minute video whose first frame is 16:00:00 UTC, on dive 2 line 130.
const video = (over) => ({ habitatNames: HABITAT, videoStartUtc: '2030-01-02T16:00:00Z', videoLengthS: 1800, dive: '2', line: '130', ...over });

describe('The old program\'s stops-and-pulls import (#418)', () => {
    describe('parse', () => {
        it('reads the export by header name, in any column order, with extras', () => {
            const rows = parse('Type,Extra,ETC,BTC,Line,Dive\nStop,x,16:11:00,16:10:00,130,2\n');
            expect(rows).toEqual([{ fileLine: 2, dive: '2', line: '130', btc: '16:10:00', etc: '16:11:00', type: 'Stop', note: '' }]);
        });

        it('copes with a BOM, CRLF, quoted commas, doubled quotes and line breaks in a note', () => {
            const rows = parse('\uFEFF"Dive",Line,BTC,ETC,Type,Note\r\n2,130,16:10:00,16:11:00,Pull,"Thruster ""lock out"", then\r\nrecovered"\r\n\r\n');
            expect(rows).toHaveLength(1);
            expect(rows[0].dive).toBe('2');
            expect(rows[0].note).toBe('Thruster "lock out", then\r\nrecovered');
        });

        it('numbers rows by file line, counting the header as 1, and drops blank lines', () => {
            const rows = parse(csv('2,130,16:10:00,16:11:00,Pull,', ',,,,,', '2,130,16:12:00,16:13:00,Stop,'));
            expect(rows.map((r) => r.fileLine)).toEqual([2, 4]);
        });

        it('refuses an empty file and a file that is not the export', () => {
            expect(() => parse('')).toThrow('The file is empty.');
            expect(() => parse('Dive,Line,Type\n2,130,Pull')).toThrow('This does not look like the stops/pulls export. Missing column(s): BTC, ETC.');
        });

        it('decodes UTF-8, and Windows-1252 when it is not UTF-8', () => {
            expect(decode(Buffer.from('café', 'utf8'))).toBe('café');
            expect(decode(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe('café');
        });
    });

    describe('times', () => {
        it('reads Access\'s zero date, a plain time and the 12-hour form', () => {
            expect(timeOfDay('12/30/1899 19:38:20')).toBe(((19 * 60 + 38) * 60 + 20) * 1000);
            expect(timeOfDay('19:38:20')).toBe(((19 * 60 + 38) * 60 + 20) * 1000);
            expect(timeOfDay('7:38:20 PM')).toBe(((19 * 60 + 38) * 60 + 20) * 1000);
            expect(timeOfDay('12:05:00 AM')).toBe(5 * 60 * 1000);
            expect(timeOfDay('25:00:00')).toBeNull();
            expect(timeOfDay('')).toBeNull();
        });

        it('maps the clock to seconds into the video from its recorded start', () => {
            const { add } = plan([row()], video());
            expect(add).toEqual([{ row: row(), comname: 'Pull', taxserial: 900001, startS: 600, endS: 660, tc: '16:10:00', etc: '16:11:00', note: '' }]);
        });

        it('takes the clock at the first frame instead of a UTC start', () => {
            const { add } = plan([row()], video({ videoStartUtc: undefined, clockStart: '16:00:00' }));
            expect(add[0].startS).toBe(600);
            expect(plan([row()], video({ videoStartUtc: undefined, clockStart: 57600 })).add[0].startS).toBe(600);
        });

        it('puts a segment after midnight UTC on the next day, as the clock does', () => {
            // 23:50 start, 20 minutes long: 00:05 is 15 minutes in, not 24 hours early.
            const opts = video({ videoStartUtc: '2030-01-02T23:50:00Z', videoLengthS: 1200 });
            const { add } = plan([
                row({ btc: '00:05:00', etc: '00:06:00' }),
                row({ btc: '23:58:00', etc: '00:02:00', type: 'Stop' }),
            ], opts);
            expect(add.map((a) => [a.comname, a.startS, a.endS, a.tc, a.etc])).toEqual([
                ['Stop', 480, 720, '23:58:00', '1.00:02:00'],
                ['Pull', 900, 960, '1.00:05:00', '1.00:06:00'],
            ]);
        });

        it('puts the records in video order', () => {
            const { add } = plan([row({ btc: '16:20:00', etc: '16:21:00' }), row({ type: 'Stop' })], video());
            expect(add.map((a) => a.tc)).toEqual(['16:10:00', '16:20:00']);
        });
    });

    describe('what is skipped, and why', () => {
        it('gives each problem the old program\'s reason', () => {
            const { add, skipped } = plan([
                row({ type: 'Drift' }),
                row({ btc: 'later' }),
                row({ etc: '' }),
                row({ btc: '15:59:00', etc: '16:01:00' }),
                row({ btc: '16:29:00', etc: '16:31:00' }),
            ], video());
            expect(add).toEqual([]);
            expect(skipped.map((p) => p.reason)).toEqual([
                "type 'Drift' is not Pull, Stop or Off",
                "BTC 'later' is not a time",
                "ETC '' is not a time",
                '15:59:00-16:01:00 is not inside this video',
                '16:29:00-16:31:00 is not inside this video',
            ]);
        });

        it('skips an item missing from the Habitat list', () => {
            const { skipped } = plan([row({ type: 'Off' })], video({ habitatNames: ['Pull', 'Stop'] }));
            expect(skipped[0].reason).toBe("'Off Transect' is not on the Habitat list");
        });

        it('reads Type by its first part, any case: Pull/stop is a Pull, Off transect is Off Transect', () => {
            const { add } = plan([row({ type: 'pull/stop' }), row({ type: 'Off transect', btc: '16:20:00', etc: '16:21:00' })], video());
            expect(add.map((a) => a.comname)).toEqual(['Pull', 'Off Transect']);
        });

        it('with no length known, checks only the start', () => {
            const { add } = plan([row({ btc: '18:00:00', etc: '18:01:00' })], video({ videoLengthS: 0 }));
            expect(add[0].startS).toBe(7200);
        });

        it('counts rows for other dives and lines without judging them; "02" is dive 2', () => {
            const planned = plan([row({ dive: '3' }), row({ line: 'MiddleRun', type: 'Drift' }), row({ dive: '02' })], video());
            expect(planned.otherLines).toBe(2);
            expect(planned.skipped).toEqual([]);
            expect(planned.add).toHaveLength(1);
        });

        it('refuses to plan without the video\'s clock', () => {
            expect(() => plan([row()], video({ videoStartUtc: undefined }))).toThrow('Sync the video time to the clock burnt into the video first, then drop the file again.');
        });
    });

    describe('duplicates', () => {
        it('skips a row already in the session by item and time of day, even without the day', () => {
            const opts = video({ videoStartUtc: '2030-01-02T23:50:00Z', videoLengthS: 1200, existing: [{ comname: 'pull', tc: '00:05:00' }, { comname: '-1', tc: '-1' }] });
            const planned = plan([row({ btc: '00:05:00', etc: '00:06:00' })], opts);
            expect(planned.add).toEqual([]);
            expect(planned.duplicates.map((d) => d.reason)).toEqual(['Pull at 1.00:05:00 is already in the session']);
        });

        it('keeps the same time as a different item, and counts the same row twice in a file once', () => {
            const planned = plan([row(), row({ fileLine: 3 }), row({ type: 'Stop' })], video({ existing: [{ comname: 'Sand', tc: '16:10:00' }] }));
            expect(planned.add.map((a) => a.comname)).toEqual(['Pull', 'Stop']);
            expect(planned.duplicates.map((d) => d.row.fileLine)).toEqual([3]);
        });
    });

    it('trims the note and turns its commas into semicolons (#244)', () => {
        expect(plan([row({ note: '  Thruster "lock out", recovered ' })], video()).add[0].note).toBe('Thruster "lock out"; recovered');
    });

    it('sums up the plan the way the confirmation does', () => {
        const planned = plan([
            row({ btc: '16:20:00', etc: '16:21:00' }),
            row({ type: 'Stop' }),
            row(),
            row({ fileLine: 5, type: 'Drift' }),
            row({ dive: '9' }),
        ], video({ existing: [{ comname: 'Pull', tc: '16:20:00' }] }));
        expect(summary(planned)).toEqual({
            add: 2,
            byComname: [{ comname: 'Stop', count: 1 }, { comname: 'Pull', count: 1 }],
            duplicates: 1,
            skipped: 1,
            problems: [{ fileLine: 5, reason: "type 'Drift' is not Pull, Stop or Off" }],
            otherLines: 1,
        });
    });

    it('reads a whole export end to end', () => {
        const text = csv('2,130,12/30/1899 16:10:00,12/30/1899 16:11:30,Pull,"Lost bottom, re-acquired"', '2,130,12/30/1899 16:15:00,12/30/1899 16:15:20,Stop,', '2,131,12/30/1899 16:15:00,12/30/1899 16:15:20,Stop,');
        const planned = plan(parse(text), video());
        expect(planned.add.map((a) => [a.comname, a.startS, a.endS, a.note])).toEqual([['Pull', 600, 690, 'Lost bottom; re-acquired'], ['Stop', 900, 920, '']]);
        expect(planned.otherLines).toBe(1);
    });
});
