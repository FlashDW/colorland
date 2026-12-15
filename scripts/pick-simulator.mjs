// Picks the iPhone simulator for the iOS workflow's launch check: the newest iOS, and on it the
// biggest, newest iPhone (a Pro Max takes screenshots the size the App Store asks for).
// Reads `xcrun simctl list devices available -j` on stdin; prints "<udid> <name>", or nothing.
import { readFileSync } from 'node:fs';

const { devices = {} } = JSON.parse(readFileSync(0, 'utf8'));
const version = (runtime) => (runtime.match(/\.iOS-(\d+)-(\d+)/) ?? []).slice(1).map(Number);
const newer = (a, b) => a[0] - b[0] || a[1] - b[1];
const size = (name) => (/Pro Max/.test(name) ? 2 : /Plus/.test(name) ? 1 : 0);
const model = (name) => Number(name.match(/^iPhone (\d+)/)?.[1] ?? 0);

const runtimes = Object.keys(devices)
  .filter((r) => version(r).length && devices[r].some((d) => d.isAvailable !== false && /^iPhone/.test(d.name)))
  .sort((a, b) => newer(version(a), version(b)));
const newest = runtimes.at(-1);
if (newest) {
  const phones = devices[newest].filter((d) => d.isAvailable !== false && /^iPhone/.test(d.name));
  phones.sort((a, b) => size(a.name) - size(b.name) || model(a.name) - model(b.name));
  const pick = phones.at(-1);
  console.log(`${pick.udid} ${pick.name}`);
}
