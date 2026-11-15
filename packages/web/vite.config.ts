import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const daemon = process.env.CCREMOTE_DAEMON ?? 'http://127.0.0.1:18765';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': daemon,
      '/ws': { target: daemon.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
});
