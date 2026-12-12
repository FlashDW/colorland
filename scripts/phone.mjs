// One-command phone play: builds the game, starts the server, opens a free HTTPS tunnel
// (Cloudflare quick tunnel) and prints a QR code to scan with your phone.
// Everything is also written to colorland-log.txt so errors can be read after the window closes.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import qrcode from 'qrcode-terminal';

const PORT = 3001;
const LOG = 'colorland-log.txt';
const isWin = process.platform === 'win32';
const children = [];

writeFileSync(LOG, `Colorland phone launcher — ${new Date().toString()}\n\n`);
const toFile = (text) => {
  try { appendFileSync(LOG, text); } catch {}
};
const say = (text = '') => { console.log(text); toFile(text + '\n'); };
const fail = (text) => {
  console.error('\n' + text);
  toFile('\nERROR: ' + text + '\n');
  stopAll(1);
};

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
  if (!isWin) return null;
  // Installers update PATH only for newly started programs, so also look in the usual places.
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    join(local, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
  ];
  const pkgs = join(local, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const d of readdirSync(pkgs)) {
      if (d.toLowerCase().startsWith('cloudflare.cloudflared')) candidates.push(join(pkgs, d, 'cloudflared.exe'));
    }
  } catch {}
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** Runs a command, showing its output and copying it to the log. */
function run(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: true, ...opts });
  const forward = (stream) => (buf) => { stream.write(buf); toFile(String(buf)); };
  child.stdout.on('data', forward(process.stdout));
  child.stderr.on('data', forward(process.stderr));
  return child;
}

async function colorlandRunning() {
  try {
    const r = await fetch(`http://localhost:${PORT}/api/config`);
    return r.ok;
  } catch {
    return false;
  }
}

say(`Node ${process.version} on ${process.platform}`);

const cloudflared = findCloudflared();
if (!cloudflared) {
  fail(isWin
    ? 'The Cloudflare tunnel tool (cloudflared) is not installed.\nInstall it by running:  winget install --id Cloudflare.cloudflared'
    : 'cloudflared is not installed. See https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
}
say(`Using cloudflared: ${cloudflared}`);

if (await colorlandRunning()) {
  say('\nColorland is already running on this computer — reusing it.');
} else {
  say('\nBuilding Colorland…');
  const code = await new Promise((res) => run('npm', ['run', 'build']).on('exit', res));
  if (code !== 0) fail('Building the game failed (see the messages above).');

  say('\nStarting the game server…');
  const server = run('npm', ['start']);
  children.push(server);
  server.on('exit', (c) => fail(`The game server stopped unexpectedly (code ${c}). If another Colorland window is open, close it and try again.`));
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    up = await colorlandRunning();
  }
  if (!up) fail('The game server did not start within 60 seconds.');
}

say('Opening a secure link for your phone…');
const tunnel = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.push(tunnel);
tunnel.on('error', (e) => fail(`Could not start cloudflared: ${e.message}`));
let shown = false;
const onOutput = (buf) => {
  toFile(String(buf));
  const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (!m || shown) return;
  shown = true;
  const url = m[0];
  say('\n────────────────────────────────────────────────────────');
  say('  Colorland is ready. Scan this with your phone camera:\n');
  qrcode.generate(url, { small: true }, (q) => say(q.replace(/^/gm, '  ')));
  say(`  or open:  ${url}\n`);
  say('  (If the page does not load yet, wait ~30 seconds and refresh.)');
  say('  Keep this window open while you play. Close it to stop the game.');
  say('────────────────────────────────────────────────────────\n');
};
tunnel.stdout.on('data', onOutput);
tunnel.stderr.on('data', onOutput);
tunnel.on('exit', (code) => fail(`The secure link (cloudflared) closed unexpectedly (code ${code}).`));
setTimeout(() => {
  if (!shown) say('Still waiting for Cloudflare… check your internet connection.');
}, 30_000);
