import type { InstalledPlugin, PluginPreview } from '@l2y/shared';

export interface PluginActionContext {
  workspacePath: string;
  pluginId: string;
}

export interface ScopedPendingUpdate {
  workspacePath: string;
  pluginId: string;
  preview: PluginPreview;
}

export function isSamePluginActionContext(
  a: PluginActionContext,
  b: PluginActionContext,
): boolean {
  return a.workspacePath === b.workspacePath && a.pluginId === b.pluginId;
}

export function resolveVisiblePendingUpdate(
  pending: ScopedPendingUpdate | null,
  current: PluginActionContext | undefined,
): ScopedPendingUpdate | null {
  if (!pending || !current) return null;
  return isSamePluginActionContext(pending, current) ? pending : null;
}

export type CheckPluginUpdateResult =
  | { kind: 'stale' }
  | { kind: 'up_to_date'; message: string }
  | { kind: 'update_available'; pending: ScopedPendingUpdate };

export async function executeCheckPluginUpdate(params: {
  plugin: InstalledPlugin;
  workspacePath: string;
  seq: number;
  getCurrentContext: () => PluginActionContext;
  getCurrentSeq: () => number;
  previewPluginFn: (input: { sourceDir: string; workspacePath?: string }) => Promise<PluginPreview>;
}): Promise<CheckPluginUpdateResult> {
  const { plugin, workspacePath, seq, getCurrentContext, getCurrentSeq, previewPluginFn } = params;
  const originCtx: PluginActionContext = { workspacePath, pluginId: plugin.id };
  const preview = await previewPluginFn({
    sourceDir: plugin.sourceDir,
    workspacePath: workspacePath || undefined,
  });
  if (seq !== getCurrentSeq() || !isSamePluginActionContext(originCtx, getCurrentContext())) {
    return { kind: 'stale' };
  }
  if (preview.installed?.sameDigest) {
    return {
      kind: 'up_to_date',
      message: `「${plugin.name}」已是最新版本（v${plugin.version}）。`,
    };
  }
  return {
    kind: 'update_available',
    pending: {
      workspacePath,
      pluginId: plugin.id,
      preview,
    },
  };
}

export type ConfirmPluginUpdateResult =
  | { kind: 'aborted' }
  | {
      kind: 'installed';
      plugin: InstalledPlugin;
      isStillCurrent: boolean;
      sameWorkspace: boolean;
    };

export async function executeConfirmPluginUpdate(params: {
  pending: ScopedPendingUpdate | null;
  currentContext: PluginActionContext | undefined;
  seq: number;
  getCurrentContext: () => PluginActionContext;
  getCurrentSeq: () => number;
  installPluginFn: (input: {
    sourceDir: string;
    expectedDigest: string;
  }) => Promise<{ plugin: InstalledPlugin }>;
}): Promise<ConfirmPluginUpdateResult> {
  const { pending, currentContext, seq, getCurrentContext, getCurrentSeq, installPluginFn } =
    params;
  if (!pending || !currentContext || !isSamePluginActionContext(pending, currentContext)) {
    return { kind: 'aborted' };
  }
  const res = await installPluginFn({
    sourceDir: pending.preview.sourceDir,
    expectedDigest: pending.preview.digest,
  });
  const latestCtx = getCurrentContext();
  return {
    kind: 'installed',
    plugin: res.plugin,
    isStillCurrent: seq === getCurrentSeq() && isSamePluginActionContext(pending, latestCtx),
    sameWorkspace: latestCtx.workspacePath === pending.workspacePath,
  };
}
