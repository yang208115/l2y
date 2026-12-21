import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginRoomEvent, RoomStreamEvent, Task } from '@l2y/shared';
import { RoomEventBus } from '../core/events.js';
import {
  PluginPanelStreamRegistry,
  projectRoomStreamEventToPluginEvents,
  subscribePluginRoomEvents,
} from './event-bridge.js';

function makeSampleTask(overrides?: Partial<Task>): Task {
  return {
    id: overrides?.id ?? 'task-1',
    roomId: overrides?.roomId ?? 'room-a',
    agent: overrides?.agent ?? 'personal',
    workspacePath: overrides?.workspacePath ?? '/secret/workspace/path',
    prompt: overrides?.prompt ?? 'SECRET_PROMPT_DO_NOT_LEAK',
    inputArtifactIds: overrides?.inputArtifactIds ?? ['art-secret-1'],
    externalSessionId: overrides?.externalSessionId ?? 'SECRET_EXT_SESSION',
    usage: overrides?.usage ?? {
      inputTokens: 120,
      outputTokens: 80,
      totalTokens: 200,
      cachedInputTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 15,
    },
    telemetry: overrides?.telemetry ?? {
      model: 'gpt-4o-mini',
      provider: 'openai',
      stepCount: 3,
      modelTimeMs: 450,
      decodeTimeMs: 300,
      toolTimeMs: 120,
      approvalWaitMs: 50,
      firstTokenMs: 110,
      peakSpeedTokPerSec: 95.5,
      latestSpeedTokPerSec: 88.2,
    },
    status: overrides?.status ?? 'completed',
    round: overrides?.round ?? 1,
    summary: overrides?.summary ?? 'SECRET_SUMMARY_DO_NOT_LEAK',
    error: overrides?.error ?? 'SECRET_ERROR_DO_NOT_LEAK',
    outputArtifactIds: overrides?.outputArtifactIds ?? [],
    startedAt: overrides?.startedAt ?? 1_000,
    finishedAt: overrides?.finishedAt ?? 2_000,
  };
}

test('bounded queue isolates slow consumer from synchronous bus.emit and fast consumer', async () => {
  const bus = new RoomEventBus();
  const task = makeSampleTask({ id: 'task-burst', roomId: 'room-a' });
  const fastReceived: RoomStreamEvent[] = [];
  const slowReceived: PluginRoomEvent[] = [];
  const overflowCounts: number[] = [];

  bus.subscribe('room-a', (event) => {
    fastReceived.push(event);
  });

  const sub = subscribePluginRoomEvents({
    bus,
    roomId: 'room-a',
    grantedEvents: ['task_lifecycle'],
    lookupTask: () => task,
    maxQueueSize: 8,
    onEvent: async (ev) => {
      if (ev.type === 'overflow') {
        overflowCounts.push(ev.droppedCount);
      } else {
        slowReceived.push(ev);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    },
  });

  const emitStart = Date.now();
  for (let i = 0; i < 60; i += 1) {
    bus.emit('room-a', {
      type: 'task_updated',
      task: { ...task, round: i + 1 },
    });
  }
  const emitElapsedMs = Date.now() - emitStart;

  // Synchronous emit must finish immediately without waiting on the slow consumer.
  assert.equal(fastReceived.length, 60);
  assert.ok(emitElapsedMs < 100, `Expected non-blocking emit, took ${emitElapsedMs}ms`);
  assert.ok(sub.stats().queued <= 8, `Expected queue <= 8, got ${sub.stats().queued}`);
  assert.ok(sub.stats().droppedTotal > 0, 'Expected overflow drops under burst load');

  // Allow slow consumer to drain remaining bounded queue.
  await new Promise((resolve) => setTimeout(resolve, 260));
  sub.unsubscribe();

  assert.ok(overflowCounts.reduce((a, b) => a + b, 0) > 0, 'Expected overflow event delivery');
  assert.ok(slowReceived.length > 0 && slowReceived.length <= 10);
});

test('strict allowlist projection strips sensitive fields and honors topic permissions', () => {
  const task = makeSampleTask();
  const lookup = (id: string) => (id === task.id ? task : undefined);

  const nonSummaryEvents: RoomStreamEvent[] = [
    {
      type: 'message_created',
      message: {
        id: 'm1',
        roomId: 'room-a',
        senderType: 'user',
        senderName: 'owner',
        content: 'SECRET_MESSAGE_CONTENT',
        artifactIds: [],
        createdAt: 1000,
      },
    },
    {
      type: 'draft_updated',
      roomId: 'room-a',
      draft: {
        taskId: task.id,
        agent: 'personal',
        startedAt: 1000,
        content: 'SECRET_DRAFT_CONTENT',
        reasoning: 'SECRET_REASONING',
        reasoningDurationMs: 10,
        toolCalls: [],
      },
    },
    {
      type: 'approval_requested',
      approval: {
        id: 'ap1',
        roomId: 'room-a',
        taskId: task.id,
        agent: 'personal',
        toolName: 'run_command',
        description: 'SECRET_APPROVAL_DESC',
        payload: { cmd: 'SECRET_CMD' },
        status: 'pending',
        createdAt: 1000,
      },
    },
    {
      type: 'artifact_created',
      artifact: {
        id: 'art1',
        roomId: 'room-a',
        taskId: task.id,
        producer: 'personal',
        type: 'command_log',
        title: 'SECRET_ART_TITLE',
        summary: 'SECRET_ART_SUMMARY',
        filePath: '/secret/file',
        byteSize: 10,
        createdAt: 1000,
      },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'text_delta', delta: 'SECRET_TEXT_DELTA' },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'reasoning_delta', delta: 'SECRET_REASONING_DELTA' },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'tool_start', toolCallId: 't1', toolName: 'read_file', input: { path: 'SECRET_TOOL_INPUT' } },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'tool_output', toolCallId: 't1', toolName: 'read_file', output: 'SECRET_TOOL_OUTPUT' },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'tool_end', toolCallId: 't1', toolName: 'read_file', outputSummary: 'SECRET_TOOL_SUMMARY' },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'completed', finalText: 'SECRET_FINAL_TEXT' },
    },
    {
      type: 'agent_event',
      roomId: 'room-a',
      taskId: task.id,
      agent: 'personal',
      event: { type: 'failed', error: 'SECRET_FAILED_ERROR' },
    },
  ];

  const bothTopics = new Set<'task_lifecycle' | 'task_usage'>(['task_lifecycle', 'task_usage']);
  for (const event of nonSummaryEvents) {
    assert.deepEqual(projectRoomStreamEventToPluginEvents('room-a', event, bothTopics, lookup), []);
  }

  // Lifecycle-only omits usage fields and never leaks task secrets.
  const lifecycleOnly = projectRoomStreamEventToPluginEvents(
    'room-a',
    { type: 'task_updated', task },
    new Set(['task_lifecycle']),
    lookup,
    2000,
  );
  assert.equal(lifecycleOnly.length, 1);
  assert.equal(lifecycleOnly[0].type, 'task_lifecycle');
  const lifecycleJson = JSON.stringify(lifecycleOnly);
  for (const sentinel of [
    'SECRET_PROMPT_DO_NOT_LEAK',
    'SECRET_SUMMARY_DO_NOT_LEAK',
    'SECRET_ERROR_DO_NOT_LEAK',
    'SECRET_EXT_SESSION',
    '/secret/workspace/path',
    'inputTokens',
    'outputTokens',
  ]) {
    assert.equal(lifecycleJson.includes(sentinel), false, `Leaked ${sentinel}`);
  }

  // Usage-only omits lifecycle fields and never leaks task secrets.
  const usageOnly = projectRoomStreamEventToPluginEvents(
    'room-a',
    { type: 'task_updated', task },
    new Set(['task_usage']),
    lookup,
    2000,
  );
  assert.equal(usageOnly.length, 1);
  assert.equal(usageOnly[0].type, 'task_usage');
  const usageJson = JSON.stringify(usageOnly);
  for (const sentinel of [
    'SECRET_PROMPT_DO_NOT_LEAK',
    'SECRET_SUMMARY_DO_NOT_LEAK',
    'SECRET_ERROR_DO_NOT_LEAK',
    'SECRET_EXT_SESSION',
    '/secret/workspace/path',
    'modelTimeMs',
    'approvalWaitMs',
  ]) {
    assert.equal(usageJson.includes(sentinel), false, `Leaked ${sentinel}`);
  }
});

test('unsubscribe and stream registry revoke cleanly release RoomEventBus listeners', () => {
  const bus = new RoomEventBus();
  const registry = new PluginPanelStreamRegistry();
  const task = makeSampleTask({ roomId: 'room-a' });

  const subA = subscribePluginRoomEvents({
    bus,
    roomId: 'room-a',
    grantedEvents: ['task_lifecycle'],
    lookupTask: () => task,
    onEvent: () => {},
  });
  const unregisterA = registry.register('task-monitor', '/tmp/ws-a', () => {
    subA.unsubscribe();
  });

  assert.equal(bus.listenerCount('room-a'), 1);
  assert.equal(registry.activeCount('task-monitor'), 1);

  // Revoking a different workspace leaves ws-a intact.
  assert.equal(registry.revoke('task-monitor', '/tmp/ws-b'), 0);
  assert.equal(bus.listenerCount('room-a'), 1);

  // Revoking ws-a closes the stream and removes the listener immediately.
  assert.equal(registry.revoke('task-monitor', '/tmp/ws-a'), 1);
  assert.equal(bus.listenerCount('room-a'), 0);
  assert.equal(registry.activeCount('task-monitor'), 0);
  unregisterA();

  // Direct unsubscribe drops listener count cleanly on room switch.
  const subB = subscribePluginRoomEvents({
    bus,
    roomId: 'room-b',
    grantedEvents: ['task_usage'],
    lookupTask: () => task,
    onEvent: () => {},
  });
  assert.equal(bus.listenerCount('room-b'), 1);
  subB.unsubscribe();
  assert.equal(bus.listenerCount('room-b'), 0);
});
