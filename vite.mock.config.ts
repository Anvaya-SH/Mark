import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5199,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://127.0.0.1:3199', changeOrigin: true },
      '/uploads': { target: 'http://127.0.0.1:3199', changeOrigin: true },
    },
  },
});