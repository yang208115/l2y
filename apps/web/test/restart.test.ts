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

const { restartServer, subscribeRoomEvents } = await import('../src/api/client.ts');

function health(instanceId?: string) {
  return Response.json({ name: 'l2y-server', ok: true, instanceId });
}

test('restart posts once and waits through downtime and stale health responses', async (t) => {
  const responses = [
    health('old'),
    Response.json({ restarting: true }, { status: 202 }),
    new Response(null, { status: 502 }),
    health('old'),
    health('new'),
  ];
  const requests = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await restartServer();
  assert.equal(requests.mock.callCount(), 5);
  const posts = requests.mock.calls.filter(({ arguments: [, init] }) => init?.method === 'POST');
  assert.equal(posts.length, 1);
  const [url, init] = posts[0].arguments;
  assert.equal(url, '/api/server/restart');
  assert.equal(init.headers['x-l2y-instance'], 'old');
});

test('a legacy server never receives a restart request', async (t) => {
  const requests = t.mock.method(globalThis, 'fetch', async () => health());
  await assert.rejects(restartServer(), /不支持网页重启/);
  assert.equal(requests.mock.callCount(), 1);
});

test('a busy response is surfaced immediately', async (t) => {
  const requests = t.mock.method(globalThis, 'fetch', async (url: string) =>
    url === '/api/health' ? health('old') : Response.json({ error: '任务进行中' }, { status: 409 }),
  );
  await assert.rejects(restartServer(), /任务进行中/);
  assert.equal(requests.mock.callCount(), 2);
});

test('only closed room streams need a manual retry and unsubscribe cancels it', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
  const streams: TestStream[] = [];
  class TestStream extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    onerror?: (event: Event) => void;
    constructor() {
      super();
      streams.push(this);
    }
    close() { this.readyState = TestStream.CLOSED; }
  }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: TestStream });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const unsubscribe = subscribeRoomEvents('room', () => {});
  streams[0].onerror?.(new Event('error'));
  t.mock.timers.tick(2100);
  assert.equal(streams.length, 1);
  streams[0].close();
  streams[0].onerror?.(new Event('error'));
  t.mock.timers.tick(2100);
  assert.equal(streams.length, 2);
  streams[1].close();
  streams[1].onerror?.(new Event('error'));
  unsubscribe();
  t.mock.timers.tick(2100);
  assert.equal(streams.length, 2);
});
