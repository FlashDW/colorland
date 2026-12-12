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

const { config } = await import('./config.js');
const { createApp } = await import('./app.js');
const { overpassProvider } = await import('./neighbourhoods.js');
const { LEGACY_DB_PATH, copyDatabaseOnce } = await import('./storage.js');

if (copyDatabaseOnce(LEGACY_DB_PATH, config.dbPath)) {
  console.log(`Moved the game data to ${config.dbPath} (the old copy in ${LEGACY_DB_PATH} is kept as a backup).`);
}

const app = createApp({
  ...config,
  hoodProvider: config.neighbourhoods ? overpassProvider() : null,
  staticDir: 'dist',
});
const port = await app.listen();
console.log(
  `Colorland server on http://localhost:${port}  (grid level ${config.gridLevel}, ` +
    `${config.isProd ? 'production' : 'development'}, testing tools ${
      config.devLocationAllowed ? 'ON' : config.localTools ? 'on this computer only' : 'OFF'
    })`,
);
console.log(`Game data: ${resolve(config.dbPath)}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => app.close().then(() => process.exit(0)));
}
