import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import type { Persona } from '@l2y/shared';
import { MemorySecretBackend, SiwcAuthManager, SiwcCredentialStore } from '../siwc/index.js';
import { fixture } from './test-support.js';

export function setup(t: TestContext, enabledTools: string[] = []) {
  const data = fixture(t, 'personal');
  const persona: Persona = {
    id: 'p', name: 'Writer', systemPrompt: 'Be concise.', provider: 'openai',
    model: 'test-model', enabledTools, createdAt: 1, updatedAt: 1,
  };
  data.ctx.persona = persona;
  return { ...data, persona };
}

// Exercise the installed SDK's real multi-step tool execution without a network call.
export function toolModel(toolName: string, input: object) {
  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const, finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });
  return new MockLanguageModelV4({
    doStream: [
      { stream: convertArrayToReadableStream([
        { type: 'tool-call', toolName, toolCallId: 'call', input: JSON.stringify(input) },
        finish('tool-calls'),
      ]) },
      { stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'm' },
        { type: 'text-delta', id: 'm', delta: 'done' },
        { type: 'text-end', id: 'm' },
        finish('stop'),
      ]) },
    ],
  });
}

export function makePersonalPng(width = 32, height = 32): Buffer {
  const buf = Buffer.alloc(32, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

export async function startPersonalMockServer(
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

export function readReqBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function makeCodexAuthManager(t: TestContext, baseUrl: string): Promise<SiwcAuthManager> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-codex',
    profiles: [
      {
        profileId: 'p-codex',
        label: 'Retry User',
        authMode: 'codex',
        accountId: 'acct-retry-1',
        issuer: 'https://auth.openai.com',
        subject: 'u-retry',
        email: 'retry@example.com',
        name: 'Retry User',
        clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-retry-1',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));
  return new SiwcAuthManager({
    store,
    endpoints: { codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });
}
