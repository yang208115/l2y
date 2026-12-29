import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { localCors } from '../routes/cors.js';
import { ServerRestart } from './restart.js';

function headers(server: ServerRestart) {
  return new Headers({
    origin: 'http://127.0.0.1:5173',
    'x-l2y-instance': server.instanceId,
  });
}

test('restart preflight accepts the instance header only from allowed web origins', async () => {
  const app = new Hono().use('*', localCors);
  const preflight = (origin: string) => app.request('/api/server/restart', {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-l2y-instance',
    },
  });
  const origin = 'http://127.0.0.1:5173';
  const res = await preflight(origin);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), origin);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /x-l2y-instance/i);
  assert.equal((await preflight('https://example.org')).headers.get('access-control-allow-origin'), null);
});

test('localCors follows L2Y_WEB_PORT for loopback origins', async () => {
  const prev = process.env.L2Y_WEB_PORT;
  process.env.L2Y_WEB_PORT = '5179';
  try {
    const app = new Hono().use('*', localCors);
    const preflight = (origin: string) => app.request('/api/server/restart', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-l2y-instance',
      },
    });
    assert.equal((await preflight('http://127.0.0.1:5179')).headers.get('access-control-allow-origin'), 'http://127.0.0.1:5179');
    assert.equal((await preflight('http://localhost:5179')).headers.get('access-control-allow-origin'), 'http://localhost:5179');
    assert.equal((await preflight('http://127.0.0.1:5173')).headers.get('access-control-allow-origin'), null);
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_WEB_PORT;
    } else {
      process.env.L2Y_WEB_PORT = prev;
    }
  }
});

test('web restart requires a local origin, local binding and launcher', () => {
  const server = new ServerRestart('localhost', true, () => false);
  for (const origin of ['', 'null', 'https://example.org', 'http://localhost.example.org']) {
    const request = headers(server);
    request.set('origin', origin);
    assert.equal(server.request(request)?.status, 403);
  }
  const crossSite = headers(server);
  crossSite.set('sec-fetch-site', 'cross-site');
  assert.equal(server.request(crossSite)?.status, 403);
  assert.equal(server.pending, false);

  const exposed = new ServerRestart('0.0.0.0', true, () => false);
  assert.equal(exposed.request(headers(exposed))?.status, 403);
  const standalone = new ServerRestart('127.0.0.1', false, () => false);
  assert.equal(standalone.request(headers(standalone))?.status, 503);
});

test('busy, duplicate and stale requests cannot trigger another restart', () => {
  let busy = true;
  const server = new ServerRestart('127.0.0.1', true, () => busy);
  const request = headers(server);
  assert.equal(server.request(request)?.status, 409);
  assert.equal(server.pending, false);
  busy = false;
  assert.equal(server.request(request), null);
  assert.equal(server.pending, true);
  assert.equal(server.request(request)?.status, 409);

  const next = new ServerRestart('127.0.0.1', true, () => false);
  assert.equal(next.request(request)?.status, 409);
  assert.equal(next.pending, false);
});

test('localCors and ServerRestart accept configured L2Y_TRUSTED_ORIGINS without relaxing cross-site or loopback binding', async () => {
  const prev = process.env.L2Y_TRUSTED_ORIGINS;
  process.env.L2Y_TRUSTED_ORIGINS = 'http://100.64.0.2:5173,http://arch.hs.internal';
  try {
    const app = new Hono().use('*', localCors);
    const preflight = (origin: string) => app.request('/api/server/restart', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-l2y-instance',
      },
    });
    assert.equal((await preflight('http://100.64.0.2:5173')).headers.get('access-control-allow-origin'), 'http://100.64.0.2:5173');
    assert.equal((await preflight('http://arch.hs.internal')).headers.get('access-control-allow-origin'), 'http://arch.hs.internal');
    assert.equal((await preflight('https://arch.hs.internal')).headers.get('access-control-allow-origin'), null);
    assert.equal((await preflight('http://100.64.0.2:5174')).headers.get('access-control-allow-origin'), null);

    const server = new ServerRestart('127.0.0.1', true, () => false);
    const makeReq = (origin: string, secFetchSite?: string) => {
      const h = new Headers({ 'x-l2y-instance': server.instanceId });
      if (origin) h.set('origin', origin);
      if (secFetchSite) h.set('sec-fetch-site', secFetchSite);
      return h;
    };
    assert.equal(server.request(makeReq('http://arch.hs.internal', 'cross-site'))?.status, 403);
    assert.equal(server.request(makeReq('https://arch.hs.internal'))?.status, 403);
    assert.equal(server.request(makeReq('http://100.64.0.2:5174'))?.status, 403);
    assert.equal(server.request(makeReq(''))?.status, 403);
    assert.equal(server.request(makeReq('http://arch.hs.internal')), null);

    const exposed = new ServerRestart('0.0.0.0', true, () => false);
    assert.equal(
      exposed.request(new Headers({
        origin: 'http://arch.hs.internal',
        'x-l2y-instance': exposed.instanceId,
      }))?.status,
      403,
    );
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_TRUSTED_ORIGINS;
    } else {
      process.env.L2Y_TRUSTED_ORIGINS = prev;
    }
  }
});
