import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Settings from a .env file, if there is one (see .env.example).
if (existsSync('.env')) process.loadEnvFile('.env');
// Cross-platform setup (no shell-specific env syntax in package.json scripts).
if (process.argv.includes('--production')) process.env.NODE_ENV = 'production';
// node:sqlite prints an "experimental" warning on every start; hide just that one.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') console.warn(w);
});

const { config, onRailway } = await import('./config.js');
const { createApp, OWNER } = await import('./app.js');
const { overpassProvider } = await import('./neighbourhoods.js');
const { nominatim } = await import('./places.js');
const { LEGACY_DB_PATH, backupDatabase, copyDatabaseOnce, moveRenamedDatabase, oldDefaultDbPath } = await import('./storage.js');

// The game was called Colorland, and so was its database.
const oldDbPath = oldDefaultDbPath();
if (oldDbPath) {
  const db = moveRenamedDatabase(oldDbPath, config.dbPath);
  if (db.moved) console.log(`Renamed the game data: ${oldDbPath} → ${config.dbPath}`);
  else if (db.path !== config.dbPath) {
    console.warn(`The game data stays in ${oldDbPath} for now: it couldn't be renamed (is another server using it?).`);
    config.dbPath = db.path;
  }
}
if (copyDatabaseOnce(LEGACY_DB_PATH, config.dbPath)) {
  console.log(`Moved the game data to ${config.dbPath} (the old copy in ${LEGACY_DB_PATH} is kept as a backup).`);
}

const { logMailer, resendMailer } = await import('./mail.js');
// Email goes through Resend when it is set up; in development the links are written to this log.
const mailer = config.resendApiKey && config.mailFrom ? resendMailer(config.resendApiKey, config.mailFrom) : config.isProd ? null : logMailer;
const app = createApp({
  ...config,
  mailer,
  hoodProvider: config.neighbourhoods ? overpassProvider() : null,
  ...(config.places && (({ place, shape }) => ({ placeProvider: place, shapeProvider: shape }))(nominatim())),
  staticDir: 'dist',
});
const port = await app.listen();
console.log(
  `paper.irl server on http://localhost:${port}  (grid level ${config.gridLevel}, ` +
    `${config.isProd ? 'production' : 'development'}, testing tools ${
      config.devLocationAllowed ? 'ON' : config.localTools ? 'on this computer only' : 'OFF'
    })`,
);
console.log(`Game data: ${resolve(config.dbPath)}`);
console.log(
  `Sign-in: email ${
    mailer && (config.publicUrl || !config.isProd)
      ? `on (${config.resendApiKey ? 'Resend' : 'links written to this log'})`
      : config.resendApiKey && config.mailFrom
        ? 'off (set PUBLIC_URL, for the links in emails)'
        : 'off (set RESEND_API_KEY and MAIL_FROM)'
  }, Google ${config.googleClientId ? 'on' : 'off'}, Apple ${config.appleClientId ? 'on' : 'off'}`,
);
const testers = config.locationTesters?.map((u) => u.trim()).filter(Boolean) ?? [`${OWNER.username} (the owner's account)`];
if (testers.length) console.log(`Setting the location by hand is allowed for: ${testers.join(', ')}`);
const admins = config.admins?.map((u) => u.trim()).filter(Boolean) ?? [`${OWNER.username} (the owner's account)`];
if (admins.length) console.log(`Looking after the game (reports, renaming, removing players): ${admins.join(', ')}`);
const rawMin = process.env.MIN_APP_VERSION?.trim();
if (rawMin && !config.minAppVersion) console.warn(`MIN_APP_VERSION should be a version like 1.1, not "${rawMin}": every app version plays.`);
if (process.env.APP_STORE_URL?.trim() && !config.appStoreUrl) console.warn('APP_STORE_URL should be an https:// address: left out.');
if (config.minAppVersion) {
  console.log(
    `iPhone apps older than ${config.minAppVersion} ask the player to update` +
      (config.appStoreUrl ? ', with a button to the App Store.' : ' (set APP_STORE_URL for a button to the App Store).'),
  );
}
if (onRailway && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DB_PATH) {
  console.warn(
    '\n*** WARNING: this Railway service has no volume, so the game data is wiped every time the ' +
      'site updates or restarts.\n*** In Railway, attach a volume to this service (mount path /data).\n',
  );
}
// A copy of the database each day (kept next to it, in "backups"), checked hourly.
const backup = () => {
  try {
    const file = backupDatabase(config.dbPath, config.backups);
    if (file) console.log(`Saved today's backup of the game data: ${resolve(file)}`);
  } catch (e) {
    console.warn(`[backup] could not save a backup: ${(e as Error).message}`);
  }
};
backup();
setInterval(backup, 3600_000).unref();
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => app.close().then(() => process.exit(0)));
}
