// Starts paper.irl for playing.
//
//   node scripts/launch.mjs computer   play in this computer's browser
//   node scripts/launch.mjs phone      also open a free HTTPS link (Cloudflare quick tunnel) + QR code
//
// Both share one game server, so the two "Play" windows can be open at the same time. Whichever
// window is still open keeps the server running: close one and the other takes over within seconds.
// The browser on this computer keeps the testing tools (simulated location, Wi-Fi-grade accuracy);
// anyone coming in through the phone link gets the normal rules.
// Everything is also written to a log file so errors can be read after the window closes.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import qrcode from 'qrcode-terminal';

const mode = process.argv[2] === 'phone' ? 'phone' : 'computer';
// 5173 is the address this computer's browser has always used for paper.irl, so it stays signed in.
const PORT = Number(process.env.PORT ?? 5173);
const LOCAL = `http://localhost:${PORT}`;
const LOG = mode === 'phone' ? 'paperirl-log.txt' : 'paperirl-computer-log.txt';
const isWin = process.platform === 'win32';

// ── Output ───────────────────────────────────────────────────────────────────────────────────────
// (The logs from when the game was called Colorland.)
for (const old of ['colorland-log.txt', 'colorland-computer-log.txt']) rmSync(old, { force: true });
writeFileSync(LOG, `paper.irl ${mode} launcher, ${new Date().toString()}\n\n`);
const toFile = (text) => {
  try {
    appendFileSync(LOG, text);
  } catch {}
};
const say = (text = '') => {
  console.log(text);
  toFile(text + '\n');
};
const fail = (text) => {
  console.error('\n' + text);
  toFile('\nERROR: ' + text + '\n');
  stopAll(1);
};
const line = '─'.repeat(60);

// ── Child processes ──────────────────────────────────────────────────────────────────────────────
let stopping = false;
const children = new Set();
function stopAll(code = 0) {
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => stopAll());

/** Runs a program (no shell), showing its output and copying it to the log. */
function run(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  children.add(child);
  child.on('exit', () => children.delete(child));
  const forward = (stream) => (buf) => {
    stream.write(buf);
    toFile(String(buf));
  };
  child.stdout.on('data', forward(process.stdout));
  child.stderr.on('data', forward(process.stderr));
  return child;
}
const finished = (child) =>
  new Promise((res) => {
    child.on('error', () => res(-1));
    child.on('exit', (code) => res(code ?? -1));
  });

// ── Build (only when the game's files changed since the last build) ──────────────────────────────
function newest(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.mtimeMs;
  let t = 0;
  for (const name of readdirSync(path)) if (name !== 'node_modules') t = Math.max(t, newest(join(path, name)));
  return t;
}
async function buildIfNeeded() {
  const built = newest(join('dist', 'index.html'));
  const sources = Math.max(...['client', 'shared', 'vite.config.ts', 'package-lock.json'].map(newest));
  if (built && built >= sources) return;
  say('Building the game (this takes a moment after each update)...');
  const code = await finished(run(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), 'build']));
  if (code !== 0) fail('Building the game failed (see the messages above).');
}

// ── Game server ──────────────────────────────────────────────────────────────────────────────────
async function gameRunning() {
  try {
    const r = await fetch(`${LOCAL}/api/config`, { signal: AbortSignal.timeout(2000) });
    return r.ok && typeof (await r.json()).gridLevel === 'number';
  } catch {
    return false;
  }
}

let server = null; // the server this window started, while it runs
let portTaken = false;
let starts = [];
function startServer() {
  starts = [...starts.filter((t) => Date.now() - t < 120_000), Date.now()];
  const child = run(
    process.execPath,
    ['--import', 'tsx', join('server', 'index.ts'), '--production', '--local-tools'],
    { env: { ...process.env, PORT: String(PORT) } },
  );
  child.stderr.on('data', (buf) => {
    if (String(buf).includes('EADDRINUSE')) portTaken = true;
  });
  child.on('error', (e) => fail(`Could not start the game server: ${e.message}`));
  child.on('exit', (code) => {
    if (server === child) server = null;
    if (!stopping && !portTaken) say(`\nThe game server stopped (code ${code}).`);
  });
  server = child;
}

/** Waits for a paper.irl server on the port: ours, or (if two windows raced) the other window's. */
async function waitForServer(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await gameRunning()) return true;
    if (!server) return gameRunning(); // ours stopped: maybe the other window's took the port
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function ensureServer() {
  if (await gameRunning()) {
    say('paper.irl is already running on this computer, sharing it.');
    return;
  }
  say('Starting the game server...');
  portTaken = false;
  startServer();
  if (await waitForServer(90_000)) return;
  if (portTaken) {
    fail(
      `Another program is already using port ${PORT}, so paper.irl cannot start.\n` +
        `Close that program (or restart the computer) and try again.`,
    );
  }
  fail('The game server did not start (see the messages above).');
}

/** Restarts the server if the window that was running it was closed. */
function keepServerAlive() {
  let misses = 0;
  let busy = false;
  setInterval(async () => {
    if (busy || stopping) return;
    busy = true;
    try {
      if (await gameRunning()) {
        misses = 0;
        return;
      }
      if (++misses < 2 || server) return; // one slow answer is fine; ours may still be starting
      if (starts.length >= 3 && Date.now() - starts[0] < 120_000) {
        fail('The game server keeps stopping (see the messages above).');
      }
      say('\nThe game server is not running (was the other paper.irl window closed?). Restarting it...');
      portTaken = false;
      startServer();
      if (await waitForServer(90_000)) say('Back up. Players reconnect by themselves.\n');
    } finally {
      busy = false;
    }
  }, 3000);
}

// ── Browser and phone link ───────────────────────────────────────────────────────────────────────
function openBrowser(url) {
  const [cmd, args] = isWin
    ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: isWin });
    c.on('error', () => say(`Open ${url} in your browser.`));
    c.unref();
  } catch {
    say(`Open ${url} in your browser.`);
  }
}

function findCloudflared() {
  const dirs = (process.env.PATH ?? '').split(isWin ? ';' : ':').filter(Boolean);
  const exe = isWin ? 'cloudflared.exe' : 'cloudflared';
  const candidates = dirs.map((d) => join(d, exe));
  if (isWin) {
    // Installers update PATH only for newly started programs, so also look in the usual places.
    const local = process.env.LOCALAPPDATA ?? '';
    candidates.push(
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      join(local, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    );
    const pkgs = join(local, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of readdirSync(pkgs)) {
        if (d.toLowerCase().startsWith('cloudflare.cloudflared')) candidates.push(join(pkgs, d, 'cloudflared.exe'));
      }
    } catch {}
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

let tunnelStarts = [];
// Cloudflare limits how many free quick links one internet connection can open (HTTP 429). Retrying
// right away only extends the limit, so wait longer each time and keep the window open meanwhile.
const LIMITED_WAITS_S = [30, 60, 120, 300];
let limitedTries = 0;
function startTunnel(cloudflared) {
  tunnelStarts = [...tunnelStarts.filter((t) => Date.now() - t < 300_000), Date.now()];
  say('Opening a secure link for your phone...');
  let limited = false;
  const tunnel = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', LOCAL], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(tunnel);
  tunnel.on('error', (e) => fail(`Could not start cloudflared: ${e.message}`));
  let shown = false;
  const onOutput = (buf) => {
    toFile(String(buf));
    if (/status 429|Too Many Requests|Tunnelstore request failed/i.test(String(buf))) limited = true;
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (!m || shown) return;
    shown = true;
    limitedTries = 0;
    say('\n' + line);
    say('  paper.irl is ready. Scan this with your phone camera:\n');
    qrcode.generate(m[0], { small: true }, (q) => say(q.replace(/^/gm, '  ')));
    say(`  or open:  ${m[0]}`);
    say(`  On this computer:  ${LOCAL}\n`);
    say('  If the page does not load yet, wait about 30 seconds and refresh.');
    say('  The link is new each time, so phones log in with their username and password.');
    say('  Keep this window open while you play. Close it to stop the phone link.');
    say(line + '\n');
  };
  tunnel.stdout.on('data', onOutput);
  tunnel.stderr.on('data', onOutput);
  const slow = setTimeout(() => {
    if (!shown) say('Still waiting for Cloudflare... check your internet connection.');
  }, 30_000);
  tunnel.on('exit', (code) => {
    children.delete(tunnel);
    clearTimeout(slow);
    if (stopping) return;
    if (limited) {
      tunnelStarts = [];
      const wait = LIMITED_WAITS_S[Math.min(limitedTries++, LIMITED_WAITS_S.length - 1)];
      const when = wait < 60 ? `${wait} seconds` : `${wait / 60} minute${wait === 60 ? '' : 's'}`;
      say(
        `\nCloudflare is not handing out new free links to your internet connection right now (too many` +
          `\nrequests: it limits how often one connection can open them). This usually clears up within` +
          `\nminutes, sometimes an hour. Trying again in ${when}; leave this window open.` +
          `\nMeanwhile you can still play on this computer: ${LOCAL}`,
      );
      setTimeout(() => startTunnel(cloudflared), wait * 1000);
      return;
    }
    if (tunnelStarts.length >= 3) fail(`The secure link (cloudflared) keeps closing (code ${code}).`);
    say(`\nThe secure link closed (code ${code}). Opening a new one: the QR code will change.`);
    setTimeout(() => startTunnel(cloudflared), 2000);
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────────
say(`Node ${process.version} on ${process.platform}`);
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  fail(`paper.irl needs Node.js 22.13 or newer (this computer has ${process.version}).\nGet it from https://nodejs.org`);
}

let cloudflared = null;
if (mode === 'phone') {
  cloudflared = findCloudflared();
  if (!cloudflared) {
    fail(
      isWin
        ? 'The Cloudflare tunnel tool (cloudflared) is not installed.\nInstall it by running:  winget install --id Cloudflare.cloudflared'
        : 'cloudflared is not installed. See https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
    );
  }
  say(`Using cloudflared: ${cloudflared}`);
}

await buildIfNeeded();
await ensureServer();
keepServerAlive();

if (mode === 'phone') {
  startTunnel(cloudflared);
} else {
  openBrowser(LOCAL);
  say('\n' + line);
  say(`  paper.irl is open in your browser:  ${LOCAL}`);
  say('  Keep this window open while you play. Close it to stop the game.');
  say('  To play on your phone too, double-click "Play on phone".');
  say(line + '\n');
}
