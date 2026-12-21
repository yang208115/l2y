import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    hmr: process.env.L2Y_WEB_NO_HMR === '1' ? false : undefined,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4321',
        changeOrigin: true,
        ws: true,
      },
      '^/s(?:/|$)': {
        target: 'http://127.0.0.1:4321',
        changeOrigin: true,
      },
    },
  },
});
