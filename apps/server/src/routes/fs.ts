import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';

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

export interface FsRouteOptions {
  available: boolean;
  canPickNative?: boolean;
  pickDirectory?: (initialPath?: string) => Promise<PickDirectoryResult>;
}

type NativePickerKind = 'zenity' | 'kdialog' | 'yad' | 'osascript' | 'powershell';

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

  app.use('*', async (c, next) => {
    if (!options.available) {
      return c.json({ error: '本地目录浏览仅在回环地址（127.0.0.1）模式下可用' }, 403);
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

  return app;
}
