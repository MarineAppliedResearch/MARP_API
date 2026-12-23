'use strict';
/** Bends in a removal's fill (#405): the gap is refilled along a curve through them. */
const { applyCleaning } = require('../service/positional-process');

// Ten seconds due north, 1 m a second, on x = 0.
const track = () => new Map(Array.from({ length: 11 }, (_, i) => [i, { x: 0, y: i, origin: 'measured' }]));

test('with no bends the fill is the straight line, as before', () => {
    const out = applyCleaning(track(), [{ start: 3, end: 7 }]);
    expect(out.get(5)).toMatchObject({ x: 0, y: 5, origin: 'cleaned' });
});

test('a bend pulls the fill through it, ends still joined, seconds spread along the curve', () => {
    const out = applyCleaning(track(), [{ start: 3, end: 7, via: [{ x: 4, y: 5 }] }]);
    // The middle second sits on the bend; the seconds either side lean towards it.
    expect(out.get(5).x).toBeCloseTo(4, 1);
    expect(out.get(5).y).toBeCloseTo(5, 1);
    expect(out.get(3).x).toBeGreaterThan(0);
    expect(out.get(7).x).toBeGreaterThan(0);
    expect(out.get(2)).toMatchObject({ x: 0, y: 2, origin: 'measured' });
    expect(out.get(8)).toMatchObject({ x: 0, y: 8, origin: 'measured' });
    for (let s = 3; s <= 7; s += 1) expect(out.get(s).origin).toBe('cleaned');
});

test('a bent stretch inside an earlier straight removal joins that removal\'s fill', () => {
    // A zig-zag removed and straightened over seconds 1-9; then seconds 4-6 bent out to x = 4.
    const zig = new Map(Array.from({ length: 11 }, (_, i) => [i, { x: i % 2 ? 3 : 0, y: i, origin: 'measured' }]));
    zig.set(0, { x: 0, y: 0, origin: 'measured' }); zig.set(10, { x: 0, y: 10, origin: 'measured' });
    const out = applyCleaning(zig, [{ start: 1, end: 9 }, { start: 4, end: 6, via: [{ x: 4, y: 5 }] }]);
    expect(out.get(5).x).toBeCloseTo(4, 1);
    expect(out.get(3).x).toBeCloseTo(0, 5);
    expect(out.get(7).x).toBeCloseTo(0, 5);
});

test('a moved point goes where it was dragged, and a removal beside it is redrawn to meet it', () => {
    const { movePoints } = require('../service/positional-process');
    const moved = movePoints(track(), [{ second: 0, to: { x: 6, y: 0 } }]);
    expect(moved.get(0)).toMatchObject({ x: 6, y: 0, origin: 'cleaned' });
    expect(track().get(0).x).toBe(0); // the input is not changed
    // Seconds 1-3 removed: the fill runs from the moved point to second 4.
    const out = applyCleaning(moved, [{ start: 1, end: 3 }]);
    expect(out.get(2).x).toBeCloseTo(3, 5);
});
