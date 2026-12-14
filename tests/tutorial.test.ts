/** The tutorial's demo walk (client/src/tutorialDemo.ts): what it draws, and when. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoScene } from '../client/src/tutorialDemo.js';
import { TEAM_COLORS } from '../shared/protocol.js';

const at = { x: 1_000_000, y: 700_000 };
const scene = demoScene(at, 'green', 'red');
const { plan, parts } = scene;
/** The map at a time: each pixel's color, as the time-lapse would show it. */
const mapAt = (ms: number) => {
  const cells = new Map<string, number>();
  for (const [x, y, color] of plan.edits.slice(0, plan.countAt(ms))) cells.set(`${x - at.x},${y - at.y}`, color);
  return cells;
};
const count = (cells: Map<string, number>, color: number) => [...cells.values()].filter((c) => c === color).length;
const green = TEAM_COLORS.green;
const red = TEAM_COLORS.red;

test('the demo walk: the other team first, then the trail, then the loop floods in', () => {
  // Its parts follow one another.
  assert.equal(parts.move.to, parts.take.from);
  assert.equal(parts.take.to, parts.loop.from);
  assert.ok(parts.move.from < parts.move.to && parts.take.to < scene.closeAt && scene.closeAt < scene.floodedAt);
  assert.equal(parts.loop.to, plan.total);

  // At the start: only the other team's patch, and you on the pixel you stand on.
  const start = mapAt(0);
  assert.equal(count(start, red), 36);
  assert.equal(count(start, green), 0);
  assert.deepEqual(scene.walker(0), { x: at.x + 0.5, y: at.y + 0.5, heading: null, drawing: false });

  // Moving: a trail, up to the patch but not into it.
  const moved = mapAt(parts.move.to);
  assert.equal(count(moved, red), 36);
  assert.ok(count(moved, green) > 20);
  // Through the patch: its pixels on the trail change team.
  const through = mapAt(parts.take.to);
  assert.equal(count(through, red), 30);

  // The loop: the inside floods in at once, when it has.
  assert.equal(plan.fills.length, 1);
  assert.equal(plan.fillAt(scene.closeAt + 10), plan.fills[0]);
  assert.equal(mapAt(scene.floodedAt - 1).size, mapAt(scene.closeAt).size);
  const done = mapAt(plan.total);
  assert.equal(plan.countAt(plan.total), plan.edits.length);
  assert.equal(scene.filled, 120);
  assert.equal(count(done, red), 18, 'the part of the patch outside the loop stays');
  assert.equal(scene.taken, 36 - 18);
  assert.equal(count(done, green), 50 + 120);
  // Home again, where the loop closed (and the flood starts).
  assert.deepEqual(plan.fills[0].origin, [at.x + 0.5, at.y + 0.5]);
  assert.equal(scene.walker(plan.total).x, at.x + 0.5);
  assert.equal(scene.walker(plan.total).y, at.y + 0.5);
});

test('the demo walker moves smoothly from pixel to pixel, facing the way it goes', () => {
  const first = scene.walker(parts.move.from + 1000);
  assert.equal(first.heading, 0, 'north first');
  assert.equal(first.x, at.x + 0.5);
  assert.ok(first.y < at.y + 0.5 && first.y > at.y - 9);
  let last = scene.walker(parts.move.from);
  for (let ms = parts.move.from; ms <= plan.total; ms += 20) {
    const w = scene.walker(ms);
    assert.ok(Math.abs(w.x - last.x) + Math.abs(w.y - last.y) <= 1.01, `no jumps (at ${ms} ms)`);
    last = w;
  }
  // Everything it covers is inside the box the map is fitted to.
  for (const [x, y] of plan.edits) assert.ok(x >= scene.box.x0 && x <= scene.box.x1 && y >= scene.box.y0 && y <= scene.box.y1);
});
