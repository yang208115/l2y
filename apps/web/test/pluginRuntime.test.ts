import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPluginRuntimeResult } from '../src/api/client.ts';

test('plugin controls report startup errors even when configuration was saved', () => {
  assert.throws(
    () => checkPluginRuntimeResult({ runtimeState: { status: 'error', lastError: '插件目录不存在' } }),
    /插件目录不存在/,
  );
  assert.throws(() => checkPluginRuntimeResult({ runtimeState: { status: 'error' } }), /插件启动失败/);
  checkPluginRuntimeResult({ runtimeState: { status: 'running' } });
  checkPluginRuntimeResult({ runtimeState: { status: 'stopped', lastError: 'previous failure' } });
});
