import { config } from './config.js';
import { createApp } from './app.js';

const app = createApp({ ...config, staticDir: 'dist' });
const port = await app.listen();
console.log(
  `Colorland server on http://localhost:${port}  (grid level ${config.gridLevel}, ` +
    `${config.isProd ? 'production' : 'development'}, simulated location ${config.devLocationAllowed ? 'ON' : 'OFF'})`,
);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => app.close().then(() => process.exit(0)));
}
