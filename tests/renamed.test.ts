import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryOverOldNames } from '../client/src/renamed.js';

/** A browser's storage, as far as the game uses it. */
class FakeStorage implements Storage {
  items = new Map<string, string>();
  /** Room for this many items (a full storage throws, as browsers do). */
  constructor(private room = Infinity) {}
  get length() {
    return this.items.size;
  }
  key(i: number) {
    return [...this.items.keys()][i] ?? null;
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (!this.items.has(key) && this.items.size >= this.room) throw new Error('QuotaExceededError');
    this.items.set(key, String(value));
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  clear() {
    this.items.clear();
  }
}

test('what a browser saved while the game was called Colorland is carried over to the new names', () => {
  const local = new FakeStorage();
  local.setItem('colorland.token', 'abc');
  local.setItem('colorland.trip', '{"id":"t1"}');
  local.setItem('colorland.scope', 'city');
  local.setItem('paperirl.scope', 'world'); // set since: the newer one stays
  local.setItem('other.site.key', 'x');
  const session = new FakeStorage();
  session.setItem('colorland.browsing', '1');
  carryOverOldNames([local, session]);
  assert.deepEqual(Object.fromEntries(local.items), {
    'paperirl.token': 'abc',
    'paperirl.trip': '{"id":"t1"}',
    'paperirl.scope': 'world',
    'other.site.key': 'x',
  });
  assert.deepEqual(Object.fromEntries(session.items), { 'paperirl.browsing': '1' });
  carryOverOldNames([local, session]);
  assert.equal(local.length, 4, 'once');

  // A full storage still has room: the old item goes first.
  const full = new FakeStorage(1);
  full.setItem('colorland.token', 'abc');
  carryOverOldNames([full]);
  assert.deepEqual(Object.fromEntries(full.items), { 'paperirl.token': 'abc' });

  // A storage that refuses everything is left as it was.
  const broken = new FakeStorage();
  broken.setItem('colorland.token', 'abc');
  broken.setItem = () => {
    throw new Error('SecurityError');
  };
  broken.removeItem = () => {
    throw new Error('SecurityError');
  };
  carryOverOldNames([broken]);
  assert.deepEqual(Object.fromEntries(broken.items), { 'colorland.token': 'abc' });
});
