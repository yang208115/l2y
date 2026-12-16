import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { inferMimeType } from '../core/artifacts.js';
import { isLoopbackHost } from '../siwc/constants.js';

export interface DirectoryEntry {
  name: string;
  path: string;
  isGit: boolean;
}

export interface DirectoryListing {
  current: string;
  parent: string | null;
  home: string;
  canPickNative: boolean;
  directories: DirectoryEntry[];
}

export interface PickDirectoryResult {
  cancelled: boolean;
  path: string | null;
}

export interface OpenLocalPathResult {
  ok: true;
  path: string;
  kind: 'file' | 'directory';
}

export interface FsRouteOptions {
  available: boolean;
  canPickNative?: boolean;
  pickDirectory?: (initialPath?: string) => Promise<PickDirectoryResult>;
  canOpenNative?: boolean;
  openPath?: (targetPath: string) => Promise<void>;
}

type NativePickerKind = 'zenity' | 'kdialog' | 'yad' | 'osascript' | 'powershell';
type NativeOpenerKind = 'xdg-open' | 'gio' | 'open' | 'powershell';

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

function findExecutableInPath(name: string): boolean {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      /* Continue searching PATH. */
    }
  }
  return false;
}

function detectNativePicker(): NativePickerKind | null {
  if (process.platform === 'darwin') return 'osascript';
  if (process.platform === 'win32') return 'powershell';
  if (process.platform === 'linux') {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
    for (const cmd of ['zenity', 'kdialog', 'yad'] as const) {
      if (findExecutableInPath(cmd)) return cmd;
    }
  }
  return null;
}

function detectNativeOpener(): NativeOpenerKind | null {
  if (process.platform === 'darwin') return 'open';
  if (process.platform === 'win32') return 'powershell';
  if (process.platform === 'linux') {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
    for (const cmd of ['xdg-open', 'gio'] as const) {
      if (findExecutableInPath(cmd)) return cmd;
    }
  }
  return null;
}

function isAllowedLocalRequest(c: Context): boolean {
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = c.req.header('origin')?.trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!isLoopbackHost(parsed.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function resolveStrictLocalPath(rawPath?: string): string | null {
  if (!rawPath || /[\0\r\n]/.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const isHome = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\');
  if (!isHome && !path.isAbsolute(trimmed)) return null;
  return expandHome(trimmed);
}

function launchDetachedOpener(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    try {
      child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
      });
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    child.once('error', (err) => {
      finish(err);
    });

    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish();
      } else {
        const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
        finish(new Error(`系统打开程序退出异常（${detail}）`));
      }
    });

    child.once('spawn', () => {
      graceTimer = setTimeout(() => {
        try {
          child.unref();
        } catch {
          /* Ignore unref failures if process already exited. */
        }
        finish();
      }, 250);
      graceTimer.unref?.();
    });
  });
}

async function openPathNative(targetPath: string): Promise<void> {
  const opener = detectNativeOpener();
  if (!opener) {
    throw new Error('当前系统环境未检测到可用的桌面打开程序');
  }
  switch (opener) {
    case 'open':
      return launchDetachedOpener('open', [targetPath]);
    case 'powershell':
      return launchDetachedOpener('powershell', [
        '-NoProfile',
        '-Command',
        `Invoke-Item -LiteralPath '${targetPath.replaceAll("'", "''")}'`,
      ]);
    case 'xdg-open':
      return launchDetachedOpener('xdg-open', [targetPath]);
    case 'gio':
      return launchDetachedOpener('gio', ['open', targetPath]);
  }
}

function expandHome(inputPath?: string): string {
  const home = os.homedir();
  const trimmed = inputPath?.trim();
  if (!trimmed) return home;
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function execPicker(
  cmd: string,
  args: string[],
  cancelCodes: ReadonlySet<number>,
): Promise<PickDirectoryResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: 5 * 60 * 1000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          const picked = stdout.trim();
          if (!picked) {
            resolve({ cancelled: true, path: null });
            return;
          }
          const resolved = path.resolve(picked);
          if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
            reject(new Error(`Selected path is not a directory: ${resolved}`));
            return;
          }
          resolve({ cancelled: false, path: resolved });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : null;
        if (code !== null && cancelCodes.has(code)) {
          resolve({ cancelled: true, path: null });
          return;
        }
        reject(new Error(stderr.trim() || error.message));
      },
    );
  });
}

async function pickDirectoryNative(initialPath?: string): Promise<PickDirectoryResult> {
  const picker = detectNativePicker();
  if (!picker) {
    throw new Error('当前系统未检测到可用的原生目录选择器');
  }

  const candidate = expandHome(initialPath);
  const startDir = fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()
    ? candidate
    : os.homedir();

  switch (picker) {
    case 'zenity': {
      const args = ['--file-selection', '--directory', '--title=选择工作区目录'];
      if (startDir) args.push(`--filename=${startDir.endsWith(path.sep) ? startDir : startDir + path.sep}`);
      return execPicker('zenity', args, new Set([1, 5]));
    }
    case 'kdialog':
      return execPicker('kdialog', ['--getexistingdirectory', startDir], new Set([1]));
    case 'yad': {
      const args = ['--file', '--directory', '--title=选择工作区目录'];
      if (startDir) args.push(`--filename=${startDir.endsWith(path.sep) ? startDir : startDir + path.sep}`);
      return execPicker('yad', args, new Set([1, 252]));
    }
    case 'osascript': {
      const escaped = startDir.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
      const script = `POSIX path of (choose folder with prompt "选择工作区目录" default location POSIX file "${escaped}")`;
      return execPicker('osascript', ['-e', script], new Set([1]));
    }
    case 'powershell': {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$d.Description = "选择工作区目录";',
        `if (Test-Path -LiteralPath '${startDir.replaceAll("'", "''")}') { $d.SelectedPath = '${startDir.replaceAll("'", "''")}' };`,
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath } else { exit 1 }',
      ].join(' ');
      return execPicker('powershell', ['-NoProfile', '-STA', '-Command', script], new Set([1]));
    }
  }
}

export function createFsRoutes(options: FsRouteOptions): Hono {
  const app = new Hono();
  const canPickNative = options.canPickNative ?? Boolean(options.pickDirectory || detectNativePicker());
  const canOpenNative = options.canOpenNative ?? Boolean(options.openPath || detectNativeOpener());

  app.use('*', async (c, next) => {
    if (!options.available) {
      return c.json(
        {
          error: '本地文件访问仅在回环地址（127.0.0.1）模式下可用',
          code: 'LOOPBACK_ONLY',
        },
        403,
      );
    }
    await next();
  });

  app.get('/directories', async (c) => {
    const home = os.homedir();
    const target = expandHome(c.req.query('path'));
    const showHidden = c.req.query('showHidden') === '1';

    const targetStat = await fs.promises.stat(target).catch(() => null);
    if (!targetStat?.isDirectory()) {
      return c.json({ error: `目录不存在：${target}` }, 400);
    }

    const entries = await fs.promises.readdir(target, { withFileTypes: true }).catch(() => null);
    if (!entries) {
      return c.json({ error: `无法读取目录：${target}` }, 400);
    }

    const directories: DirectoryEntry[] = [];
    for (const entry of entries) {
      if (!showHidden && entry.name.startsWith('.')) continue;
      const fullPath = path.join(target, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        const linked = await fs.promises.stat(fullPath).catch(() => null);
        isDir = Boolean(linked?.isDirectory());
      }
      if (!isDir) continue;

      const isGit = fs.existsSync(path.join(fullPath, '.git'));
      directories.push({ name: entry.name, path: fullPath, isGit });
    }

    directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const parentDir = path.dirname(target);
    const parent = parentDir === target ? null : parentDir;

    const listing: DirectoryListing = {
      current: target,
      parent,
      home,
      canPickNative,
      directories,
    };
    return c.json(listing);
  });

  app.post('/pick-directory', async (c) => {
    const raw = await c.req.text();
    let initialPath: string | undefined;
    if (raw.trim()) {
      const body = JSON.parse(raw) as { initialPath?: unknown };
      if (typeof body?.initialPath === 'string') initialPath = body.initialPath;
    }

    if (!canPickNative) {
      return c.json(
        { error: '当前系统未检测到可用的原生目录选择器，请使用下方目录浏览器选择。' },
        501,
      );
    }

    const result = await (options.pickDirectory ?? pickDirectoryNative)(initialPath);
    return c.json(result);
  });

  app.get('/file', async (c) => {
    if (!isAllowedLocalRequest(c)) {
      return c.json({ error: '禁止跨站访问本地文件', code: 'FORBIDDEN_ORIGIN' }, 403);
    }

    const target = resolveStrictLocalPath(c.req.query('path'));
    if (!target) {
      return c.json({ error: '请提供有效的本地绝对路径', code: 'INVALID_PATH' }, 400);
    }

    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat) {
      return c.json({ error: `文件不存在：${target}`, code: 'NOT_FOUND' }, 404);
    }
    if (!stat.isFile()) {
      return c.json({ error: `该路径不是文件：${target}`, code: 'NOT_A_FILE' }, 400);
    }

    try {
      await fs.promises.access(target, fs.constants.R_OK);
    } catch {
      return c.json({ error: `无权读取文件：${target}`, code: 'ACCESS_DENIED' }, 403);
    }

    const mime = inferMimeType(target);
    const forceDownload = c.req.query('download') === '1';
    const disposition = !forceDownload && SAFE_INLINE_MIMES.has(mime) ? 'inline' : 'attachment';
    const rawName = (path.basename(target) || 'file').replace(/[\r\n\0]/g, '').trim() || 'file';
    const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
    const encodedName = encodeURIComponent(rawName);

    const headers = {
      'Content-Type': mime,
      'Content-Length': String(stat.size),
      'Content-Disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    };

    if (stat.size === 0) {
      return new Response(new Uint8Array(0), { status: 200, headers });
    }

    const stream = Readable.toWeb(fs.createReadStream(target)) as unknown as ReadableStream;
    return new Response(stream, { status: 200, headers });
  });

  app.post('/open', async (c) => {
    if (!isAllowedLocalRequest(c)) {
      return c.json({ error: '禁止跨站访问本地文件', code: 'FORBIDDEN_ORIGIN' }, 403);
    }

    const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      return c.json({ error: '需要 application/json 请求体', code: 'UNSUPPORTED_MEDIA_TYPE' }, 415);
    }

    let body: { path?: unknown } | null = null;
    try {
      body = (await c.req.json()) as { path?: unknown };
    } catch {
      return c.json({ error: '请求体 JSON 格式无效', code: 'INVALID_BODY' }, 400);
    }

    const target = resolveStrictLocalPath(typeof body?.path === 'string' ? body.path : undefined);
    if (!target) {
      return c.json({ error: '请提供有效的本地绝对路径', code: 'INVALID_PATH' }, 400);
    }

    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat) {
      return c.json({ error: `文件不存在：${target}`, code: 'NOT_FOUND' }, 404);
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      return c.json({ error: `不支持打开该路径类型：${target}`, code: 'UNSUPPORTED_PATH' }, 400);
    }

    if (!canOpenNative) {
      return c.json(
        {
          error: '当前系统环境未检测到可用的桌面打开程序，请改为下载文件。',
          code: 'NO_NATIVE_OPENER',
        },
        501,
      );
    }

    try {
      await (options.openPath ?? openPathNative)(target);
    } catch (err) {
      return c.json(
        {
          error: err instanceof Error ? err.message : '打开本地文件失败',
          code: 'OPEN_FAILED',
        },
        500,
      );
    }

    return c.json<OpenLocalPathResult>({
      ok: true,
      path: target,
      kind: stat.isDirectory() ? 'directory' : 'file',
    });
  });

  return app;
}
