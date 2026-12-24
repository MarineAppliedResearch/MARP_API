/**
 * When a dive needs running again because its fixes changed (#405, 2026-12-23).
 *
 * A fix limited to some dives is only a reason to run those dives again: adding a fix for one dive
 * used to mark every dive of the cruise as needing a run. Made-up steps only (R18).
 */

'use strict';

const { fixesChanged } = require('../service/positional.service');

const cruiseWide = { id: 1, scope: {} };
const forDive2 = { id: 2, scope: { diveIds: [2] } };
const withdrawnForDive2 = { id: 3, scope: { diveIds: [2] } };
const scopeOf = new Map([cruiseWide, forDive2, withdrawnForDive2].map((s) => [s.id, s.scope]));
const ran = (...ids) => ids.map((stepId) => ({ stepId, caught: 0 }));

test('a new fix for one dive makes only that dive need a run', () => {
    expect(fixesChanged(ran(1), [cruiseWide, forDive2], scopeOf, 2)).toBe(true);
    expect(fixesChanged(ran(1), [cruiseWide, forDive2], scopeOf, 5)).toBe(false);
});

test('withdrawing a fix for one dive makes only that dive need a run', () => {
    expect(fixesChanged(ran(1, 3), [cruiseWide], scopeOf, 2)).toBe(true);
    expect(fixesChanged(ran(1, 3), [cruiseWide], scopeOf, 5)).toBe(false);
});

test('a new fix for the whole cruise makes every dive need a run', () => {
    expect(fixesChanged(ran(), [cruiseWide], scopeOf, 5)).toBe(true);
    expect(fixesChanged(ran(1), [cruiseWide], scopeOf, 5)).toBe(false);
});
