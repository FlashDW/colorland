import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = `http://localhost:${process.env.PORT ?? 3001}`;

export default defineConfig({
  root: 'client',
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    // Lets "Play on phone" share a running development server through its Cloudflare link.
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/api': target,
      '/tiles': target,
      '/privacy': target,
      '/terms': target,
      '/support': target,
      '/socket.io': { target, ws: true },
    },
  },
  build: { outDir: '../dist', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
