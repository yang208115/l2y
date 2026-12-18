import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerRestart } from './restart.js';

function headers(server: ServerRestart) {
  return new Headers({
    origin: 'http://127.0.0.1:5173',
    'x-l2y-instance': server.instanceId,
  });
}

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
