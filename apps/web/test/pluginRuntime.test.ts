import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file:')
    ) {
      const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
      if (existsSync(fileURLToPath(new URL(tsSpecifier, context.parentURL)))) {
        return nextResolve(tsSpecifier, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { checkPluginRuntimeResult } = await import('../src/api/client.ts');

test('plugin controls report startup errors even when configuration was saved', () => {
  assert.throws(
    () => checkPluginRuntimeResult({ runtimeState: { status: 'error', lastError: '插件目录不存在' } }),
    /插件目录不存在/,
  );
  assert.throws(() => checkPluginRuntimeResult({ runtimeState: { status: 'error' } }), /插件启动失败/);
  checkPluginRuntimeResult({ runtimeState: { status: 'running' } });
  checkPluginRuntimeResult({ runtimeState: { status: 'stopped', lastError: 'previous failure' } });
});
