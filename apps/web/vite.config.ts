import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

function readRootEnv(): Record<string, string> {
  const envPath = fileURLToPath(new URL('../../.env', import.meta.url));
  if (!existsSync(envPath)) return {};
  const result: Record<string, string> = {};
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function parsePort(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

const dotEnv = readRootEnv();
const webPort = parsePort(process.env.L2Y_WEB_PORT ?? dotEnv.L2Y_WEB_PORT, 5173);
const serverPort = parsePort(process.env.L2Y_PORT ?? dotEnv.L2Y_PORT, 4321);
const rawHost = (process.env.L2Y_HOST ?? dotEnv.L2Y_HOST)?.trim() || '127.0.0.1';
const unbracketedHost = rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost === '::' ? '::1' : rawHost;
const proxyHost = unbracketedHost.includes(':') && !unbracketedHost.startsWith('[')
  ? `[${unbracketedHost}]`
  : unbracketedHost;
const apiTarget = `http://${proxyHost}:${serverPort}`;

const proxy = {
  '/api': {
    target: apiTarget,
    changeOrigin: true,
    ws: true,
  },
  '^/s(?:/|$)': {
    target: apiTarget,
    changeOrigin: true,
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: webPort,
    hmr: process.env.L2Y_WEB_NO_HMR === '1' ? false : undefined,
    proxy,
  },
  preview: {
    host: '127.0.0.1',
    port: webPort,
    proxy,
  },
});
