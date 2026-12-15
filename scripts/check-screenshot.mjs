// For the iOS workflow, after it opens the app in the simulator: is something on the screen, or is
// it one flat color (a blank page, or still the launch screen)? Prints how varied the screenshot
// is, and exits with 1 if one color covers nearly all of it.
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const { data, width, height } = PNG.sync.read(readFileSync(process.argv[2]));
const counts = new Map();
for (let i = 0; i < data.length; i += 4) {
  const color = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
  counts.set(color, (counts.get(color) ?? 0) + 1);
}
let most = 0;
for (const n of counts.values()) most = Math.max(most, n);
const share = most / (width * height);
console.log(`${width} × ${height}, ${counts.size} colors; the commonest covers ${Math.round(share * 100)}% of the screen`);
// The game's first screen measures about 60%; the launch screen 98%; a blank page 94 to 100%.
if (share > 0.9) process.exit(1);
