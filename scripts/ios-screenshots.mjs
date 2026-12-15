// Makes App Store screenshots from ones taken on any iPhone (see docs/APP_STORE.md, step 9).
//
//   npm run ios:screenshots -- "C:\path\to\the\folder"
//
// Apple wants the 6.9-inch size, exactly 1320 × 2868 pixels, upright. Every .png in the folder is
// scaled to cover that size (keeping its shape) and centred, trimming the few pixels that don't
// fit, and saved without transparency in a "For the App Store" folder inside it.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';

const W = 1320;
const H = 2868;

const dir = process.argv[2];
if (!dir) {
  console.log('Which folder are the screenshots in?\n  npm run ios:screenshots -- "C:\\path\\to\\the\\folder"');
  process.exit(1);
}
let names, others;
try {
  const all = readdirSync(dir);
  names = all.filter((n) => /\.png$/i.test(n));
  others = all.filter((n) => /\.(jpe?g|heic|heif)$/i.test(n));
} catch {
  console.log(`Can't open the folder ${dir}`);
  process.exit(1);
}
if (!names.length) {
  console.log(`No .png pictures in ${dir}. (iPhone screenshots are .png; copy the originals, not .jpg or .heic versions.)`);
  process.exit(1);
}
const out = join(dir, 'For the App Store');
mkdirSync(out, { recursive: true });

/** The picture scaled by `s` and cropped to W × H around its centre, as RGBA. */
function fit(src, s) {
  const dst = Buffer.alloc(W * H * 4);
  const offX = (src.width * s - W) / 2;
  const offY = (src.height * s - H) / 2;
  const at = (x, y, c) => src.data[(y * src.width + x) * 4 + c];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (s >= 1) {
        // Bilinear, between the four source pixels around this one's centre.
        const sx = Math.min(src.width - 1, Math.max(0, (x + 0.5 + offX) / s - 0.5));
        const sy = Math.min(src.height - 1, Math.max(0, (y + 0.5 + offY) / s - 0.5));
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(src.width - 1, x0 + 1), y1 = Math.min(src.height - 1, y0 + 1);
        const fx = sx - x0, fy = sy - y0;
        for (let c = 0; c < 4; c++) {
          const top = at(x0, y0, c) * (1 - fx) + at(x1, y0, c) * fx;
          const bottom = at(x0, y1, c) * (1 - fx) + at(x1, y1, c) * fx;
          dst[i + c] = Math.round(top * (1 - fy) + bottom * fy);
        }
      } else {
        // Smaller: the average of the source pixels this one covers.
        const ax = Math.floor((x + offX) / s), bx = Math.max(ax + 1, Math.floor((x + 1 + offX) / s));
        const ay = Math.floor((y + offY) / s), by = Math.max(ay + 1, Math.floor((y + 1 + offY) / s));
        const sum = [0, 0, 0, 0];
        let n = 0;
        for (let yy = Math.max(0, ay); yy < Math.min(src.height, by); yy++) {
          for (let xx = Math.max(0, ax); xx < Math.min(src.width, bx); xx++) {
            for (let c = 0; c < 4; c++) sum[c] += at(xx, yy, c);
            n++;
          }
        }
        for (let c = 0; c < 4; c++) dst[i + c] = n ? Math.round(sum[c] / n) : 255;
      }
    }
  }
  return dst;
}

let made = 0;
for (const name of names) {
  let src;
  try {
    src = PNG.sync.read(readFileSync(join(dir, name)));
  } catch {
    console.log(`  skipped ${name}: not a picture this can read`);
    continue;
  }
  if (src.width > src.height) {
    console.log(`  skipped ${name}: it's sideways (${src.width} × ${src.height}); the game is played upright`);
    continue;
  }
  const s = Math.max(W / src.width, H / src.height);
  const png = new PNG({ width: W, height: H });
  png.data = fit(src, s);
  // No transparency: App Store screenshots are flat RGB.
  writeFileSync(join(out, name), PNG.sync.write(png, { colorType: 2, bgColor: { red: 255, green: 255, blue: 255 } }));
  console.log(`  ${name}: ${src.width} × ${src.height} → ${W} × ${H}`);
  made++;
}
for (const name of others) console.log(`  skipped ${name}: only .png pictures (iPhone screenshots are .png; copy the originals)`);
console.log(made ? `\n${made} screenshot${made === 1 ? '' : 's'} ready in ${out}` : '\nNo screenshots were made.');
