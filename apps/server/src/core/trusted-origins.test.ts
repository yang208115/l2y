import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import test from 'node:test';
import { TerminalManager } from './terminal.js';
import {
  isAllowedLocalOrTrustedRequest,
  isTrustedOrigin,
  isTrustedProxyHost,
  parseTrustedOrigins,
} from './trusted-origins.js';

function withTrustedOriginsEnv(value: string | undefined, fn: () => void) {
  const prev = process.env.L2Y_TRUSTED_ORIGINS;
  if (value === undefined) {
    delete process.env.L2Y_TRUSTED_ORIGINS;
  } else {
    process.env.L2Y_TRUSTED_ORIGINS = value;
  }
  try {
    fn();
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_TRUSTED_ORIGINS;
    } else {
      process.env.L2Y_TRUSTED_ORIGINS = prev;
    }
  }
}

test('parseTrustedOrigins normalizes valid origins and ignores invalid entries', () => {
  const raw = [
    ' http://100.64.0.2:5173/ ',
    'http://arch.hs.internal:80',
    'https://l2y.example.com:443/',
    'http://100.64.0.2:5173',
    'http://[fd7a:115c:a1e0::1]:5173',
    'ftp://100.64.0.2:5173',
    'http://user:pass@100.64.0.2:5173',
    'http://100.64.0.2:5173/subpath',
    'http://100.64.0.2:5173?foo=bar',
    'http://100.64.0.2:5173#hash',
    'not-a-url',
    '',
  ].join(',');

  const parsed = parseTrustedOrigins(raw);
  assert.deepEqual(parsed, [
    {
      origin: 'http://100.64.0.2:5173',
      protocol: 'http:',
      host: '100.64.0.2:5173',
      hostname: '100.64.0.2',
    },
    {
      origin: 'http://arch.hs.internal',
      protocol: 'http:',
      host: 'arch.hs.internal',
      hostname: 'arch.hs.internal',
    },
    {
      origin: 'https://l2y.example.com',
      protocol: 'https:',
      host: 'l2y.example.com',
      hostname: 'l2y.example.com',
    },
    {
      origin: 'http://[fd7a:115c:a1e0::1]:5173',
      protocol: 'http:',
      host: '[fd7a:115c:a1e0::1]:5173',
      hostname: 'fd7a:115c:a1e0::1',
    },
  ]);
});

test('isTrustedOrigin and isAllowedLocalOrTrustedRequest enforce exact origin and cross-site rules', () => {
  const raw = 'http://100.64.0.2:5173, http://arch.hs.internal';

  // Loopback always allowed
  assert.equal(isTrustedOrigin('http://127.0.0.1:5173', raw), true);
  assert.equal(isTrustedOrigin('http://localhost:3000', raw), true);
  assert.equal(isTrustedOrigin('http://[::1]:5173', raw), true);

  // Exact match allowed
  assert.equal(isTrustedOrigin('http://100.64.0.2:5173', raw), true);
  assert.equal(isTrustedOrigin('http://arch.hs.internal', raw), true);

  // Mismatched port, scheme, empty, null, or unlisted host rejected
  assert.equal(isTrustedOrigin('http://100.64.0.2:5174', raw), false);
  assert.equal(isTrustedOrigin('https://100.64.0.2:5173', raw), false);
  assert.equal(isTrustedOrigin('https://arch.hs.internal', raw), false);
  assert.equal(isTrustedOrigin('http://evil.example.com', raw), false);
  assert.equal(isTrustedOrigin('', raw), false);
  assert.equal(isTrustedOrigin('null', raw), false);
  assert.equal(isTrustedOrigin(undefined, raw), false);

  // Request guard rejects cross-site even for trusted origins, allows omitted Origin
  assert.equal(isAllowedLocalOrTrustedRequest('http://100.64.0.2:5173', 'same-origin', raw), true);
  assert.equal(isAllowedLocalOrTrustedRequest('http://100.64.0.2:5173', 'cross-site', raw), false);
  assert.equal(isAllowedLocalOrTrustedRequest('http://127.0.0.1:5173', 'CROSS-SITE', raw), false);
  assert.equal(isAllowedLocalOrTrustedRequest(undefined, 'same-origin', raw), true);
  assert.equal(isAllowedLocalOrTrustedRequest(undefined, undefined, raw), true);
  assert.equal(isAllowedLocalOrTrustedRequest('http://evil.example.com', 'same-origin', raw), false);
});

test('isTrustedProxyHost matches proto and host accurately', () => {
  const raw = 'http://100.64.0.2:5173, http://arch.hs.internal, https://secure.hs.internal';

  assert.equal(isTrustedProxyHost('100.64.0.2:5173', 'http', raw), true);
  assert.equal(isTrustedProxyHost('100.64.0.2:5173', 'https', raw), false);
  assert.equal(isTrustedProxyHost('arch.hs.internal', 'http', raw), true);
  assert.equal(isTrustedProxyHost('arch.hs.internal:80', 'http', raw), true);
  assert.equal(isTrustedProxyHost('arch.hs.internal', 'https', raw), false);
  assert.equal(isTrustedProxyHost('secure.hs.internal', 'https', raw), true);
  assert.equal(isTrustedProxyHost('secure.hs.internal', 'http', raw), false);
  assert.equal(isTrustedProxyHost('100.64.0.2:5173', undefined, raw), true);
  assert.equal(isTrustedProxyHost('evil.example.com', 'http', raw), false);
  assert.equal(isTrustedProxyHost('arch.hs.internal', 'ftp', raw), false);
  assert.equal(isTrustedProxyHost('', 'http', raw), false);
  assert.equal(isTrustedProxyHost('arch.hs.internal', 'http', ''), false);
  assert.equal(isTrustedProxyHost('arch.hs.internal, evil.example.com', 'http, https', raw), true);
});

test('TerminalManager.handleUpgrade accepts trusted origin and rejects untrusted or cross-site', () => {
  const manager = new TerminalManager({ available: true });
  const makeSocket = () => {
    const emitter = new EventEmitter() as Duplex & {
      chunks: string[];
      destroyed: boolean;
      write: (chunk: string | Buffer) => boolean;
      destroy: () => Duplex;
    };
    emitter.chunks = [];
    emitter.destroyed = false;
    emitter.write = (chunk: string | Buffer) => {
      emitter.chunks.push(String(chunk));
      return true;
    };
    emitter.destroy = () => {
      emitter.destroyed = true;
      return emitter;
    };
    return emitter;
  };
  const makeReq = (headers: Record<string, string>) =>
    ({ url: '/api/workbench/terminals/missing-session/ws', headers }) as IncomingMessage;

  withTrustedOriginsEnv('http://arch.hs.internal,http://100.64.0.2:5173', () => {
    // Trusted origin passes origin check and reaches session lookup (404).
    const trustedSocket = makeSocket();
    assert.equal(
      manager.handleUpgrade(makeReq({ origin: 'http://arch.hs.internal' }), trustedSocket, Buffer.alloc(0)),
      true,
    );
    assert.match(trustedSocket.chunks.join(''), /404 Not Found/);

    // Untrusted origin is rejected with 403.
    const evilSocket = makeSocket();
    assert.equal(
      manager.handleUpgrade(makeReq({ origin: 'http://evil.example.com' }), evilSocket, Buffer.alloc(0)),
      true,
    );
    assert.match(evilSocket.chunks.join(''), /403 Forbidden/);

    // Trusted origin with cross-site Sec-Fetch-Site is rejected with 403.
    const crossSiteSocket = makeSocket();
    assert.equal(
      manager.handleUpgrade(
        makeReq({ origin: 'http://100.64.0.2:5173', 'sec-fetch-site': 'cross-site' }),
        crossSiteSocket,
        Buffer.alloc(0),
      ),
      true,
    );
    assert.match(crossSiteSocket.chunks.join(''), /403 Forbidden/);
  });

  manager.closeAll();
});
