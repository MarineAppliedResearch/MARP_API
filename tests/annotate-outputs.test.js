/**
 * The old program's outputs (#418), in frontend/apps/dashboard/annotate-outputs.js. The
 * comparison cases are the old program's own tests (MAREGUI.Tests/HabitatComparisonTests.cs,
 * ObservationComparisonTests.cs, TestLineSummaryTests.cs) with their numbers.
 */
const out = require('../frontend/apps/dashboard/annotate-outputs');

const { toCsv, compareHabitat, compareObservations, testLineSummary, testLineWorkbook, xlsx, WEIGHTS } = out;

let nextId = 1;
const session = (name, type, observations) => ({ session_id: nextId++, type, user: { name }, observations });
const span = (comname, tc, etc) => ({ observation_id: nextId++, comname, tc, etc });
const fish = (comname, tc, over) => ({ observation_id: nextId++, comname, tc, etc: null, taxserial: '', count: 1, coarsesize: -1, ...over });

/* Reads a store-only ZIP back: name -> text, checking each file's CRC on the way. */
function unzip(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = bytes.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    const entries = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const files = {};
    for (let i = 0; i < entries; i += 1) {
        expect(view.getUint32(at, true)).toBe(0x02014b50);
        const crc = view.getUint32(at + 16, true);
        const size = view.getUint32(at + 24, true);
        const nameLength = view.getUint16(at + 28, true);
        const local = view.getUint32(at + 42, true);
        const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
        expect(view.getUint32(local, true)).toBe(0x04034b50);
        expect(view.getUint16(local + 8, true)).toBe(0); // stored
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = bytes.subarray(start, start + size);
        expect(out.crc32(data)).toBe(crc);
        files[name] = new TextDecoder().decode(data);
        at += 46 + nameLength;
    }
    return files;
}

describe('Export Data (#418)', () => {
    it('quotes every field, doubles a quote, and ends lines with CRLF as the old export did', () => {
        const csv = toCsv([{ obsID: 1, comname: 'Rock "big", wet', note: null }], ['obsID', 'comname', 'note']);
        expect(csv).toBe('"obsID","comname","note"\r\n"1","Rock ""big"", wet",\r\n');
    });

    it('exports only the columns asked for, under their labels', () => {
        const csv = toCsv([{ obsID: 2, comname: 'Sand', hidden_sort: 9 }], [{ key: 'comname', label: 'Common name' }]);
        expect(csv).toBe('"Common name"\r\n"Sand"\r\n');
    });

    it('leaves out blank filler rows and the empty-session placeholder', () => {
        const rows = [{ obsID: 1, comname: 'Sand' }, { obsID: '', comname: null }, { observation_id: -1, obsID: '-1', comname: '-1' }];
        expect(toCsv(rows, ['obsID', 'comname']).split('\r\n')).toEqual(['"obsID","comname"', '"1","Sand"', '']);
    });
});

describe('Compare With Other Processors: habitat (#418)', () => {
    const two = (a, b) => compareHabitat([session('A', 'Habitat', a), session('B', 'Habitat', b)]);

    it('agrees everywhere on identical sessions', () => {
        const r = two([span('Rock', '10:00:00', '10:02:00')], [span('Rock', '10:00:00', '10:02:00')]);
        expect(r.disagreements).toEqual([]);
        expect(r.identical).toBe(1);
        expect(r.agreementByItem).toEqual([{ item: 'Rock', agreement: 1 }]);
        expect([r.rangeStart, r.rangeEnd]).toEqual([36000, 36120]);
    });

    it('reads a shifted boundary as a disagreement of that length (C# AShiftedBoundary...)', () => {
        const r = two(
            [span('Rock', '10:00:00', '10:01:00'), span('Sand', '10:01:00', '10:02:00')],
            [span('Rock', '10:00:00', '10:01:10'), span('Sand', '10:01:10', '10:02:00')],
        );
        expect(r.disagreements).toEqual([{ start: 36060, end: 36070, overlap: 0 }]);
        expect(r.identical).toBeCloseTo(110 / 120, 9);
        expect(r.agreementByItem).toEqual([{ item: 'Sand', agreement: expect.closeTo(50 / 60, 9) }, { item: 'Rock', agreement: expect.closeTo(60 / 70, 9) }]);
        expect(r.summary).toBe('Clock 10:00:00 to 10:02:00    Comparing 2 of 2    All habitats    Overlap 92%    Identical 92%');
    });

    it('cuts a run where its degree changes, and carries how bad it is (C# ARunIsCut...)', () => {
        const r = two(
            [span('Rock', '10:00:00', '10:01:00'), span('Cobble', '10:00:00', '10:02:00')],
            [span('Rock', '10:00:00', '10:01:00'), span('Sand', '10:01:00', '10:02:00')],
        );
        expect(r.disagreements).toEqual([{ start: 36000, end: 36060, overlap: 0.5 }, { start: 36060, end: 36120, overlap: 0 }]);
    });

    it('scores three sessions pairwise for Overlap but all-at-once for Identical', () => {
        const r = compareHabitat([
            session('A', 'Habitat', [span('Rock', '10:00:00', '10:01:00')]),
            session('B', 'Habitat', [span('Rock', '10:00:00', '10:01:00')]),
            session('C', 'Habitat', [span('Sand', '10:00:00', '10:01:00')]),
        ]);
        expect(r.identical).toBe(0);
        expect(r.overlap).toBeCloseTo(1 / 3, 9);
    });

    it('ignores case and spaces, gaps nobody recorded, and highlights', () => {
        const r = two(
            [span('Off Transect', '10:00:00', '10:00:30'), span('Highlight', '10:00:00', '10:05:00'), span('Rock', '10:00:40', '10:00:50')],
            [span('off transect ', '10:00:00', '10:00:30'), span('Rock', '10:00:40', '10:00:50')],
        );
        expect(r.disagreements).toEqual([]);
        expect(r.identical).toBe(1);
        expect(r.rangeEnd).toBe(36050);
    });

    it('gives a pre-#185 midnight crossing its day back, but not an entry slip', () => {
        expect(two([span('Rock', '23:59:50', '00:00:10')], [span('Rock', '23:59:50', '1.00:00:10')]).disagreements).toEqual([]);
        const slip = two([span('Rock', '21:33:13', '21:55:19'), span('Rock', '21:54:12', '21:53:36')], [span('Rock', '21:33:13', '21:55:19')]);
        expect([out.clock(slip.rangeStart), out.clock(slip.rangeEnd)]).toEqual(['21:33:13', '21:55:19']);
        expect(slip.disagreements).toEqual([]);
    });

    it('lists the items in lane order then the rest, and narrows to the ticked habitats and sessions', () => {
        const sessions = [
            session('A', 'Habitat', [span('Ledge', '10:00:00', '10:01:00'), span('pull', '10:00:00', '10:01:00'), span('Cobble', '10:00:00', '10:01:00')]),
            session('B', 'Habitat', [span('Cobble', '10:00:00', '10:01:00'), span('Rock', '10:00:00', '10:01:00')]),
            session('C', 'Habitat', [span('Sand', '10:00:00', '10:01:00')]),
        ];
        const all = compareHabitat(sessions);
        expect(all.items).toEqual(['Cobble', 'Sand', 'Rock', 'Pull', 'Ledge']);
        const narrowed = compareHabitat(sessions, { items: ['cobble'], ticked: [sessions[0].session_id, sessions[1].session_id] });
        expect(narrowed.disagreements).toEqual([]);
        expect(narrowed.agreementByItem).toEqual([{ item: 'Cobble', agreement: 1 }]);
        expect(narrowed.summary).toContain('Comparing 2 of 3    Cobble    Overlap 100%');
        expect(compareHabitat(sessions, { ticked: [sessions[0].session_id] }).notice).toBe('Tick at least two sessions to compare.');
        expect(compareHabitat(sessions, { items: [] }).notice).toBe('Tick at least one habitat to compare.');
    });
});

describe('Compare With Other Processors: fish and inverts (#418)', () => {
    const two = (a, b, window = 2) => compareObservations([session('A', 'Fish', a), session('B', 'Fish', b)], { window });

    it('counts one row of five against five rows of one as five animals, charged for the chunking (C# OneRowOfFive...)', () => {
        const r = two([fish('Blue Rockfish', '10:00:10', { count: 5 })], Array.from({ length: 5 }, () => fish('Blue Rockfish', '10:00:10')));
        expect([r.matched, r.missed]).toEqual([5, 0]);
        expect(r.penalty).toBeCloseTo(5 * WEIGHTS.count * (4 / 5), 9);
        expect(r.agreement).toBeCloseTo(0.88, 9);
        expect(r.summary).toBe('Clock 10:00:10 to 10:00:10    Comparing 2 of 2    5 animals matched, 0 missed    Agreement 88%');
    });

    it('charges a count disagreement as misses and as pairs both', () => {
        const r = two([fish('Blue Rockfish', '10:00:10', { count: 5 })], [fish('Blue Rockfish', '10:00:10', { count: 3 })]);
        expect([r.matched, r.missed, r.animals]).toEqual([3, 2, 8]);
        const expected = 3 * WEIGHTS.count * (2 / 5) + 2 * WEIGHTS.miss;
        expect(r.penalty).toBeCloseTo(expected, 9);
        expect(r.agreement).toBeCloseTo(1 - expected / 8, 9);
    });

    it('matches for the lowest total, not by nearness: swapped species cross over (C# TwoSpeciesMarkedInSwappedOrder...)', () => {
        const r = two(
            [fish('Lingcod', '10:00:10', { actualPosition: '10:00:10.0' }), fish('Copper Rockfish', '10:00:11', { actualPosition: '10:00:11.0' })],
            [fish('Copper Rockfish', '10:00:10', { actualPosition: '10:00:10.4' }), fish('Lingcod', '10:00:11', { actualPosition: '10:00:11.4' })],
        );
        expect([r.matched, r.missed]).toEqual([2, 0]);
        expect(r.pairings[0].matches.every((m) => m.a.name === m.b.name)).toBe(true);
        expect(r.penalty).toBeCloseTo(WEIGHTS.time * (1.4 / 2) + WEIGHTS.time * (0.6 / 2), 9);
    });

    it('weighs species, taxserial, size and sizing as the old program did', () => {
        expect(two([fish('Lingcod', '10:00:10')], [fish('Cabezon', '10:00:10')]).penalty).toBeCloseTo(WEIGHTS.species, 9);
        expect(two([fish('Lingcod', '10:00:10', { taxserial: '167110' })], [fish('ling cod', '10:00:10', { taxserial: '167110' })]).penalty).toBe(0);
        expect(two([fish('Lingcod', '10:00:10', { coarsesize: 20 })], [fish('Lingcod', '10:00:10', { coarsesize: 30 })]).penalty).toBeCloseTo(WEIGHTS.size / 3, 9);
        expect(two([fish('Lingcod', '10:00:10', { coarsesize: 20 })], [fish('Lingcod', '10:00:10')]).penalty).toBeCloseTo(WEIGHTS.oneSized, 9);
    });

    it('moves with the matching window: too far apart is two misses until the window widens', () => {
        const a = [fish('Lingcod', '10:00:10')];
        const b = [fish('Lingcod', '10:00:15')];
        expect(two(a, b, 2)).toMatchObject({ matched: 0, missed: 2, agreement: 0 });
        expect(two(a, b, 6).agreement).toBeCloseTo(1 - (WEIGHTS.time * (5 / 6)) / 2, 9);
        expect([out.snapWindow(0.1), out.snapWindow(3.3), out.snapWindow(40)]).toEqual([0.5, 3.5, 10]);
    });

    it('shades a patch one processor stopped recording bright on the five-second timeline (C# APatch...)', () => {
        const r = two(
            [fish('Lingcod', '10:00:01'), fish('Lingcod', '10:00:11'), fish('Lingcod', '10:00:12'), fish('Lingcod', '10:00:24')],
            [fish('Lingcod', '10:00:01'), fish('Lingcod', '10:00:24')],
        );
        expect(r.bins).toHaveLength(5);
        expect([out.clock(r.bins[0].start), r.bins[0].end - r.bins[0].start]).toEqual(['10:00:01', 5]);
        expect(r.bins[2]).toMatchObject({ severity: 1, misses: 2 });
        expect([r.bins[0].severity, r.bins[4].severity, r.bins[1].animals]).toEqual([0, 0, 0]);
        expect(r.bins.reduce((s, x) => s + x.penalty, 0)).toBeCloseTo(r.penalty, 9);
    });

    it('reads the sub-second position first, and drops the placeholder', () => {
        expect(out.readObservation({ tc: '10:00:01', actualPosition: '10:00:01.5', coarsesize: '20' })).toMatchObject({ time: 36001.5, size: 20, sized: true });
        expect(out.readObservation({ tc: '10:00:01', actualPosition: '', coarsesize: '-1' })).toMatchObject({ time: 36001, sized: false });
        expect(out.readObservation({ observation_id: -1, tc: '-1', actualPosition: '-1' })).toBeNull();
        expect([out.parseCount(''), out.parseCount(null), out.parseCount('-1'), out.parseCount('5')]).toEqual([1, 1, 1, 5]);
    });

    it('compares a type only with its own, invert sessions under either word', () => {
        expect(out.comparedWith('Invert', 'Inverts')).toBe(true);
        expect(out.comparedWith('Fish', 'GULF_Fish')).toBe(false);
        expect([out.comparisonKind('Habitat'), out.comparisonKind('GULF_Inverts'), out.comparisonKind('Debris')]).toEqual(['habitat', 'observations', null]);
    });
});

describe('Test Line Summary (#418)', () => {
    it('totals by processor, type, taxserial and name; averages sized records once each; runs by species then processor', () => {
        const rows = testLineSummary([
            session('Processor B', 'Fish', [
                fish('Rosy Rockfish', '10:00:00', { taxserial: '44', count: 3, coarsesize: 20 }),
                fish('Rosy Rockfish', '10:00:05', { taxserial: '44', count: '', coarsesize: 30 }),
                fish('Rosy Rockfish', '10:00:06', { taxserial: '44', count: 1, coarsesize: -1 }),
                fish('UI Sebastomus rockfish', '10:00:07', { taxserial: '44', count: 1, coarsesize: 0 }),
                { observation_id: -1, taxserial: '-1', comname: '-1', count: '-1' },
            ]),
            session('Processor A', 'Fish', [fish('Rosy Rockfish', '10:00:00', { taxserial: '44', count: 2, coarsesize: 21 })]),
        ]);
        expect(rows).toEqual([
            { 'Processor Name': 'Processor A', 'Session Type': 'Fish', taxserial: '44', comname: 'Rosy Rockfish', SumOfcount: 2, AvgOfcoarsesize: 21 },
            { 'Processor Name': 'Processor B', 'Session Type': 'Fish', taxserial: '44', comname: 'Rosy Rockfish', SumOfcount: 5, AvgOfcoarsesize: 25 },
            { 'Processor Name': 'Processor B', 'Session Type': 'Fish', taxserial: '44', comname: 'UI Sebastomus rockfish', SumOfcount: 1, AvgOfcoarsesize: null },
        ]);
    });

    it('writes the workbook with the team\'s columns, a number taxserial, and a blank for no average', () => {
        const files = unzip(testLineWorkbook([{ 'Processor Name': 'P', 'Session Type': 'Fish', taxserial: '44', comname: 'Rosy', SumOfcount: 5, AvgOfcoarsesize: null }]));
        expect(files['xl/workbook.xml']).toContain('<sheet name="Test Line Summary"');
        const sheet = files['xl/worksheets/sheet1.xml'];
        expect(sheet).toContain('<c r="F1" s="1" t="inlineStr"><is><t>AvgOfcoarsesize</t></is></c>');
        expect(sheet).toContain('<c r="C2"><v>44</v></c>');
        expect(sheet).not.toContain('r="F2"');
    });
});

describe('xlsx (#418)', () => {
    it('has a correct CRC32', () => {
        expect(out.crc32(new TextEncoder().encode('123456789'))).toBe(0xCBF43926);
    });

    it('is a valid store-only ZIP holding the workbook parts, a bold frozen header and escaped cells', () => {
        const bytes = xlsx('Report', ['Name', 'Count'], [['A & <B>', 3], { Name: ' spaced ', Count: null }], { frozenHeader: true, boldHeader: true });
        expect(bytes).toBeInstanceOf(Uint8Array);
        const files = unzip(bytes);
        expect(Object.keys(files)).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']);
        expect(files['[Content_Types].xml']).toContain('PartName="/xl/worksheets/sheet1.xml"');
        const sheet = files['xl/worksheets/sheet1.xml'];
        expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
        expect(sheet).toContain('<c r="A1" s="1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>Count</t></is></c>');
        expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t>A &amp; &lt;B&gt;</t></is></c><c r="B2"><v>3</v></c>');
        expect(sheet).toContain('<row r="3"><c r="A3" t="inlineStr"><is><t xml:space="preserve"> spaced </t></is></c></row>');
        expect(files['xl/styles.xml']).toContain('<font><b/>');
    });

    it('names columns past Z and cleans a sheet name Excel would refuse', () => {
        const header = Array.from({ length: 28 }, (_, i) => `c${i}`);
        const files = unzip(xlsx('a/b:c [d]', header, [], { frozenHeader: false }));
        expect(files['xl/worksheets/sheet1.xml']).toContain('r="AB1"');
        expect(files['xl/worksheets/sheet1.xml']).not.toContain('<pane');
        expect(files['xl/workbook.xml']).toContain('<sheet name="a b c  d"');
    });
});
