import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { TerminalManager } from '../core/terminal.js';
import { createWorkbenchRoutes, type WorkbenchGitDiffResponse } from './workbench.js';

test('workbench routes: tree, file read/write, search, and git diff scopes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-workbench-test-'));
  const terminals = new TerminalManager({ available: true });
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRoot });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpRoot });

    fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'README.md'), '# Hello\nLine 2\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRoot });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRoot, stdio: 'ignore' });

    // Create staged, unstaged, and untracked changes.
    fs.writeFileSync(path.join(tmpRoot, 'README.md'), '# Hello World\nLine 2\nLine 3\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'app.ts'), 'export const x = 2;\nexport const y = 3;\n', 'utf8');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: tmpRoot });
    fs.writeFileSync(path.join(tmpRoot, 'src', 'new-helper.ts'), 'export function hi() {}\n', 'utf8');

    const app = new Hono();
    app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));

    // 1. Directory tree
    const treeRes = await app.request(
      `/api/workbench/tree?workspacePath=${encodeURIComponent(tmpRoot)}`,
    );
    assert.equal(treeRes.status, 200);
    const treeData = (await treeRes.json()) as {
      entries: Array<{ name: string; kind: string }>;
    };
    assert.deepEqual(
      treeData.entries.map((e) => `${e.kind}:${e.name}`),
      ['directory:src', 'file:README.md'],
    );

    // 2. Path traversal blocked
    const escapeRes = await app.request(
      `/api/workbench/file?workspacePath=${encodeURIComponent(tmpRoot)}&path=${encodeURIComponent('../outside.txt')}`,
    );
    assert.equal(escapeRes.status, 400);

    // 3. File read + write
    const fileRes = await app.request(
      `/api/workbench/file?workspacePath=${encodeURIComponent(tmpRoot)}&path=README.md`,
    );
    assert.equal(fileRes.status, 200);
    const fileData = (await fileRes.json()) as { content: string; isBinary: boolean };
    assert.equal(fileData.isBinary, false);
    assert.match(fileData.content, /# Hello World/);

    const saveRes = await app.request('/api/workbench/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath: tmpRoot,
        path: 'src/saved.ts',
        content: 'export const saved = true;\n',
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(
      fs.readFileSync(path.join(tmpRoot, 'src', 'saved.ts'), 'utf8'),
      'export const saved = true;\n',
    );

    // 4. Search files
    const searchRes = await app.request(
      `/api/workbench/files/search?workspacePath=${encodeURIComponent(tmpRoot)}&q=helper`,
    );
    assert.equal(searchRes.status, 200);
    const searchData = (await searchRes.json()) as { files: Array<{ path: string }> };
    assert.deepEqual(searchData.files.map((f) => f.path), ['src/new-helper.ts']);

    // 5. Git diff (all, staged, unstaged)
    const allDiffRes = await app.request(
      `/api/workbench/git-diff?workspacePath=${encodeURIComponent(tmpRoot)}&scope=all`,
    );
    assert.equal(allDiffRes.status, 200);
    const allDiff = (await allDiffRes.json()) as WorkbenchGitDiffResponse;
    assert.equal(allDiff.isGitRepo, true);
    assert.equal(allDiff.branch, 'main');
    assert.equal(allDiff.files.length, 4); // README.md, src/app.ts, src/new-helper.ts, src/saved.ts
    assert.ok(allDiff.totalAdditions >= 5);

    const stagedDiffRes = await app.request(
      `/api/workbench/git-diff?workspacePath=${encodeURIComponent(tmpRoot)}&scope=staged`,
    );
    const stagedDiff = (await stagedDiffRes.json()) as WorkbenchGitDiffResponse;
    assert.deepEqual(stagedDiff.files.map((f) => f.path), ['src/app.ts']);
  } finally {
    terminals.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workbench PTY terminal: create, WebSocket interactive I/O, resize, scrollback, and kill', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-pty-test-'));
  const terminals = new TerminalManager({ available: true });
  const app = new Hono();
  app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  server.on('upgrade', (req, socket, head) => {
    terminals.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', () => resolve());
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    const createRes = await fetch(`http://127.0.0.1:${port}/api/workbench/terminals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: tmpRoot, cols: 90, rows: 26 }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string; title: string } };
    assert.ok(session.id);

    const marker = `L2Y_PTY_OK_${Date.now()}`;
    const received = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workbench/terminals/${session.id}/ws`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      let acc = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out waiting for PTY output. Got: ${acc}`));
      }, 8000);

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
        ws.send(JSON.stringify({ type: 'input', data: `echo ${marker}\r` }));
      });

      ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw)) as { type: string; data?: string; scrollback?: string };
        if (parsed.type === 'ready' && parsed.scrollback) {
          acc += parsed.scrollback;
        } else if (parsed.type === 'output' && parsed.data) {
          acc += parsed.data;
        }
        if (acc.includes(marker)) {
          clearTimeout(timer);
          ws.close();
          resolve(acc);
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.ok(received.includes(marker));

    const delRes = await fetch(`http://127.0.0.1:${port}/api/workbench/terminals/${session.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
  } finally {
    terminals.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workbench local-file: previews workspace and external files, detects pdf/image/binary, and enforces local guards', async () => {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-local-file-test-')));
  const workspaceDir = path.join(baseTmp, 'workspace');
  const outsideDir = path.join(baseTmp, 'outside');
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const insideFile = path.join(workspaceDir, 'src', 'hello.ts');
  fs.writeFileSync(insideFile, 'export const hello = "world";\n', 'utf8');

  const outsideFile = path.join(outsideDir, 'notes.md');
  fs.writeFileSync(outsideFile, '# External Note\nLine 2\n', 'utf8');

  const pdfFile = path.join(outsideDir, 'report.pdf');
  fs.writeFileSync(pdfFile, '%PDF-1.4\n%fake\n', 'utf8');

  const pngFile = path.join(outsideDir, 'preview.png');
  fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const docxFile = path.join(outsideDir, 'document.docx');
  fs.writeFileSync(docxFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x14, 0x00]));

  const terminals = new TerminalManager({ available: true });
  try {
    const blockedApp = new Hono();
    blockedApp.route('/api/workbench', createWorkbenchRoutes({ available: false, terminals }));
    const blockedRes = await blockedApp.request(
      `/api/workbench/local-file?path=${encodeURIComponent(outsideFile)}`,
    );
    assert.equal(blockedRes.status, 403);
    assert.equal(((await blockedRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');

    const app = new Hono();
    app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));

    const crossSiteRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(outsideFile)}`,
      { headers: { 'Sec-Fetch-Site': 'cross-site' } },
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(((await crossSiteRes.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');

    // Inside workspace
    const insideRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(insideFile)}&workspacePath=${encodeURIComponent(workspaceDir)}`,
    );
    assert.equal(insideRes.status, 200);
    const insideData = (await insideRes.json()) as {
      path: string;
      absPath: string;
      inWorkspace?: boolean;
      readOnly?: boolean;
      isBinary: boolean;
      content: string;
    };
    assert.equal(insideData.inWorkspace, true);
    assert.equal(insideData.readOnly, false);
    assert.equal(insideData.path, 'src/hello.ts');
    assert.equal(insideData.absPath, insideFile);
    assert.equal(insideData.isBinary, false);
    assert.equal(insideData.content, 'export const hello = "world";\n');

    // Outside workspace (with workspacePath provided)
    const outsideRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(outsideFile)}&workspacePath=${encodeURIComponent(workspaceDir)}`,
    );
    assert.equal(outsideRes.status, 200);
    const outsideData = (await outsideRes.json()) as {
      path: string;
      absPath: string;
      inWorkspace?: boolean;
      readOnly?: boolean;
      content: string;
    };
    assert.equal(outsideData.inWorkspace, false);
    assert.equal(outsideData.readOnly, true);
    assert.equal(outsideData.path, outsideFile);
    assert.equal(outsideData.absPath, outsideFile);
    assert.equal(outsideData.content, '# External Note\nLine 2\n');

    // Without workspacePath (independent chat)
    const independentRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(outsideFile)}`,
    );
    assert.equal(independentRes.status, 200);
    const independentData = (await independentRes.json()) as {
      path: string;
      inWorkspace?: boolean;
      readOnly?: boolean;
      content: string;
    };
    assert.equal(independentData.inWorkspace, false);
    assert.equal(independentData.readOnly, true);
    assert.equal(independentData.path, outsideFile);
    assert.equal(independentData.content, '# External Note\nLine 2\n');

    // PDF
    const pdfRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(pdfFile)}`,
    );
    assert.equal(pdfRes.status, 200);
    const pdfData = (await pdfRes.json()) as {
      isBinary: boolean;
      isPdf?: boolean;
      isImage: boolean;
      content: string;
    };
    assert.equal(pdfData.isBinary, true);
    assert.equal(pdfData.isPdf, true);
    assert.equal(pdfData.isImage, false);
    assert.equal(pdfData.content, '');

    // PNG image
    const pngRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(pngFile)}`,
    );
    assert.equal(pngRes.status, 200);
    const pngData = (await pngRes.json()) as {
      isBinary: boolean;
      isPdf?: boolean;
      isImage: boolean;
    };
    assert.equal(pngData.isBinary, true);
    assert.equal(pngData.isImage, true);
    assert.equal(pngData.isPdf, false);

    // Non-previewable binary (.docx)
    const docxRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(docxFile)}`,
    );
    assert.equal(docxRes.status, 200);
    const docxData = (await docxRes.json()) as {
      isBinary: boolean;
      isPdf?: boolean;
      isImage: boolean;
    };
    assert.equal(docxData.isBinary, true);
    assert.equal(docxData.isImage, false);
    assert.equal(docxData.isPdf, false);

    // Directory path -> 400 IS_DIRECTORY
    const dirRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(outsideDir)}`,
    );
    assert.equal(dirRes.status, 400);
    assert.equal(((await dirRes.json()) as { code: string }).code, 'IS_DIRECTORY');

    // Missing file -> 404 NOT_FOUND
    const missingRes = await app.request(
      `/api/workbench/local-file?path=${encodeURIComponent(path.join(outsideDir, 'missing.txt'))}`,
    );
    assert.equal(missingRes.status, 404);
    assert.equal(((await missingRes.json()) as { code: string }).code, 'NOT_FOUND');

    // Relative path -> 400 INVALID_PATH
    const relRes = await app.request('/api/workbench/local-file?path=relative/file.txt');
    assert.equal(relRes.status, 400);
    assert.equal(((await relRes.json()) as { code: string }).code, 'INVALID_PATH');
  } finally {
    terminals.closeAll();
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('workbench git-diff compares the working tree with an empty tree before the first commit', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-workbench-unborn-'));
  const terminals = new TerminalManager({ available: true });
  t.after(() => {
    terminals.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRoot, stdio: 'ignore' });
  const filePath = path.join(tmpRoot, 'notes.txt');
  fs.writeFileSync(filePath, 'first\nstaged\n');
  execFileSync('git', ['add', 'notes.txt'], { cwd: tmpRoot });
  fs.writeFileSync(filePath, 'first\nworking\nlast\n');

  const app = createWorkbenchRoutes({ available: true, terminals });
  for (const [scope, status, additions, deletions, patch] of [
    ['all', 'A', 3, 0, '@@ -0,0 +1,3 @@\n+first\n+working\n+last'],
    ['staged', 'A', 2, 0, '@@ -0,0 +1,2 @@\n+first\n+staged'],
    ['unstaged', 'M', 2, 1, '@@ -1,2 +1,3 @@\n first\n-staged\n+working\n+last'],
  ] as const) {
    const res = await app.request(`/git-diff?workspacePath=${encodeURIComponent(tmpRoot)}&scope=${scope}`);
    assert.equal(res.status, 200);
    const diff = (await res.json()) as WorkbenchGitDiffResponse;
    assert.deepEqual(diff.files, [
      { path: 'notes.txt', status, staged: true, unstaged: true, additions, deletions, isBinary: false, patch },
    ], scope);
    assert.equal(diff.totalAdditions, additions);
    assert.equal(diff.totalDeletions, deletions);
  }
});

test('workbench git-diff handles non-ASCII filenames and subdirectory workspaces', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-workbench-subdir-test-'));
  const terminals = new TerminalManager({ available: true });
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRoot });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpRoot });

    const subWorkspace = path.join(tmpRoot, 'apps', 'web');
    const siblingDir = path.join(tmpRoot, 'apps', 'other');
    fs.mkdirSync(path.join(subWorkspace, '中文目录'), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    fs.writeFileSync(path.join(subWorkspace, '中文文件.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(siblingDir, 'sibling.ts'), 'export const sibling = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRoot });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRoot, stdio: 'ignore' });

    // Modify tracked non-ASCII file inside subWorkspace, add untracked non-ASCII file, and modify outside sibling.
    fs.writeFileSync(
      path.join(subWorkspace, '中文文件.ts'),
      'export const a = 2;\nexport const b = 3;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(subWorkspace, '中文目录', '新文件.ts'),
      'export const c = 4;\n',
      'utf8',
    );
    fs.writeFileSync(path.join(siblingDir, 'sibling.ts'), 'export const sibling = 2;\n', 'utf8');
    fs.writeFileSync(path.join(siblingDir, 'outside.ts'), 'export const out = true;\n', 'utf8');

    const app = new Hono();
    app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));

    // Repo root: non-ASCII files should retain full patches & additions
    const rootRes = await app.request(
      `/api/workbench/git-diff?workspacePath=${encodeURIComponent(tmpRoot)}&scope=all`,
    );
    assert.equal(rootRes.status, 200);
    const rootDiff = (await rootRes.json()) as WorkbenchGitDiffResponse;
    const rootZhTracked = rootDiff.files.find((f) => f.path === 'apps/web/中文文件.ts');
    const rootZhUntracked = rootDiff.files.find((f) => f.path === 'apps/web/中文目录/新文件.ts');
    assert.ok(rootZhTracked, 'expected non-ASCII tracked file in repo root diff');
    assert.ok(rootZhTracked.patch.includes('+export const b = 3;'));
    assert.equal(rootZhTracked.additions, 2);
    assert.ok(rootZhUntracked, 'expected non-ASCII untracked file in repo root diff');
    assert.ok(rootZhUntracked.patch.includes('+export const c = 4;'));
    assert.equal(rootZhUntracked.additions, 1);

    // Subdirectory workspace: excludes sibling changes and strips repo prefix
    for (const scope of ['all', 'unstaged'] as const) {
      const subRes = await app.request(
        `/api/workbench/git-diff?workspacePath=${encodeURIComponent(subWorkspace)}&scope=${scope}`,
      );
      assert.equal(subRes.status, 200);
      const subDiff = (await subRes.json()) as WorkbenchGitDiffResponse;
      assert.deepEqual(
        subDiff.files.map((f) => f.path).sort(),
        ['中文文件.ts', '中文目录/新文件.ts'].sort(),
      );
      const tracked = subDiff.files.find((f) => f.path === '中文文件.ts');
      const untracked = subDiff.files.find((f) => f.path === '中文目录/新文件.ts');
      assert.ok(tracked && tracked.patch.includes('+export const a = 2;'));
      assert.equal(tracked.additions, 2);
      assert.ok(untracked && untracked.patch.includes('+export const c = 4;'));
      assert.equal(untracked.additions, 1);
    }

    // Staged scope inside subdirectory workspace
    execFileSync('git', ['add', 'apps/web/中文文件.ts', 'apps/other/sibling.ts'], { cwd: tmpRoot });
    const stagedSubRes = await app.request(
      `/api/workbench/git-diff?workspacePath=${encodeURIComponent(subWorkspace)}&scope=staged`,
    );
    assert.equal(stagedSubRes.status, 200);
    const stagedSubDiff = (await stagedSubRes.json()) as WorkbenchGitDiffResponse;
    assert.deepEqual(stagedSubDiff.files.map((f) => f.path), ['中文文件.ts']);
    assert.ok(stagedSubDiff.files[0].patch.includes('+export const b = 3;'));
  } finally {
    terminals.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function sendRawUpgrade(port: number, reqPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        [
          `GET ${reqPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'),
      );
    });
    let acc = '';
    socket.on('data', (chunk) => {
      acc += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(acc));
    socket.on('close', () => resolve(acc));
    socket.on('error', reject);
  });
}

test('workbench TerminalManager rejects malformed upgrade paths with 400 and evicts exited sessions after TTL', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-pty-ttl-test-'));
  const terminals = new TerminalManager({ available: true, exitedSessionTtlMs: 40 });
  const app = new Hono();
  app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  server.on('upgrade', (req, socket, head) => {
    if (!terminals.handleUpgrade(req, socket, head)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', () => resolve());
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    // 1. Malformed percent-encoding in terminal WebSocket path -> 400 Bad Request
    const badRes = await sendRawUpgrade(port, '/api/workbench/terminals/%E0%A4%A/ws');
    assert.match(badRes, /^HTTP\/1\.1 400 Bad Request/);

    // 2. Unhandled upgrade path -> 404 Not Found
    const unknownRes = await sendRawUpgrade(port, '/api/unknown/ws');
    assert.match(unknownRes, /^HTTP\/1\.1 404 Not Found/);

    // 3. Exited terminal session is evicted after TTL once no clients remain
    const session = await terminals.create({ workspacePath: tmpRoot, cols: 80, rows: 24 });
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workbench/terminals/${session.id}/ws`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for terminal exit'));
      }, 8000);

      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string };
        if (msg.type === 'ready') {
          ws.send(JSON.stringify({ type: 'input', data: 'exit\r' }));
        } else if (msg.type === 'exit') {
          clearTimeout(timer);
          ws.close();
        }
      });
      ws.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const deadline = Date.now() + 2000;
    while (terminals.get(session.id) !== undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(terminals.get(session.id), undefined);
    assert.equal(terminals.list(tmpRoot).length, 0);
  } finally {
    terminals.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workbench routes allow configured L2Y_TRUSTED_ORIGINS and block untrusted or cross-site origins', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-workbench-trusted-'));
  const terminals = new TerminalManager({ available: true });
  const prev = process.env.L2Y_TRUSTED_ORIGINS;
  process.env.L2Y_TRUSTED_ORIGINS = 'http://arch.hs.internal,http://100.64.0.2:5173';
  try {
    const app = new Hono();
    app.route('/api/workbench', createWorkbenchRoutes({ available: true, terminals }));
    const url = `/api/workbench/tree?workspacePath=${encodeURIComponent(tmpRoot)}`;

    assert.equal(
      (await app.request(url, { headers: { Origin: 'http://arch.hs.internal', 'Sec-Fetch-Site': 'same-origin' } })).status,
      200,
    );
    const crossSite = await app.request(url, {
      headers: { Origin: 'http://arch.hs.internal', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(((await crossSite.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');

    const untrusted = await app.request(url, {
      headers: { Origin: 'https://arch.hs.internal', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(((await untrusted.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_TRUSTED_ORIGINS;
    } else {
      process.env.L2Y_TRUSTED_ORIGINS = prev;
    }
    terminals.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
