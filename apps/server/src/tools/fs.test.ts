import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { editFileTool, writeFileTool } from './fs.js';
import { executeToolWithApproval, type ToolExecContext } from './registry.js';

function setup(t: TestContext) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-file-approval-'));
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }));
  const ctx: ToolExecContext = { workspacePath, requestApproval: async () => true };
  return { ctx, file: path.join(workspacePath, 'sample.txt') };
}

const edit = { path: 'sample.txt', oldText: 'alpha', newText: 'A' };
const write = { path: 'sample.txt', content: 'new' };
const conflict = /changed since approval preview/;

test('edit_file rejects changes outside the approved match even when the size is unchanged', async (t) => {
  const { ctx, file } = setup(t);
  fs.writeFileSync(file, 'alpha\n123');
  ctx.requestApproval = async (_, __, payload) => {
    assert.match(String(payload.diff), /-alpha\n\+A/);
    fs.writeFileSync(file, 'alpha\n456');
    return true;
  };
  await assert.rejects(executeToolWithApproval(editFileTool, edit, ctx), conflict);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha\n456');
});

test('write_file never overwrites a file created during approval or recreates a deleted one', async (t) => {
  const { ctx, file } = setup(t);
  ctx.requestApproval = async (_, __, payload) => {
    assert.equal(payload.mode, 'create');
    fs.writeFileSync(file, 'other');
    return true;
  };
  await assert.rejects(executeToolWithApproval(writeFileTool, write, ctx), conflict);
  assert.equal(fs.readFileSync(file, 'utf8'), 'other');

  ctx.requestApproval = async (_, __, payload) => {
    assert.equal(payload.mode, 'overwrite');
    fs.unlinkSync(file);
    return true;
  };
  await assert.rejects(executeToolWithApproval(writeFileTool, write, ctx), conflict);
  assert.equal(fs.existsSync(file), false);
});

test('write_file rejects replacements with identical contents and changes without a text diff', async (t) => {
  const { ctx, file } = setup(t);
  fs.writeFileSync(file, 'original');
  ctx.requestApproval = async () => {
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, 'original');
    return true;
  };
  await assert.rejects(executeToolWithApproval(writeFileTool, write, ctx), conflict);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');

  for (const size of [8, 1024 * 1024 + 1]) {
    const data = Buffer.alloc(size);
    fs.writeFileSync(file, data);
    ctx.requestApproval = async () => {
      data[size - 1] = 1;
      fs.writeFileSync(file, data);
      return true;
    };
    await assert.rejects(executeToolWithApproval(writeFileTool, write, ctx), conflict);
    assert.deepEqual(fs.readFileSync(file), data);
  }
});

test('unchanged approvals allow creation, editing and shortening the original file', async (t) => {
  const { ctx, file } = setup(t);
  await executeToolWithApproval(writeFileTool, { path: edit.path, content: 'alpha\nbeta' }, ctx);
  await executeToolWithApproval(editFileTool, edit, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), 'A\nbeta');
  await executeToolWithApproval(writeFileTool, write, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
});

test('denied and cancelled approvals never run prepared file changes', async (t) => {
  const { ctx, file } = setup(t);
  fs.writeFileSync(file, 'alpha');
  ctx.requestApproval = async () => false;
  await assert.rejects(executeToolWithApproval(editFileTool, edit, ctx), /denied by user/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha');

  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.requestApproval = async () => {
    controller.abort();
    return true;
  };
  await assert.rejects(executeToolWithApproval(writeFileTool, write, ctx), { name: 'AbortError' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha');
});

test('two approvals for the same version cannot both commit', async (t) => {
  const { ctx, file } = setup(t);
  fs.writeFileSync(file, 'alpha');
  let release: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  let count = 0;
  ctx.requestApproval = async () => {
    if (++count === 2) release();
    await ready;
    return true;
  };
  const results = await Promise.allSettled([
    executeToolWithApproval(writeFileTool, write, ctx),
    executeToolWithApproval(editFileTool, edit, ctx),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.match(String(results.find((result) => result.status === 'rejected')?.reason), conflict);
  assert.match(fs.readFileSync(file, 'utf8'), /^(new|A)$/);
});
