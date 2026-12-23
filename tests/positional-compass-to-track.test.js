'use strict';
/** Compass to track (#405): the heading over a stretch becomes the direction the track moves. */
const { compassToTrack } = require('../service/positional-process');

const track = (rows) => new Map(rows.map((r, i) => [100 + i, { x: r[0], y: r[1], heading: r[2] }]));

test('a stretch heading east takes 90 degrees; seconds outside it are untouched', () => {
    // Moving 1 m a second due east, with a compass that says north.
    const t = track(Array.from({ length: 30 }, (_, i) => [i, 0, 0]));
    const out = compassToTrack(t, [{ start: 110, end: 115 }]);
    for (let s = 110; s <= 115; s += 1) expect(out.get(s).heading).toBe(90);
    expect(out.get(109).heading).toBe(0);
    expect(out.get(116).heading).toBe(0);
    expect(t.get(110).heading).toBe(0); // the input is not changed
});

test('a second where the ROV is still takes the nearest direction in its stretch; a stretch with none is left alone', () => {
    // South-west for 15 s, then holding still.
    const rows = Array.from({ length: 15 }, (_, i) => [-i, -i, 10]).concat(Array.from({ length: 15 }, () => [-14, -14, 10]));
    const out = compassToTrack(track(rows), [{ start: 105, end: 115 }, { start: 122, end: 125 }]);
    expect(out.get(105).heading).toBe(225);
    expect(out.get(115).heading).toBe(225);
    expect(out.get(123).heading).toBe(10);
});
