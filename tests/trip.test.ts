import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HELD_MAX, RESUME_MAX_MS, TRAIL_MAX, extendTrail, holdFix, lateFixes, parseTrip, type Fix, type SavedTrip } from '../client/src/trip.js';
import { LATE_FIX_MAX_MS } from '../shared/protocol.js';

const fix = (t: number, trip = 7): Fix => ({ lat: 41.39 + t / 1e9, lng: 2.16, accuracy: 6, simulated: false, t, trip });

test('fixes the server missed are held in the order taken, once each, newer than the last one it had', () => {
  let held: Fix[] = [];
  held = holdFix(held, fix(3000), 1000);
  held = holdFix(held, fix(2000), 1000); // its answer timed out after a later one was taken
  held = holdFix(held, fix(3000), 1000); // the same fix again
  held = holdFix(held, fix(900), 1000); // from before the last one the server had: no use
  assert.deepEqual(held.map((f) => f.t), [2000, 3000]);
  // Only so many: the oldest go first.
  let many: Fix[] = [];
  for (let t = 1; t <= HELD_MAX + 5; t++) many = holdFix(many, fix(t), 0);
  assert.equal(many.length, HELD_MAX);
  assert.equal(many[0].t, 6);
});

test('back online, the held fixes are sent after the last one the server had, leaving out ones too old', () => {
  const now = 10 * LATE_FIX_MAX_MS;
  const last = fix(now - 60_000);
  const held = [fix(now - LATE_FIX_MAX_MS - 1), fix(now - 50_000), fix(now - 40_000)];
  assert.deepEqual(lateFixes(held, last, now, true).map((f) => now - f.t), [60_000, 50_000, 40_000]);
  // Stopped drawing meanwhile: still sent (what was walked while drawing gets drawn).
  assert.deepEqual(lateFixes(held, last, now, false).map((f) => now - f.t), [60_000, 50_000, 40_000]);
  // Nothing held back: while drawing, the line still goes on from the last fix (the new connection
  // starts a new trail on the server); otherwise there is nothing to send.
  assert.deepEqual(lateFixes([], last, now, true), [last]);
  assert.deepEqual(lateFixes([], last, now, false), []);
  assert.deepEqual(lateFixes([], null, now, true), []);
  // A last fix too old to draw from is left out.
  assert.deepEqual(lateFixes([fix(now - 1000)], fix(now - LATE_FIX_MAX_MS - 5), now, true).map((f) => now - f.t), [1000]);
});

test('a saved trip is read back while it can still be carried on', () => {
  const now = 1_800_000_000_000;
  const trip: SavedTrip = { user: 'wbk', at: now - 60_000, trip: 5, walk: { painted: 40, meters: 512, loops: 1 }, held: [fix(now - 70_000, 5)], last: fix(now - 80_000, 5), trail: [[1, 2, 2, 2]] };
  assert.deepEqual(parseTrip(JSON.stringify(trip), now), trip);
  // Saved before the trail highlight: none.
  const { trail: _, ...older } = trip;
  assert.deepEqual(parseTrip(JSON.stringify(older), now), { ...trip, trail: [] });
  assert.deepEqual(parseTrip(JSON.stringify({ ...trip, last: null, held: [] }), now), { ...trip, last: null, held: [] });
  // Too old, from the future, missing or broken.
  assert.equal(parseTrip(JSON.stringify({ ...trip, at: now - RESUME_MAX_MS - 1 }), now), null);
  assert.equal(parseTrip(JSON.stringify({ ...trip, at: now + 3_600_000 }), now), null);
  assert.equal(parseTrip(null, now), null);
  assert.equal(parseTrip('{not json', now), null);
  assert.equal(parseTrip(JSON.stringify({ ...trip, walk: { painted: '40' } }), now), null);
  assert.equal(parseTrip(JSON.stringify({ ...trip, held: [{ lat: 1 }] }), now), null);
});

test('the trail highlight follows the moves, starts a new stretch after a gap and afresh when a loop closes', () => {
  let t: number[][] = [];
  t = extendTrail(t, { path: [5, 5], restart: true });
  t = extendTrail(t, { path: [5, 5, 6, 5, 7, 6] });
  t = extendTrail(t, { path: [7, 6, 7, 7] });
  assert.deepEqual(t, [[5, 5, 6, 5, 7, 6, 7, 7]]);
  // A rough fix draws nothing: no change.
  assert.equal(extendTrail(t, { path: [] }), t);
  // A gap: a new stretch, no line across.
  t = extendTrail(t, { path: [40, 40], restart: true });
  assert.deepEqual(t, [[5, 5, 6, 5, 7, 6, 7, 7], [40, 40]]);
  // A fresh start where the trail ended (a reload, then Resume, standing still): it carries on.
  t = extendTrail(t, { path: [40, 40], restart: true });
  t = extendTrail(t, { path: [40, 40, 40, 41] });
  assert.deepEqual(t, [[5, 5, 6, 5, 7, 6, 7, 7], [40, 40, 40, 41]]);
  // A loop closed: what is left is where you are.
  t = extendTrail(t, { path: [40, 41, 41, 40], loops: 1 });
  assert.deepEqual(t, [[41, 40]]);
  // Only so long: the oldest pixels go.
  let long: number[][] = [];
  for (let i = 0; i < TRAIL_MAX + 10; i++) long = extendTrail(long, { path: [i, 0] });
  assert.equal(long[0].length / 2, TRAIL_MAX);
  assert.deepEqual(long[0].slice(0, 2), [10, 0]);
});
