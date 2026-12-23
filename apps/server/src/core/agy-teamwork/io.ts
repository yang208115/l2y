import fs from 'node:fs/promises';
import path from 'node:path';

export const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MESSAGE_FILE_BYTES = 4 * 1024 * 1024;

export function resolveBrainRoot(agyHomeDir: string): string {
  return path.join(agyHomeDir, 'antigravity-cli', 'brain');
}

export function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function safeRealDir(dirPath: string): Promise<string | null> {
  try {
    const resolved = await fs.realpath(dirPath);
    const stat = await fs.stat(resolved);
    return stat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export interface BrainFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export async function safeRealFileInside(parentRealDir: string, candidatePath: string): Promise<BrainFile | null> {
  try {
    const real = await fs.realpath(candidatePath);
    if (!isInsideDir(parentRealDir, real)) return null;
    const stat = await fs.stat(real);
    return stat.isFile() ? { path: real, size: stat.size, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

export async function safeDirStamp(dirPath: string): Promise<string> {
  try {
    const stat = await fs.stat(dirPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '';
  }
}

export async function readRange(file: BrainFile, length: number, start = 0): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await fs.open(file.path, 'r');
  try {
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function safeReadJsonFile(file: BrainFile, maxBytes = MAX_MESSAGE_FILE_BYTES): Promise<Record<string, unknown> | null> {
  if (file.size === 0 || file.size > maxBytes) return null;
  try {
    const raw = (await readRange(file, file.size)).toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function parseTimestampMs(raw: unknown, fallbackMs: number): { timestamp: string; timestampMs: number } {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { timestamp: raw, timestampMs: Math.round(parsed) };
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 8.64e15) {
    const ms = Math.round(raw);
    return { timestamp: new Date(ms).toISOString(), timestampMs: ms };
  }
  const ms = Math.max(0, Math.round(fallbackMs));
  return { timestamp: new Date(ms).toISOString(), timestampMs: ms };
}
