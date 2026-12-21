import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';

export function setupDb(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-telemetry-test-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4329,
    defaultModel: 'gpt-5',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  return { db, repos: createRepositories(db) };
}

export function pbVarint(value: number | bigint): Buffer {
  let n = BigInt(value);
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

export function pbTag(fieldNo: number, wireType: number): Buffer {
  return pbVarint((fieldNo << 3) | wireType);
}

export function pbInt(fieldNo: number, value: number): Buffer {
  return Buffer.concat([pbTag(fieldNo, 0), pbVarint(value)]);
}

export function pbBytes(fieldNo: number, payload: Buffer | string): Buffer {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([pbTag(fieldNo, 2), pbVarint(buf.length), buf]);
}

export function pbDuration(ms: number): Buffer {
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1_000_000);
  return Buffer.concat([pbInt(1, seconds), pbInt(2, nanos)]);
}
