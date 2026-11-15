import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from '../daemon/package.json' with { type: 'json' };

const daemon = process.env.CCREMOTE_DAEMON ?? 'http://127.0.0.1:18765';

export default defineConfig({
  plugins: [react()],
  define: { 'import.meta.env.VITE_CCREMOTE_VERSION': JSON.stringify(pkg.version) },
  server: {
    port: 5173,
    proxy: {
      '/api': daemon,
      '/ws': { target: daemon.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
});
