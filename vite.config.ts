import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = `http://localhost:${process.env.PORT ?? 3001}`;

export default defineConfig(({ mode }) => ({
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
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    // The iPhone app (npm run app:build) runs on iOS 16.4 and later (IPHONEOS_DEPLOYMENT_TARGET in
    // ios/App/App.xcodeproj): its code must be readable by that iOS's WebKit, whatever Vite's own
    // default becomes. Change both together.
    ...(mode === 'app' ? { target: ['ios16.4', 'safari16.4'] } : {}),
  },
}));
