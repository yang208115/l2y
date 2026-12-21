import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolExecContext } from './registry.js';
import { runCommandTool } from './shell.js';

const node = `"${process.execPath}"`;
const windows = process.platform === 'win32';

function setup(t: TestContext) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-command-'));
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }));
  const ctx: ToolExecContext = { workspacePath, requestApproval: async () => true };
  const heartbeat = path.join(workspacePath, 'heartbeat');
  fs.writeFileSync(path.join(workspacePath, 'worker.cjs'), `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(), 7000);
    setInterval(() => {
      if (!fs.existsSync('heartbeat')) process.exit();
      fs.appendFileSync('heartbeat', '.');
    }, 30);
    fs.writeFileSync('heartbeat', 'started');
    console.log('ready');
  `);
  return { ctx, heartbeat };
}

async function assertWorkerStopped(heartbeat: string) {
  // A killed process may remain a zombie until its new parent reaps it.
  await delay(100);
  const size = fs.statSync(heartbeat).size;
  await delay(200);
  assert.equal(fs.statSync(heartbeat).size, size);
}

test('run_command timeout stops a worker holding the output pipes after shell exit', { timeout: 5000 }, async (t) => {
  const { ctx, heartbeat } = setup(t);
  const command = windows ? `${node} worker.cjs` : `${node} worker.cjs &`;
  const result = await runCommandTool.execute({ command, timeoutMs: 1000 }, ctx);
  assert.match(result, /TIMED_OUT: true/);
  assert.match(result, /ready/);
  await assertWorkerStopped(heartbeat);
});

test('run_command cancellation cleans up descendants with redirected output', { timeout: 5000 }, async (t) => {
  const { ctx, heartbeat } = setup(t);
  fs.writeFileSync(path.join(ctx.workspacePath, 'parent.cjs'), `
    const fs = require('node:fs');
    require('node:child_process').spawn(process.execPath, ['worker.cjs'], { stdio: 'ignore' });
    const timer = setInterval(() => {
      if (fs.existsSync('heartbeat')) {
        clearInterval(timer);
        console.log('ready');
      }
    }, 20);
    setTimeout(() => process.exit(), 7000);
  `);
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.onOutput = (chunk) => {
    if (chunk.includes('ready')) controller.abort();
  };
  await assert.rejects(runCommandTool.execute({ command: `${node} parent.cjs` }, ctx), /Command aborted/);
  await assertWorkerStopped(heartbeat);
});

test('run_command stops waiting for pipes inherited by a separate session', {
  skip: windows,
  timeout: 5000,
}, async (t) => {
  const { ctx, heartbeat } = setup(t);
  fs.writeFileSync(path.join(ctx.workspacePath, 'detached.cjs'), `
    require('node:child_process').spawn(process.execPath, ['worker.cjs'], {
      detached: true, stdio: 'inherit',
    }).unref();
  `);
  const result = await runCommandTool.execute({ command: `${node} detached.cjs`, timeoutMs: 1000 }, ctx);
  assert.match(result, /TIMED_OUT: true/);
  assert.match(result, /ready/);
  fs.unlinkSync(heartbeat);
});

test('run_command preserves normal exit status and flushes both streams', async (t) => {
  const { ctx } = setup(t);
  let output = '';
  ctx.onOutput = (chunk) => { output += chunk; };
  const command = `${node} -e "console.log('out'); console.error('err'); process.exitCode = 2"`;
  const result = await runCommandTool.execute({ command }, ctx);
  assert.match(result, /EXIT_CODE: 2/);
  assert.match(result, /STDOUT:\nout/);
  assert.match(result, /STDERR:\nerr/);
  assert.match(output, /out/);
  assert.match(output, /err/);
});
