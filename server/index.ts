import { existsSync } from 'node:fs';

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
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => app.close().then(() => process.exit(0)));
}
