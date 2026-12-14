import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFsRoutes, type DirectoryListing, type PickDirectoryResult } from './fs.js';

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
