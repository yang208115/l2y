import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer as createViteServer } from 'vite';
import config, { parseTrustedHostnames } from '../vite.config.ts';

test('parseTrustedHostnames extracts deduplicated hostnames from valid origins', () => {
  assert.deepEqual(
    parseTrustedHostnames(
      ' http://arch.hs.internal , http://100.64.0.2:5173/ , https://arch.hs.internal, http://[fd7a:115c::1]:5173, http://bad/path, ftp://skip.example, invalid ',
    ),
    ['arch.hs.internal', '100.64.0.2', 'fd7a:115c::1'],
  );
  assert.deepEqual(parseTrustedHostnames(undefined), []);
});

test('Vite allows configured trusted hostnames and rejects unlisted hostnames with 403', async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'l2y-vite-host-test-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const allowedHosts = parseTrustedHostnames('http://arch.hs.internal,http://100.64.0.2:5173');
  const vite = await createViteServer({
    ...config,
    configFile: false,
    cacheDir,
    server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false, allowedHosts },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => vite.close());
  await vite.listen();
  const base = new URL(vite.resolvedUrls!.local[0]);

  const requestWithHost = (hostHeader: string) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: base.hostname,
          port: Number(base.port),
          path: '/site.webmanifest',
          headers: { Host: hostHeader },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });

  assert.equal(await requestWithHost('arch.hs.internal'), 200);
  assert.equal(await requestWithHost('evil.example.com'), 403);
});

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
