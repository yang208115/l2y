import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createFsRoutes,
  type DirectoryListing,
  type OpenLocalPathResult,
  type PickDirectoryResult,
} from './fs.js';

test('createFsRoutes lists directories, marks git repos, toggles hidden dirs, and guards non-loopback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-fs-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, 'alpha', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'beta'));
  fs.mkdirSync(path.join(root, '.hidden-dir'));
  fs.writeFileSync(path.join(root, 'plain.txt'), 'hi');

  const blocked = createFsRoutes({ available: false });
  assert.equal((await blocked.request('/directories')).status, 403);
  assert.equal((await blocked.request('/pick-directory', { method: 'POST', body: '{}' })).status, 403);

  let pickedPath: string | undefined;
  const app = createFsRoutes({
    available: true,
    canPickNative: true,
    pickDirectory: async (initialPath) => {
      pickedPath = initialPath;
      return initialPath === 'cancel'
        ? { cancelled: true, path: null }
        : { cancelled: false, path: path.join(root, 'alpha') };
    },
  });

  const listRes = await app.request(`/directories?path=${encodeURIComponent(root)}`);
  assert.equal(listRes.status, 200);
  const listing = (await listRes.json()) as DirectoryListing;
  assert.equal(listing.current, root);
  assert.equal(listing.parent, path.dirname(root));
  assert.equal(listing.canPickNative, true);
  assert.deepEqual(listing.directories, [
    { name: 'alpha', path: path.join(root, 'alpha'), isGit: true },
    { name: 'beta', path: path.join(root, 'beta'), isGit: false },
  ]);

  const hiddenRes = await app.request(`/directories?path=${encodeURIComponent(root)}&showHidden=1`);
  assert.equal(hiddenRes.status, 200);
  const hiddenListing = (await hiddenRes.json()) as DirectoryListing;
  assert.equal(hiddenListing.directories.some((d) => d.name === '.hidden-dir'), true);

  const missingRes = await app.request(`/directories?path=${encodeURIComponent(path.join(root, 'missing'))}`);
  assert.equal(missingRes.status, 400);

  const pickRes = await app.request('/pick-directory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initialPath: root }),
  });
  assert.equal(pickRes.status, 200);
  assert.equal(pickedPath, root);
  assert.deepEqual((await pickRes.json()) as PickDirectoryResult, {
    cancelled: false,
    path: path.join(root, 'alpha'),
  });

  const cancelRes = await app.request('/pick-directory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initialPath: 'cancel' }),
  });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual((await cancelRes.json()) as PickDirectoryResult, {
    cancelled: true,
    path: null,
  });
});

test('createFsRoutes serves local files safely and opens local paths with loopback & origin guards', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-fs-file-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const subDir = path.join(root, 'docs');
  fs.mkdirSync(subDir);

  const xlsxPath = path.join(subDir, '胡玲三_个人简历.xlsx');
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
  fs.writeFileSync(xlsxPath, xlsxBytes);

  const pngPath = path.join(subDir, 'preview.png');
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const htmlPath = path.join(subDir, 'page.html');
  fs.writeFileSync(htmlPath, '<script>alert(1)</script>');

  const svgPath = path.join(subDir, 'icon.svg');
  fs.writeFileSync(svgPath, '<svg onload="alert(1)"></svg>');

  const emptyPath = path.join(subDir, 'empty.txt');
  fs.writeFileSync(emptyPath, '');

  const blocked = createFsRoutes({ available: false });
  const blockedFileRes = await blocked.request(`/file?path=${encodeURIComponent(xlsxPath)}`);
  assert.equal(blockedFileRes.status, 403);
  assert.equal(((await blockedFileRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');

  const blockedOpenRes = await blocked.request('/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: xlsxPath }),
  });
  assert.equal(blockedOpenRes.status, 403);
  assert.equal(((await blockedOpenRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');

  const opened: string[] = [];
  const app = createFsRoutes({
    available: true,
    canOpenNative: true,
    openPath: async (targetPath) => {
      opened.push(targetPath);
    },
  });

  // Cross-site guards
  for (const headers of [
    { 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://evil.example' },
  ] as Record<string, string>[]) {
    const resGet = await app.request(`/file?path=${encodeURIComponent(xlsxPath)}`, { headers });
    assert.equal(resGet.status, 403);
    assert.equal(((await resGet.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');

    const resPost = await app.request('/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: xlsxPath }),
    });
    assert.equal(resPost.status, 403);
    assert.equal(((await resPost.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');
  }

  // Loopback origin + same-origin succeeds and serves Chinese .xlsx with strict security headers
  const xlsxRes = await app.request(`/file?path=${encodeURIComponent(xlsxPath)}`, {
    headers: {
      Origin: 'http://127.0.0.1:5173',
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(xlsxRes.status, 200);
  assert.equal(
    xlsxRes.headers.get('content-type'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.equal(xlsxRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(xlsxRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(xlsxRes.headers.get('cache-control'), 'no-store');
  const xlsxDisp = xlsxRes.headers.get('content-disposition') ?? '';
  assert.match(xlsxDisp, /^attachment;/);
  assert.ok(xlsxDisp.includes(`filename*=UTF-8''${encodeURIComponent('胡玲三_个人简历.xlsx')}`));
  assert.deepEqual(Buffer.from(await xlsxRes.arrayBuffer()), xlsxBytes);

  // PNG inline by default, attachment with download=1
  const pngInline = await app.request(`/file?path=${encodeURIComponent(pngPath)}`);
  assert.equal(pngInline.status, 200);
  assert.equal(pngInline.headers.get('content-type'), 'image/png');
  assert.match(pngInline.headers.get('content-disposition') ?? '', /^inline;/);

  const pngDownload = await app.request(`/file?path=${encodeURIComponent(pngPath)}&download=1`);
  assert.equal(pngDownload.status, 200);
  assert.match(pngDownload.headers.get('content-disposition') ?? '', /^attachment;/);

  // HTML & SVG strictly forced to attachment (never inline)
  const htmlRes = await app.request(`/file?path=${encodeURIComponent(htmlPath)}`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-disposition') ?? '', /^attachment;/);

  const svgRes = await app.request(`/file?path=${encodeURIComponent(svgPath)}`);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get('content-disposition') ?? '', /^attachment;/);

  // Empty 0-byte file
  const emptyRes = await app.request(`/file?path=${encodeURIComponent(emptyPath)}`);
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.headers.get('content-length'), '0');
  assert.equal((await emptyRes.arrayBuffer()).byteLength, 0);

  // GET /file error cases
  assert.equal((await app.request('/file?path=relative/file.txt')).status, 400);
  assert.equal((await app.request(`/file?path=${encodeURIComponent(path.join(subDir, 'missing.xlsx'))}`)).status, 404);
  assert.equal((await app.request(`/file?path=${encodeURIComponent(subDir)}`)).status, 400);

  // POST /open validation & error cases
  assert.equal(
    (
      await app.request('/open', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ path: xlsxPath }),
      })
    ).status,
    415,
  );
  assert.equal(
    (
      await app.request('/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid json',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await app.request('/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'relative/path.xlsx' }),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await app.request('/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(subDir, 'missing.xlsx') }),
      })
    ).status,
    404,
  );

  // POST /open invokes openPath for both file and directory
  const openFileRes = await app.request('/open', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5173',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ path: xlsxPath }),
  });
  assert.equal(openFileRes.status, 200);
  assert.deepEqual((await openFileRes.json()) as OpenLocalPathResult, {
    ok: true,
    path: xlsxPath,
    kind: 'file',
  });

  const openDirRes = await app.request('/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: subDir }),
  });
  assert.equal(openDirRes.status, 200);
  assert.deepEqual((await openDirRes.json()) as OpenLocalPathResult, {
    ok: true,
    path: subDir,
    kind: 'directory',
  });
  assert.deepEqual(opened, [xlsxPath, subDir]);

  // No native opener -> 501 NO_NATIVE_OPENER
  const noOpenerApp = createFsRoutes({
    available: true,
    canOpenNative: false,
  });
  const noOpenerRes = await noOpenerApp.request('/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: xlsxPath }),
  });
  assert.equal(noOpenerRes.status, 501);
  assert.equal(((await noOpenerRes.json()) as { code: string }).code, 'NO_NATIVE_OPENER');

  // openPath throws -> 500 OPEN_FAILED
  const failingApp = createFsRoutes({
    available: true,
    canOpenNative: true,
    openPath: async () => {
      throw new Error('opener boom');
    },
  });
  const failedOpenRes = await failingApp.request('/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: xlsxPath }),
  });
  assert.equal(failedOpenRes.status, 500);
  assert.equal(((await failedOpenRes.json()) as { code: string }).code, 'OPEN_FAILED');
});

test('createFsRoutes allows configured L2Y_TRUSTED_ORIGINS while still rejecting untrusted and cross-site requests', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-fs-trusted-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'note.txt');
  fs.writeFileSync(filePath, 'hello', 'utf8');

  const app = createFsRoutes({ available: true });
  const prev = process.env.L2Y_TRUSTED_ORIGINS;
  process.env.L2Y_TRUSTED_ORIGINS = 'http://100.64.0.2:5173,http://arch.hs.internal';
  try {
    const trustedRes = await app.request(`/file?path=${encodeURIComponent(filePath)}`, {
      headers: { Origin: 'http://100.64.0.2:5173', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(trustedRes.status, 200);
    assert.equal(await trustedRes.text(), 'hello');

    const crossSiteRes = await app.request(`/file?path=${encodeURIComponent(filePath)}`, {
      headers: { Origin: 'http://100.64.0.2:5173', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteRes.status, 403);
    assert.equal(((await crossSiteRes.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');

    const evilRes = await app.request(`/file?path=${encodeURIComponent(filePath)}`, {
      headers: { Origin: 'http://evil.example.org', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(((await evilRes.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_TRUSTED_ORIGINS;
    } else {
      process.env.L2Y_TRUSTED_ORIGINS = prev;
    }
  }
});
