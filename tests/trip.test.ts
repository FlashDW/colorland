import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HELD_MAX,
  TRAIL_MAX,
  addSteps,
  afterRecorded,
  extendTrail,
  holdFix,
  holdFixes,
  lateFixes,
  parseRecorded,
  parseTrip,
  stoppedText,
  type Fix,
  type SavedTrip,
} from '../client/src/trip.js';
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
  let many = holdFixes([], Array.from({ length: HELD_MAX }, (_, i) => fix(i + 1)), 0);
  for (let t = HELD_MAX + 1; t <= HELD_MAX + 5; t++) many = holdFix(many, fix(t), 0);
  assert.equal(many.length, HELD_MAX);
  assert.equal(many[0].t, 6);
});

test('a walk recorded in the background joins the fixes held, in the order taken, once each', () => {
  const held = [fix(1000), fix(4000)];
  // In order after what is held (the usual case): just added on.
  assert.deepEqual(holdFixes(held, [fix(5000), fix(6000)], 0).map((f) => f.t), [1000, 4000, 5000, 6000]);
  // Among them, with one held already and one from before the last the server had.
  const mixed = holdFixes(held, [fix(3000), fix(4000, 9), fix(2000), fix(500)], 900);
  assert.deepEqual(mixed.map((f) => f.t), [1000, 2000, 3000, 4000]);
  assert.equal(mixed[3].trip, 7, 'the one held first is kept');
  assert.equal(holdFixes(held, [fix(800)], 900), held, 'nothing new: the same list');
  // A long walk: the newest are kept.
  const walk = Array.from({ length: HELD_MAX + 10 }, (_, i) => fix(10_000 + i));
  const kept = holdFixes(held, walk, 0);
  assert.equal(kept.length, HELD_MAX);
  assert.equal(kept[kept.length - 1].t, 10_000 + HELD_MAX + 9);
});

test("the app's recording is read back as fixes for its trip, leaving out anything broken", () => {
  const r = parseRecorded({
    trip: 1_765_000_000_000,
    recording: true,
    fixes: [
      { lat: 41.39, lng: 2.17, accuracy: 6, t: 3000 },
      { lat: 41.38, lng: 2.16, accuracy: 9.5, t: 2000 },
      { lat: 'x', lng: 2.16, accuracy: 9, t: 2500 },
      { lat: 95, lng: 2.16, accuracy: 9, t: 2600 },
      { lat: 41.38, lng: 2.16, accuracy: -1, t: 2700 },
      null,
    ],
  });
  assert.deepEqual(r, {
    trip: 1_765_000_000_000,
    recording: true,
    fixes: [
      { lat: 41.38, lng: 2.16, accuracy: 9.5, simulated: false, t: 2000, trip: 1_765_000_000_000 },
      { lat: 41.39, lng: 2.17, accuracy: 6, simulated: false, t: 3000, trip: 1_765_000_000_000 },
    ],
    drawn: [],
    sent: null,
  });
  // Stopped by itself, and why; an unknown reason or nothing at all reads as nothing.
  const none = { fixes: [], drawn: [], sent: null };
  assert.deepEqual(parseRecorded({ trip: 5, recording: false, stopped: 'still', fixes: [] }), { trip: 5, recording: false, stopped: 'still', ...none });
  assert.deepEqual(parseRecorded({ trip: 5, stopped: 'bored' }), { trip: 5, recording: false, ...none });
  assert.deepEqual(parseRecorded(null), { trip: 0, recording: false, ...none });
  for (const reason of ['still', 'time', 'full', 'denied'] as const) assert.match(stoppedText(reason), /^Drawing stopped/);
});

test('what the app sent the server itself comes back: what it drew, and the last fix the server has', () => {
  const r = parseRecorded({
    trip: 7,
    recording: true,
    fixes: [{ lat: 41.39, lng: 2.17, accuracy: 6, t: 9000 }],
    drawn: [
      { painted: 1, meters: 13, path: [10, 20, 11, 20] },
      { painted: 5, meters: 13, loops: 1, filled: 4, path: [11, 20, 12, 20] },
      { painted: 0, meters: 0, path: [12, 20], restart: true, note: 'not needed' },
      { painted: 'x', meters: 1 },
      { painted: 1, meters: 2, path: [1, 2, 3] },
      null,
    ],
    sent: { lat: 41.38, lng: 2.16, accuracy: 5, t: 8000 },
  });
  assert.deepEqual(r.drawn, [
    { painted: 1, meters: 13, path: [10, 20, 11, 20] },
    { painted: 5, meters: 13, loops: 1, filled: 4, path: [11, 20, 12, 20] },
    { painted: 0, meters: 0, path: [12, 20], restart: true },
    { painted: 1, meters: 2 },
  ]);
  assert.deepEqual(r.sent, { lat: 41.38, lng: 2.16, accuracy: 5, simulated: false, t: 8000, trip: 7 });
  assert.equal(parseRecorded({ trip: 7, sent: { lat: 41, lng: 2 } }).sent, null);
  // Counted toward the trip: pixels, metres, and loops that took something.
  assert.deepEqual(addSteps({ painted: 10, meters: 100, loops: 1 }, r.drawn), { painted: 17, meters: 128, loops: 2 });
  // A big loop (filled in the background) counts once it is done, not here.
  assert.deepEqual(addSteps({ painted: 0, meters: 0, loops: 0 }, [{ painted: 3, meters: 13, loops: 1, filled: 0, filling: 30_000, bigLoops: 1 }]), {
    painted: 3,
    meters: 13,
    loops: 0,
  });
});

test('taking what the app recorded: the server goes on from the last fix the app sent, then what it held', () => {
  const held = [fix(1000), fix(2000), fix(3000)];
  const taken = (sent: Fix | null, fixes: Fix[]) =>
    afterRecorded(held, fix(500), { trip: 7, recording: true, fixes, drawn: [], sent });
  // The app sent up to 4 s (what the page held included): what's left is what it couldn't send.
  const after = taken(fix(4000), [fix(5000), fix(6000)]);
  assert.deepEqual([after.last?.t, after.held.map((f) => f.t)], [4000, [5000, 6000]]);
  // It sent up to 2 s: the page's own from after that go too, in order.
  const some = taken(fix(2000), [fix(2500), fix(3500)]);
  assert.deepEqual([some.last?.t, some.held.map((f) => f.t)], [2000, [2500, 3000, 3500]]);
  // It sent nothing (no signal all along): everything is held, from the page's last.
  const none = taken(null, [fix(4000)]);
  assert.deepEqual([none.last?.t, none.held.map((f) => f.t)], [500, [1000, 2000, 3000, 4000]]);
  // What it says the server has is older than what the page sent: the page's stands.
  assert.equal(afterRecorded(held, fix(2500), { trip: 7, recording: true, fixes: [], drawn: [], sent: fix(2000) }).last?.t, 2500);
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

test('a saved trip is read back while what it held back can still be sent', () => {
  const now = 1_800_000_000_000;
  const trip: SavedTrip = { user: 'wbk', at: now - 60_000, trip: 5, walk: { painted: 40, meters: 512, loops: 1 }, held: [fix(now - 70_000, 5)], last: fix(now - 80_000, 5), trail: [[1, 2, 2, 2]] };
  assert.deepEqual(parseTrip(JSON.stringify(trip), now), trip);
  // Saved before the trail highlight: none.
  const { trail: _, ...older } = trip;
  assert.deepEqual(parseTrip(JSON.stringify(older), now), { ...trip, trail: [] });
  assert.deepEqual(parseTrip(JSON.stringify({ ...trip, last: null, held: [] }), now), { ...trip, last: null, held: [] });
  // Hours later (the app recorded the walk meanwhile, say): still there.
  assert.deepEqual(parseTrip(JSON.stringify({ ...trip, at: now - 5 * 3_600_000 }), now), { ...trip, at: now - 5 * 3_600_000 });
  // Too old, from the future, missing or broken.
  assert.equal(parseTrip(JSON.stringify({ ...trip, at: now - LATE_FIX_MAX_MS - 1 }), now), null);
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
