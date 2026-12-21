import type {
  PluginEventTopic,
  PluginPanelIcon,
  PluginRoomEvent,
  PluginRoomTaskEntry,
  PluginRoomTaskStatsSnapshot,
  ResolvedPluginPanel,
  TaskStatus,
} from '@l2y/shared';

export type BuiltinWorkbenchToolKind = 'review' | 'file' | 'terminal' | 'btw' | 'artifacts' | 'teamwork';
export type WorkbenchToolKind = BuiltinWorkbenchToolKind | `plugin:${string}`;
export type WorkbenchTabKind = 'launcher' | WorkbenchToolKind;

export interface WorkbenchToolDescriptor {
  kind: WorkbenchToolKind;
  label: string;
  defaultTitle: string;
  icon: 'files' | 'file' | 'terminal' | 'side_question' | 'package' | 'teamwork' | PluginPanelIcon;
  singleton: boolean;
  source: 'builtin' | 'plugin';
  description?: string;
  pluginMeta?: ResolvedPluginPanel;
}

export const BUILTIN_WORKBENCH_TOOLS: ReadonlyArray<WorkbenchToolDescriptor> = [
  {
    kind: 'review',
    label: 'Review',
    defaultTitle: 'Review',
    icon: 'files',
    singleton: true,
    source: 'builtin',
  },
  {
    kind: 'file',
    label: 'File',
    defaultTitle: 'File',
    icon: 'file',
    singleton: true,
    source: 'builtin',
  },
  {
    kind: 'terminal',
    label: 'Terminal',
    defaultTitle: 'zsh',
    icon: 'terminal',
    singleton: false,
    source: 'builtin',
  },
  {
    kind: 'btw',
    label: 'Side Question',
    defaultTitle: 'Side Question',
    icon: 'side_question',
    singleton: false,
    source: 'builtin',
    description: 'Ask a side question without interrupting the current task',
  },
  {
    kind: 'artifacts',
    label: 'Artifacts',
    defaultTitle: 'Artifacts',
    icon: 'package',
    singleton: true,
    source: 'builtin',
    description: '查看当前会话的产物：上传附件、生成图片、Git 差异与命令日志',
  },
  {
    kind: 'teamwork',
    label: 'Teamwork',
    defaultTitle: 'Teamwork',
    icon: 'teamwork',
    singleton: true,
    source: 'builtin',
    description: '查看 AGY Teamwork 子智能体拓扑、内部交流流与共享文档',
  },
];

export function buildWorkbenchToolRegistry(
  pluginPanels: readonly ResolvedPluginPanel[],
): WorkbenchToolDescriptor[] {
  const seen = new Set<string>(BUILTIN_WORKBENCH_TOOLS.map((tool) => tool.kind));
  const result: WorkbenchToolDescriptor[] = [...BUILTIN_WORKBENCH_TOOLS];

  for (const panel of pluginPanels) {
    if (!panel.enabled || panel.conflictReason) continue;
    const kind = panel.id as WorkbenchToolKind;
    if (!kind.startsWith('plugin:') || seen.has(kind)) continue;
    seen.add(kind);
    result.push({
      kind,
      label: panel.title,
      defaultTitle: panel.title,
      icon: panel.icon,
      singleton: true,
      source: 'plugin',
      description: panel.description || undefined,
      pluginMeta: panel,
    });
  }

  return result;
}

export function findWorkbenchTool(
  registry: readonly WorkbenchToolDescriptor[],
  kind: WorkbenchTabKind,
): WorkbenchToolDescriptor | undefined {
  if (kind === 'launcher') return undefined;
  return registry.find((tool) => tool.kind === kind);
}

export function filterWorkbenchTools(
  registry: readonly WorkbenchToolDescriptor[],
  rawQuery: string,
): WorkbenchToolDescriptor[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...registry];
  return registry.filter((tool) => {
    if (tool.label.toLowerCase().includes(q)) return true;
    if (tool.description?.toLowerCase().includes(q)) return true;
    if (tool.pluginMeta) {
      if (tool.pluginMeta.pluginName.toLowerCase().includes(q)) return true;
      if (tool.pluginMeta.slug.toLowerCase().includes(q)) return true;
    }
    return false;
  });
}

function isActiveStatus(status: TaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting_approval';
}

function recomputeTotals(
  tasks: readonly PluginRoomTaskEntry[],
  grantedEvents: readonly PluginEventTopic[],
  fallbackTaskCount: number,
): PluginRoomTaskStatsSnapshot['totals'] {
  const grantedSet = new Set(grantedEvents);
  const allowLifecycle = grantedSet.has('task_lifecycle');
  const allowUsage = grantedSet.has('task_usage');

  let activeCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let totalDurationMs = 0;
  let totalModelTimeMs = 0;
  let totalToolTimeMs = 0;
  let totalApprovalWaitMs = 0;

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;

  for (const task of tasks) {
    if (allowLifecycle && task.lifecycle) {
      if (isActiveStatus(task.lifecycle.status)) activeCount += 1;
      else if (task.lifecycle.status === 'completed') completedCount += 1;
      else if (task.lifecycle.status === 'failed') failedCount += 1;
      else if (task.lifecycle.status === 'cancelled') cancelledCount += 1;
      totalDurationMs += task.lifecycle.durationMs;
      totalModelTimeMs += task.lifecycle.modelTimeMs ?? 0;
      totalToolTimeMs += task.lifecycle.toolTimeMs ?? 0;
      totalApprovalWaitMs += task.lifecycle.approvalWaitMs ?? 0;
    }
    if (allowUsage && task.usage) {
      inputTokens += task.usage.inputTokens;
      outputTokens += task.usage.outputTokens;
      totalTokens += task.usage.totalTokens;
      cachedInputTokens += task.usage.cachedInputTokens ?? 0;
    }
  }

  return {
    taskCount: Math.max(tasks.length, fallbackTaskCount),
    ...(allowLifecycle
      ? {
          activeCount,
          completedCount,
          failedCount,
          cancelledCount,
          totalDurationMs,
          totalModelTimeMs,
          totalToolTimeMs,
          totalApprovalWaitMs,
        }
      : {}),
    ...(allowUsage
      ? {
          inputTokens,
          outputTokens,
          totalTokens,
          cachedInputTokens,
        }
      : {}),
  };
}

export function applyPluginRoomEvent(
  prev: PluginRoomTaskStatsSnapshot | null,
  event: PluginRoomEvent,
): { snapshot: PluginRoomTaskStatsSnapshot | null; overflowDropped: number } {
  if (event.type === 'snapshot') {
    return { snapshot: event.snapshot, overflowDropped: 0 };
  }
  if (event.type === 'overflow') {
    return { snapshot: prev, overflowDropped: event.droppedCount };
  }
  if (!prev || prev.roomId !== event.roomId) {
    return { snapshot: prev, overflowDropped: 0 };
  }

  const nextTasks = [...prev.tasks];
  const existingIdx = nextTasks.findIndex((item) => item.taskId === event.taskId);
  if (existingIdx >= 0) {
    const existing = nextTasks[existingIdx];
    nextTasks[existingIdx] =
      event.type === 'task_lifecycle'
        ? { ...existing, agent: event.agent, round: event.round, lifecycle: event.lifecycle }
        : { ...existing, agent: event.agent, round: event.round, usage: event.usage };
  } else {
    nextTasks.unshift(
      event.type === 'task_lifecycle'
        ? {
            taskId: event.taskId,
            agent: event.agent,
            round: event.round,
            lifecycle: event.lifecycle,
          }
        : {
            taskId: event.taskId,
            agent: event.agent,
            round: event.round,
            usage: event.usage,
          },
    );
  }

  nextTasks.sort((a, b) => {
    const aStart = a.lifecycle?.startedAt ?? 0;
    const bStart = b.lifecycle?.startedAt ?? 0;
    if (aStart !== bStart) return bStart - aStart;
    return b.round - a.round;
  });

  const capped = nextTasks.slice(0, 100);
  const deltaNew = existingIdx < 0 ? 1 : 0;
  return {
    snapshot: {
      roomId: prev.roomId,
      generatedAt: event.timestamp,
      grantedEvents: prev.grantedEvents,
      totals: recomputeTotals(capped, prev.grantedEvents, prev.totals.taskCount + deltaNew),
      tasks: capped,
    },
    overflowDropped: 0,
  };
}
