import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The extractor worker is an ES module: it reads import.meta.env.BASE_URL to locate the
  // wasm assets, which a classic (IIFE) worker bundle cannot provide.
  worker: { format: 'es' },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3456',
        changeOrigin: true,
      },
      '/assets': {
        target: 'http://127.0.0.1:3456',
        changeOrigin: true,
      },
    },
  },
});
