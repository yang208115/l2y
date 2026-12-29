import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { localCors } from '../routes/cors.js';
import { createSettingsRoutes } from '../routes/settings.js';
import {
  buildHttpOrigin,
  RemoteAccessServer,
  SETTING_KEY_REMOTE_ACCESS,
  validateTrustedOriginsInput,
} from './remote-access.js';
import { createShareBoundaryMiddleware } from './share-service.js';
import { setTrustedOriginsProvider } from './trusted-origins.js';

function createTestDb(t: TestContext) {
  const db = initDatabase({
    dataDir: '.',
    dbPath: ':memory:',
    artifactsDir: '.',
    host: '127.0.0.1',
    port: 4321,
    webPort: 5173,
    defaultProvider: 'openai',
    defaultModel: 'test',
  });
  t.after(() => db.close());
  return createRepositories(db);
}

function httpGetRaw(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function pickFreePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test('RemoteAccessServer resolves default -> env fallback -> DB override and persists across instances', async (t) => {
  const repos = createTestDb(t);
  const prevEnv = process.env.L2Y_TRUSTED_ORIGINS;
  delete process.env.L2Y_TRUSTED_ORIGINS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.L2Y_TRUSTED_ORIGINS;
    else process.env.L2Y_TRUSTED_ORIGINS = prevEnv;
  });

  const makeServer = () =>
    new RemoteAccessServer({
      settings: repos.settings,
      mainHost: '127.0.0.1',
      mainPort: 4321,
      webPort: 5173,
      fetch: () => new Response('ok'),
      onUpgrade: () => false,
      onLog: () => {},
    });

  // 1. Default
  const initial = makeServer().getStatus();
  assert.equal(initial.source, 'default');
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.trustedOrigins, []);

  // 2. Env fallback when DB has no local config
  process.env.L2Y_TRUSTED_ORIGINS = 'http://env.hs.internal:5173';
  const fromEnv = makeServer().getStatus();
  assert.equal(fromEnv.source, 'env');
  assert.deepEqual(fromEnv.trustedOrigins, ['http://env.hs.internal:5173']);

  // 3. Local DB overrides env and persists across a new instance
  const server1 = makeServer();
  const saved = await server1.configure({
    enabled: false,
    host: '100.64.0.9',
    port: 5173,
    trustedOrigins: ['http://db.hs.internal:5173/'],
  });
  assert.equal(saved.source, 'local');
  assert.equal(saved.host, '100.64.0.9');
  assert.equal(saved.port, 5173);
  assert.deepEqual(saved.trustedOrigins, ['http://db.hs.internal:5173']);
  assert.ok(repos.settings.get(SETTING_KEY_REMOTE_ACCESS));

  const server2 = makeServer().getStatus();
  assert.equal(server2.source, 'local');
  assert.equal(server2.host, '100.64.0.9');
  assert.equal(server2.port, 5173);
  assert.deepEqual(server2.trustedOrigins, ['http://db.hs.internal:5173']);
});

test('RemoteAccessServer validates host, port, trustedOrigins, and port conflicts', async (t) => {
  const repos = createTestDb(t);
  const server = new RemoteAccessServer({
    settings: repos.settings,
    mainHost: '127.0.0.1',
    mainPort: 4321,
    webPort: 5173,
    fetch: () => new Response('ok'),
    onUpgrade: () => false,
    onLog: () => {},
  });

  await assert.rejects(
    () => server.configure({ enabled: false, host: 'bad host/name' }),
    (err: unknown) => err instanceof Error && /监听地址格式无效/.test(err.message),
  );
  await assert.rejects(
    () => server.configure({ enabled: false, trustedOrigins: ['http://bad.example/path'] }),
    (err: unknown) => err instanceof Error && /受信任来源格式无效/.test(err.message),
  );
  await assert.rejects(
    () => server.configure({ enabled: true, host: '127.0.0.1', port: 4321 }),
    (err: unknown) => err instanceof Error && /后端主服务/.test(err.message),
  );
  await assert.rejects(
    () => server.configure({ enabled: true, host: '127.0.0.1', port: 5173 }),
    (err: unknown) => err instanceof Error && /本机前端服务/.test(err.message),
  );
  await assert.rejects(
    () => server.configure({ enabled: true, host: '0.0.0.0', port: 5173 }),
    (err: unknown) => err instanceof Error && /本机前端服务/.test(err.message),
  );

  // Deduplication and normalization
  assert.deepEqual(
    validateTrustedOriginsInput(['http://arch.hs.internal:80/', 'http://arch.hs.internal', '']),
    ['http://arch.hs.internal'],
  );
  assert.equal(buildHttpOrigin('100.64.0.2', 5173), 'http://100.64.0.2:5173');
  assert.equal(buildHttpOrigin('100.64.0.2', 80), 'http://100.64.0.2');
  assert.equal(buildHttpOrigin('fd7a:115c::1', 5173), 'http://[fd7a:115c::1]:5173');
});

test('RemoteAccessServer live listener proxies web, serves /api directly, enforces host/origin guards, and updates without restart', async (t) => {
  const repos = createTestDb(t);

  // Mock upstream Vite dev server
  let lastUpstreamHost = '';
  const mockVite = createServer((req, res) => {
    lastUpstreamHost = String(req.headers.host ?? '');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`vite:${req.url}`);
  });
  mockVite.listen(0, '127.0.0.1');
  await once(mockVite, 'listening');
  const vitePort = (mockVite.address() as AddressInfo).port;
  t.after(() => mockVite.close());

  const listenPort = await pickFreePort();
  const app = new Hono();
  const remoteAccess = new RemoteAccessServer({
    settings: repos.settings,
    mainHost: '127.0.0.1',
    mainPort: 4321,
    webPort: vitePort,
    fetch: app.fetch,
    onUpgrade: () => false,
    onLog: () => {},
  });
  setTrustedOriginsProvider(() => remoteAccess.getEffectiveTrustedOrigins());
  t.after(async () => {
    setTrustedOriginsProvider(null);
    await remoteAccess.stop();
  });

  app.use('*', createShareBoundaryMiddleware(repos.settings));
  app.use('*', localCors);
  app.get('/api/health', (c) => c.json({ ok: true }));
  app.route('/api/settings', createSettingsRoutes(repos.settings, undefined, remoteAccess));

  // Cross-site and untrusted PATCH rejected with 403
  const crossSitePatch = await app.request('/api/settings/remote-access', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5173',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ enabled: true, host: '127.0.0.1', port: listenPort }),
  });
  assert.equal(crossSitePatch.status, 403);

  const evilPatch = await app.request('/api/settings/remote-access', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://evil.example.com',
    },
    body: JSON.stringify({ enabled: true, host: '127.0.0.1', port: listenPort }),
  });
  assert.equal(evilPatch.status, 403);

  // Enable live listener with trusted origin http://arch.hs.internal
  const enableRes = await app.request('/api/settings/remote-access', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5173',
    },
    body: JSON.stringify({
      enabled: true,
      host: '127.0.0.1',
      port: listenPort,
      trustedOrigins: ['http://arch.hs.internal'],
    }),
  });
  assert.equal(enableRes.status, 200);
  const enabledStatus = (await enableRes.json()) as {
    running: boolean;
    listeningPort?: number;
    effectiveTrustedOrigins: string[];
  };
  assert.equal(enabledStatus.running, true);
  assert.equal(enabledStatus.listeningPort, listenPort);
  assert.ok(enabledStatus.effectiveTrustedOrigins.includes('http://arch.hs.internal'));

  // 1. Allowed loopback host proxies to mock Vite with Host rewritten
  const localWeb = await httpGetRaw(listenPort, '/chat/room-1', {
    Host: `127.0.0.1:${listenPort}`,
  });
  assert.equal(localWeb.status, 200);
  assert.equal(localWeb.body, 'vite:/chat/room-1');
  assert.equal(lastUpstreamHost, `127.0.0.1:${vitePort}`);

  // 2. Trusted Headscale hostname proxies to mock Vite
  const trustedWeb = await httpGetRaw(listenPort, '/index.html', {
    Host: 'arch.hs.internal',
  });
  assert.equal(trustedWeb.status, 200);
  assert.equal(trustedWeb.body, 'vite:/index.html');

  // 3. Unlisted host rejected with 403 (DNS-rebinding protection)
  const evilWeb = await httpGetRaw(listenPort, '/', {
    Host: 'evil.example.com',
  });
  assert.equal(evilWeb.status, 403);

  // 4. /api/health served directly by Hono (not Vite)
  const apiHealth = await httpGetRaw(listenPort, '/api/health', {
    Host: 'arch.hs.internal',
    'X-Forwarded-Host': 'arch.hs.internal',
    'X-Forwarded-Proto': 'http',
  });
  assert.equal(apiHealth.status, 200);
  assert.deepEqual(JSON.parse(apiHealth.body), { ok: true });

  // 5. Live localCors reflects DB trustedOrigins immediately
  const corsRes = await app.request('/api/health', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://arch.hs.internal',
      'Access-Control-Request-Method': 'GET',
    },
  });
  assert.equal(corsRes.headers.get('access-control-allow-origin'), 'http://arch.hs.internal');

  // 6. Updating trustedOrigins on the same host:port takes effect live
  const updateRes = await app.request('/api/settings/remote-access', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({ trustedOrigins: ['http://laptop.hs.internal'] }),
  });
  assert.equal(updateRes.status, 200);
  assert.equal((await httpGetRaw(listenPort, '/', { Host: 'arch.hs.internal' })).status, 403);
  assert.equal((await httpGetRaw(listenPort, '/', { Host: 'laptop.hs.internal' })).status, 200);

  // 7. Disabling stops listener and persists to DB
  const disableRes = await app.request('/api/settings/remote-access', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  assert.equal(((await disableRes.json()) as { running: boolean }).running, false);
  await assert.rejects(() => httpGetRaw(listenPort, '/', { Host: '127.0.0.1' }));
});
