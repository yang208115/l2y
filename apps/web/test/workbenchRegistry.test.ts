import assert from 'node:assert/strict';
import test from 'node:test';
import type { ResolvedPluginPanel } from '@l2y/shared';
import {
  applyPluginRoomEvent,
  buildWorkbenchToolRegistry,
  filterWorkbenchTools,
} from '../src/components/workbench/registry.ts';

function makePanel(overrides?: Partial<ResolvedPluginPanel>): ResolvedPluginPanel {
  return {
    id: 'plugin:task-monitor:panel:stats',
    panelId: 'stats',
    slug: 'task-monitor-stats',
    title: '本房间任务统计',
    description: '实时汇总任务状态、耗时与用量',
    icon: 'bar_chart',
    template: 'room_task_stats',
    pluginId: 'task-monitor',
    pluginName: '任务监控',
    pluginVersion: '0.1.0',
    requestedEvents: ['task_lifecycle', 'task_usage'],
    grantedEvents: ['task_lifecycle', 'task_usage'],
    enabled: true,
    ...overrides,
  };
}

test('buildWorkbenchToolRegistry keeps built-ins first and excludes disabled or conflicted plugin panels', () => {
  const activePanel = makePanel();
  const disabledPanel = makePanel({
    id: 'plugin:other:panel:disabled',
    panelId: 'disabled',
    slug: 'other-disabled',
    enabled: false,
  });
  const conflictedPanel = makePanel({
    id: 'plugin:other:panel:conflict',
    panelId: 'conflict',
    slug: 'other-conflict',
    conflictReason: 'slug collision',
  });

  const registry = buildWorkbenchToolRegistry([activePanel, disabledPanel, conflictedPanel]);
  assert.deepEqual(
    registry.map((item) => item.kind),
    ['review', 'file', 'terminal', 'btw', 'artifacts', 'teamwork', 'plugin:task-monitor:panel:stats'],
  );
  assert.equal(registry[0].singleton, true);
  assert.equal(registry[2].singleton, false);
  assert.equal(registry[3].singleton, false);
  assert.equal(registry[3].label, 'Side Question');
  assert.equal(registry[4].singleton, true);
  assert.equal(registry[4].label, 'Artifacts');
  assert.equal(registry[4].icon, 'package');
  assert.equal(registry[5].singleton, true);
  assert.equal(registry[5].label, 'Teamwork');
  assert.equal(registry[5].icon, 'teamwork');
  assert.equal(registry[6].singleton, true);
  assert.equal(registry[6].source, 'plugin');
});

test('filterWorkbenchTools matches built-in labels, plugin title, plugin name, and slug', () => {
  const registry = buildWorkbenchToolRegistry([makePanel()]);

  assert.equal(filterWorkbenchTools(registry, '').length, 7);
  assert.deepEqual(
    filterWorkbenchTools(registry, 'teamwork').map((t) => t.kind),
    ['teamwork'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, 'term').map((t) => t.kind),
    ['terminal'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, 'side question').map((t) => t.kind),
    ['btw'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, 'artifacts').map((t) => t.kind),
    ['artifacts'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, '产物').map((t) => t.kind),
    ['artifacts'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, '任务监控').map((t) => t.kind),
    ['plugin:task-monitor:panel:stats'],
  );
  assert.deepEqual(
    filterWorkbenchTools(registry, 'task-monitor-stats').map((t) => t.kind),
    ['plugin:task-monitor:panel:stats'],
  );
});

test('applyPluginRoomEvent merges incremental lifecycle and usage updates and recomputes totals', () => {
  const initial = applyPluginRoomEvent(null, {
    type: 'snapshot',
    roomId: 'room-1',
    timestamp: 1000,
    snapshot: {
      roomId: 'room-1',
      generatedAt: 1000,
      grantedEvents: ['task_lifecycle', 'task_usage'],
      totals: {
        taskCount: 1,
        activeCount: 1,
        completedCount: 0,
        failedCount: 0,
        cancelledCount: 0,
        totalDurationMs: 500,
        totalModelTimeMs: 300,
        totalToolTimeMs: 100,
        totalApprovalWaitMs: 0,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: 20,
      },
      tasks: [
        {
          taskId: 't1',
          agent: 'personal',
          round: 1,
          lifecycle: {
            status: 'running',
            startedAt: 500,
            durationMs: 500,
            modelTimeMs: 300,
            toolTimeMs: 100,
          },
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
            cachedInputTokens: 20,
          },
        },
      ],
    },
  });

  const afterComplete = applyPluginRoomEvent(initial.snapshot, {
    type: 'task_lifecycle',
    roomId: 'room-1',
    timestamp: 2000,
    taskId: 't1',
    agent: 'personal',
    round: 1,
    lifecycle: {
      status: 'completed',
      startedAt: 500,
      finishedAt: 1500,
      durationMs: 1000,
      modelTimeMs: 700,
      toolTimeMs: 200,
      approvalWaitMs: 100,
    },
  });
  assert.equal(afterComplete.snapshot?.totals.activeCount, 0);
  assert.equal(afterComplete.snapshot?.totals.completedCount, 1);
  assert.equal(afterComplete.snapshot?.totals.totalDurationMs, 1000);
  assert.equal(afterComplete.snapshot?.totals.totalApprovalWaitMs, 100);

  const afterNewUsage = applyPluginRoomEvent(afterComplete.snapshot, {
    type: 'task_usage',
    roomId: 'room-1',
    timestamp: 2500,
    taskId: 't2',
    agent: 'codex',
    round: 2,
    usage: {
      inputTokens: 200,
      outputTokens: 100,
      totalTokens: 300,
      cachedInputTokens: 50,
    },
  });
  assert.equal(afterNewUsage.snapshot?.totals.taskCount, 2);
  assert.equal(afterNewUsage.snapshot?.totals.totalTokens, 450);
  assert.equal(afterNewUsage.snapshot?.totals.cachedInputTokens, 70);

  const afterOverflow = applyPluginRoomEvent(afterNewUsage.snapshot, {
    type: 'overflow',
    roomId: 'room-1',
    timestamp: 3000,
    droppedCount: 7,
  });
  assert.equal(afterOverflow.overflowDropped, 7);
  assert.equal(afterOverflow.snapshot?.totals.taskCount, 2);
});
