import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { CODEX_OAUTH_CLIENT_ID } from './constants.js';
import { MemorySecretBackend, SIWC_DIRECT_SCOPE, SiwcCredentialStore } from './index.js';

export function createTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-siwc-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function createRsaSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', use: 'sig', alg: 'RS256' };

  function signJwt(payload: Record<string, unknown>, kid = 'test-key-1'): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'ascii'), privateKey).toString('base64url');
    return `${header}.${body}.${sig}`;
  }

  return { jwk, signJwt };
}

export function makeValidPng(width = 16, height = 12): Buffer {
  const buf = Buffer.alloc(32, 0);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length (13) and type
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

export function makeValidAnimatedGif(width = 2, height = 2): Buffer {
  // Logical screen descriptor (no GCT -> flags 0) + 2 image descriptors + trailer
  const frame = Buffer.from([
    0x2c,
    0,
    0,
    0,
    0,
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    0x00,
    0x02,
    0x00,
  ]);
  const header = Buffer.alloc(13, 0);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  return Buffer.concat([header, frame, frame, Buffer.from([0x3b])]);
}

export async function startTestHttpServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

export function readHttpBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function createTwoAccountStore(expired = false): Promise<SiwcCredentialStore> {
  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((current) => ({
    ...current,
    activeProfileId: 'a',
    profiles: ['a', 'b'].map((id) => ({
      profileId: id,
      label: id,
      authMode: 'codex' as const,
      accountId: `account-${id}`,
      issuer: 'https://auth.example.test',
      subject: id,
      email: `${id}@example.test`,
      name: null,
      clientId: CODEX_OAUTH_CLIENT_ID,
      needsReauth: false,
      lastAuthError: null,
      tokens: {
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        idToken: null,
        tokenType: 'Bearer',
        expiresAt: expired ? 0 : Date.now() + 3600_000,
        scopes: ['openid', SIWC_DIRECT_SCOPE],
        savedAt: new Date().toISOString(),
      },
    })),
  }));
  return store;
}
