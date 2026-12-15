/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig({
  // Harness bound only (assertions unchanged): the 5s Vitest default
  // starves integration tests that spawn PTYs / python / fetch on a loaded
  // machine (load ~20 observed). Explicit per-test timeouts still win.
  test: { testTimeout: 30000 },
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        // Long-lived vendor chunks: parse/compile once, cache across deploys,
        // and let the browser parse them in parallel with app code. The
        // markdown renderer is already its own lazy chunk (lazyMarkdown.tsx).
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (/framer-motion|motion-dom|motion-utils/.test(id)) return 'vendor-motion';
          if (/\.\/(react|react-dom|scheduler)\//.test(id) || id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) return 'vendor-react';
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3100',
        changeOrigin: true,
      },
      '/trpc': {
        target: 'http://localhost:3100',
        changeOrigin: true,
      },
      '/uploads': {
        target: 'http://localhost:3100',
        changeOrigin: true,
      },
    },
  },
});
