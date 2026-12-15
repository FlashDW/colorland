// For the iOS workflow, after it opens the app in the simulator: is the game's first screen there?
// A new player first sees the sign-up card, a big white card over the map, so a good part of the
// screen is white; and no one color covers nearly all of it (a blank page, or still the launch
// screen). Prints both measures, and exits with 1 if either is off.
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const { data, width, height } = PNG.sync.read(readFileSync(process.argv[2]));
const counts = new Map();
let white = 0;
for (let i = 0; i < data.length; i += 4) {
  const color = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
  counts.set(color, (counts.get(color) ?? 0) + 1);
  if (data[i] >= 240 && data[i + 1] >= 240 && data[i + 2] >= 240) white++;
}
let most = 0;
for (const n of counts.values()) most = Math.max(most, n);
const pixels = width * height;
const share = most / pixels;
const whiteShare = white / pixels;
const pct = (x) => `${Math.round(x * 100)}%`;
console.log(`${width} × ${height}, ${counts.size} colors; the commonest covers ${pct(share)} of the screen; white: ${pct(whiteShare)}`);
// Measured: the first screen, commonest about 60% and white 60 to 80%; the launch screen 98% and no
// white; a blank page 94 to 100%; a page that never finished drawing (no card) 0 to 2% white.
if (share > 0.9 || whiteShare < 0.2) process.exit(1);
