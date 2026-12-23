import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgyCapabilities,
  AgyUsageSnapshot,
  CodexCapabilities,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
} from '@l2y/shared';
import {
  getAgyModels,
  getAgyUsage,
  getCachedAgyUsage,
  getCodexCapabilities,
  updateAgyConfig,
  updateCodexConfig,
} from '../api/client.js';

export function useAgentCapabilities(
  activeWorkspacePath: string,
  report: (err: Error) => void,
) {
  const [agyCaps, setAgyCaps] = useState<AgyCapabilities>();
  const [agyLoading, setAgyLoading] = useState(false);
  const [agyUsage, setAgyUsage] = useState<AgyUsageSnapshot | null>(() => getCachedAgyUsage());
  const [agyUsageLoading, setAgyUsageLoading] = useState(false);
  const [agyUsageError, setAgyUsageError] = useState('');
  const [codexState, setCodexState] = useState<{
    cwd: string;
    caps?: CodexCapabilities;
    loading: boolean;
  }>();
  const agyLoadedCwdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const targetCwd = activeWorkspacePath || '';
    if (agyLoadedCwdRef.current !== undefined && agyLoadedCwdRef.current !== targetCwd) {
      agyLoadedCwdRef.current = undefined;
      setAgyCaps(undefined);
    }
  }, [activeWorkspacePath]);

  const loadAgyModels = useCallback(async (refresh = false) => {
    const targetCwd = activeWorkspacePath || '';
    setAgyLoading(true);
    try {
      const caps = await getAgyModels({ refresh, cwd: targetCwd || undefined });
      agyLoadedCwdRef.current = targetCwd;
      setAgyCaps(caps);
    } catch (err) {
      report(err as Error);
    } finally {
      setAgyLoading(false);
    }
  }, [activeWorkspacePath, report]);

  const changeAgyConfig = useCallback(async (input: UpdateAgyConfigInput) => {
    try {
      const targetCwd = activeWorkspacePath || '';
      const caps = await updateAgyConfig(input, targetCwd || undefined);
      agyLoadedCwdRef.current = targetCwd;
      setAgyCaps(caps);
    } catch (err) {
      report(err as Error);
    }
  }, [activeWorkspacePath, report]);

  const loadAgyUsage = useCallback(async (refresh = false) => {
    setAgyUsageLoading(true);
    setAgyUsageError('');
    try {
      const snapshot = await getAgyUsage({ refresh });
      if (snapshot.available) {
        setAgyUsage(snapshot);
      } else {
        setAgyUsage((prev) => (prev?.available && prev.groups.length > 0 ? prev : snapshot));
        setAgyUsageError(snapshot.error || '查询 Antigravity 额度失败');
      }
    } catch (err) {
      setAgyUsageError(err instanceof Error ? err.message : '查询 Antigravity 额度失败');
    } finally {
      setAgyUsageLoading(false);
    }
  }, []);

  const loadCodexCapabilities = useCallback(async (refresh = false) => {
    const cwd = activeWorkspacePath;
    setCodexState((prev) => ({ cwd, loading: true, caps: prev?.cwd === cwd ? prev.caps : undefined }));
    try {
      const caps = await getCodexCapabilities({ refresh, cwd });
      setCodexState((prev) => prev?.cwd === cwd ? { cwd, caps, loading: false } : prev);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : '无法读取 Codex 模型，请刷新重试';
      setCodexState((prev) => prev?.cwd === cwd ? {
        cwd, loading: false,
        caps: { available: false, commands: [], models: [], ...prev.caps, error: errorMessage, modelsError: errorMessage },
      } : prev);
    }
  }, [activeWorkspacePath]);

  const changeCodexConfig = useCallback(async (input: UpdateCodexConfigInput) => {
    const cwd = activeWorkspacePath;
    const caps = await updateCodexConfig(input, cwd);
    setCodexState((prev) => prev?.cwd === cwd ? { cwd, caps, loading: false } : prev);
  }, [activeWorkspacePath]);

  const codex = codexState?.cwd === activeWorkspacePath ? codexState : undefined;

  return {
    agyCaps,
    agyLoading,
    agyUsage,
    agyUsageLoading,
    agyUsageError,
    codex,
    loadAgyModels,
    changeAgyConfig,
    loadAgyUsage,
    loadCodexCapabilities,
    changeCodexConfig,
  };
}
