import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer as createViteServer } from 'vite';
import config from '../vite.config.ts';

test('Vite proxies share links while serving the app entry point and manifest locally', async (t) => {
  const backend = createServer((req, res) => res.end(`proxied ${req.url}`));
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => { backend.close(); });
  const address = backend.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = Object.fromEntries(Object.entries(config.server!.proxy!).map(([key, options]) => [
    key, { ...(typeof options === 'string' ? {} : options), target: `http://127.0.0.1:${address.port}` },
  ]));

  const cacheDir = mkdtempSync(join(tmpdir(), 'l2y-vite-test-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const vite = await createViteServer({
    ...config,
    configFile: false,
    cacheDir,
    server: { ...config.server, proxy, port: 0, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => vite.close());
  await vite.listen();
  const base = vite.resolvedUrls!.local[0];
  const read = async (path: string) => {
    const response = await fetch(new URL(path, base));
    assert.equal(response.status, 200);
    return response.text();
  };
  assert.match(await read('/src/main.tsx'), /createRoot/);
  assert.ok(JSON.parse(await read('/site.webmanifest')).name);
  assert.equal(await read('/api/health'), 'proxied /api/health');
  assert.equal(await read('/s/example/agent'), 'proxied /s/example/agent');

  for (const deepLink of ['/chat/room-123', '/plugins/onebot-v11', '/unknown-path']) {
    assert.match(await read(deepLink), /<div id="root"><\/div>/);
  }
});
