// One-command phone play: builds the game, starts the server, opens a free HTTPS tunnel
// (Cloudflare quick tunnel) and prints a QR code to scan with your phone.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import qrcode from 'qrcode-terminal';

const PORT = 3001;
const isWin = process.platform === 'win32';
const children = [];

function stopAll(code = 0) {
  for (const c of children) {
    if (c.exitCode !== null) continue;
    if (isWin) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill('SIGTERM');
  }
  process.exit(code);
}
process.on('SIGINT', () => stopAll());
process.on('SIGTERM', () => stopAll());

function findCloudflared() {
  const probe = spawnSync(isWin ? 'where' : 'which', ['cloudflared'], { encoding: 'utf8' });
  if (probe.status === 0) return 'cloudflared';
  // winget installs here, but the PATH only updates in new terminal windows.
  for (const p of [
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

const cloudflared = findCloudflared();
if (!cloudflared) {
  console.error('\nCloudflare tunnel (cloudflared) is not installed.');
  console.error(isWin
    ? 'Install it with:  winget install --id Cloudflare.cloudflared\n'
    : 'See https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n');
  process.exit(1);
}

console.log('\nBuilding Colorland…');
if (spawnSync('npm', ['run', 'build'], { stdio: 'inherit', shell: true }).status !== 0) {
  console.error('\nBuild failed.');
  process.exit(1);
}

console.log('\nStarting the game server…');
const server = spawn('npm', ['start'], { stdio: ['ignore', 'pipe', 'inherit'], shell: true });
children.push(server);
server.stdout.on('data', () => {}); // keep the pipe drained
server.on('exit', (code) => {
  console.error(`\nThe game server stopped (code ${code}).`);
  stopAll(1);
});

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/api/config`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error('\nThe game server did not start. Is something else using port 3001?');
  stopAll(1);
}
await waitForServer();

console.log('Opening a secure link for your phone…');
const tunnel = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.push(tunnel);
let shown = false;
const onOutput = (buf) => {
  const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (!m || shown) return;
  shown = true;
  const url = m[0];
  console.log('\n────────────────────────────────────────────────────────');
  console.log('  Colorland is ready. Scan this with your phone camera:\n');
  qrcode.generate(url, { small: true }, (q) => console.log(q.replace(/^/gm, '  ')));
  console.log(`  or open:  ${url}\n`);
  console.log('  (If the page does not load yet, wait ~30 seconds and refresh.)');
  console.log('  Keep this window open while you play. Close it to stop the game.');
  console.log('────────────────────────────────────────────────────────\n');
};
tunnel.stdout.on('data', onOutput);
tunnel.stderr.on('data', onOutput);
tunnel.on('exit', (code) => {
  console.error(`\nThe secure link closed (code ${code}).`);
  stopAll(1);
});
setTimeout(() => {
  if (!shown) console.log('Still waiting for Cloudflare… check your internet connection.');
}, 30_000);
