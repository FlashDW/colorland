// Makes the private key that signs the iPhone app for the App Store (see docs/APP_STORE.md).
//
//   npm run ios:key            make the key (or show where it is, if it was made before)
//   npm run ios:key -- --new   make a new one; the old file is kept, renamed
//
// The key is saved in your home folder, outside this project, so it can never be committed. Its
// whole text goes into the GitHub secret IOS_SIGNING_KEY. The "iOS app" workflow then asks Apple for
// a distribution certificate for it the first time it uploads, and reuses that certificate after.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const folder = process.env.PAPERIRL_KEY_DIR || homedir();
const file = join(folder, 'paper.irl app signing key.txt');
// Made while the game was called Colorland: the same key, under the new name.
const oldFile = join(folder, 'Colorland app signing key.txt');
if (!existsSync(file) && existsSync(oldFile)) renameSync(oldFile, file);
const fresh = process.argv.includes('--new');
const made = !existsSync(file) || fresh;

if (made) {
  if (existsSync(file)) renameSync(file, file.replace(/\.txt$/, ` (old, ${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}).txt`));
  // RSA 2048 in PKCS #1 PEM: what Apple's certificate requests use.
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  writeFileSync(file, privateKey, { mode: 0o600, flag: 'wx' });
}

let secrets = 'your repository on GitHub → Settings → Secrets and variables → Actions → New repository secret';
try {
  const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const repo = origin.match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1];
  if (repo) secrets = `https://github.com/${repo}/settings/secrets/actions/new`;
} catch {}

console.log(`
${made ? 'Made the key' : 'You already have a key'} that signs the paper.irl iPhone app:

  ${file}

To give it to GitHub:
  1. Open ${secrets}
  2. Name: IOS_SIGNING_KEY
  3. Secret: everything in that file, from -----BEGIN RSA PRIVATE KEY----- to -----END RSA PRIVATE KEY-----
  4. Click "Add secret".

Keep the file private: with your Apple account's certificate it can sign apps as you. If it is ever
lost or shared, revoke the certificate at developer.apple.com and make a new key with
  npm run ios:key -- --new
`);

// Open it, ready to copy.
const open =
  process.platform === 'win32' ? ['notepad.exe', [file]] : process.platform === 'darwin' ? ['open', ['-e', file]] : null;
if (open && !process.env.PAPERIRL_KEY_DIR) {
  try {
    spawn(open[0], open[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {}
}
