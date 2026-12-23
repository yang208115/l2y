import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AgyCapabilities,
  AgyUsageSnapshot,
  CodexCapabilities,
  PluginAgent,
  ResolvedPluginPanel,
  Skill,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
} from '@l2y/shared';
import { getPersonalCapabilities, listPlugins } from '../../api/client.js';
import { useAgentCapabilities } from '../useAgentCapabilities.js';
import { useRooms } from './RoomContext.js';
import { useAppUiActions } from './ShellUiContext.js';
import { executeRefreshExtensions } from './stores.js';

export interface RuntimePluginSummaryValue {
  total: number;
  running: number;
}

export interface ExtensionsContextValue {
  skills: Skill[];
  pluginAgents: PluginAgent[];
  pluginPanels: ResolvedPluginPanel[];
  extensionsRefreshSeq: number;
  refreshExtensions: () => Promise<void>;
}

export interface AgentCapabilitiesContextValue {
  agyCaps: AgyCapabilities | undefined;
  agyLoading: boolean;
  agyUsage: AgyUsageSnapshot | null;
  agyUsageLoading: boolean;
  agyUsageError: string;
  codex: { cwd: string; caps?: CodexCapabilities; loading: boolean } | undefined;
  loadAgyModels: (refresh?: boolean) => Promise<void>;
  changeAgyConfig: (input: UpdateAgyConfigInput) => Promise<void>;
  loadAgyUsage: (refresh?: boolean) => Promise<void>;
  loadCodexCapabilities: (refresh?: boolean) => Promise<void>;
  changeCodexConfig: (input: UpdateCodexConfigInput) => Promise<void>;
}

const RuntimePluginSummaryContext = createContext<RuntimePluginSummaryValue | null>(null);
const ExtensionsContext = createContext<ExtensionsContextValue | null>(null);
const AgentCapabilitiesContext = createContext<AgentCapabilitiesContextValue | null>(null);

export function CapabilitiesProvider({ children }: { children: ReactNode }) {
  const { activeWorkspacePath, activePersonaId } = useRooms();
  const { report } = useAppUiActions();

  const [skills, setSkills] = useState<Skill[]>([]);
  const [pluginAgents, setPluginAgents] = useState<PluginAgent[]>([]);
  const [pluginPanels, setPluginPanels] = useState<ResolvedPluginPanel[]>([]);
  const [extensionsRefreshSeq, setExtensionsRefreshSeq] = useState(0);
  const [runtimePluginSummary, setRuntimePluginSummary] = useState<RuntimePluginSummaryValue>({
    total: 0,
    running: 0,
  });
  const refreshRequestSeqRef = useRef(0);
  const latestContextRef = useRef({
    workspacePath: activeWorkspacePath,
    personaId: activePersonaId,
  });
  latestContextRef.current = {
    workspacePath: activeWorkspacePath,
    personaId: activePersonaId,
  };

  // Stable callback reading the latest workspace/persona from a ref so late plugin
  // mutations never trigger a fetch for a departed workspace.
  const refreshExtensions = useCallback(async () => {
    const reqSeq = ++refreshRequestSeqRef.current;
    try {
      const result = await executeRefreshExtensions({
        seq: reqSeq,
        getCurrentSeq: () => refreshRequestSeqRef.current,
        getCurrentContext: () => latestContextRef.current,
        fetchCapabilities: ({ workspacePath, personaId }) =>
          getPersonalCapabilities({
            workspacePath: workspacePath || undefined,
            personaId: personaId || undefined,
          }),
        fetchPlugins: (workspacePath) => listPlugins(workspacePath || undefined).catch(() => null),
      });
      if (result.kind !== 'applied') return;
      const { capabilities, pluginRes } = result;
      setSkills(capabilities.skills);
      setPluginAgents(capabilities.pluginAgents ?? []);
      setPluginPanels(capabilities.panels ?? []);
      if (pluginRes) {
        const runtimePlugins = pluginRes.plugins.filter((p) => Boolean(p.runtime));
        const running = runtimePlugins.filter((p) => p.runtimeState?.status === 'running').length;
        const total = runtimePlugins.length;
        setRuntimePluginSummary((prev) =>
          prev.total === total && prev.running === running ? prev : { total, running },
        );
      }
      setExtensionsRefreshSeq((n) => n + 1);
    } catch {
      // Non-fatal background refresh
    }
  }, []);

  useEffect(() => {
    void refreshExtensions();
    return () => {
      refreshRequestSeqRef.current += 1;
    };
  }, [activeWorkspacePath, activePersonaId, refreshExtensions]);

  const agentCaps = useAgentCapabilities(activeWorkspacePath, report);

  const extensionsValue = useMemo<ExtensionsContextValue>(
    () => ({
      skills,
      pluginAgents,
      pluginPanels,
      extensionsRefreshSeq,
      refreshExtensions,
    }),
    [skills, pluginAgents, pluginPanels, extensionsRefreshSeq, refreshExtensions],
  );

  const agentCapsValue = useMemo<AgentCapabilitiesContextValue>(
    () => ({
      agyCaps: agentCaps.agyCaps,
      agyLoading: agentCaps.agyLoading,
      agyUsage: agentCaps.agyUsage,
      agyUsageLoading: agentCaps.agyUsageLoading,
      agyUsageError: agentCaps.agyUsageError,
      codex: agentCaps.codex,
      loadAgyModels: agentCaps.loadAgyModels,
      changeAgyConfig: agentCaps.changeAgyConfig,
      loadAgyUsage: agentCaps.loadAgyUsage,
      loadCodexCapabilities: agentCaps.loadCodexCapabilities,
      changeCodexConfig: agentCaps.changeCodexConfig,
    }),
    [
      agentCaps.agyCaps,
      agentCaps.agyLoading,
      agentCaps.agyUsage,
      agentCaps.agyUsageLoading,
      agentCaps.agyUsageError,
      agentCaps.codex,
      agentCaps.loadAgyModels,
      agentCaps.changeAgyConfig,
      agentCaps.loadAgyUsage,
      agentCaps.loadCodexCapabilities,
      agentCaps.changeCodexConfig,
    ],
  );

  return (
    <RuntimePluginSummaryContext.Provider value={runtimePluginSummary}>
      <ExtensionsContext.Provider value={extensionsValue}>
        <AgentCapabilitiesContext.Provider value={agentCapsValue}>
          {children}
        </AgentCapabilitiesContext.Provider>
      </ExtensionsContext.Provider>
    </RuntimePluginSummaryContext.Provider>
  );
}

export function useRuntimePluginSummary(): RuntimePluginSummaryValue {
  const ctx = useContext(RuntimePluginSummaryContext);
  if (!ctx) throw new Error('useRuntimePluginSummary must be used within CapabilitiesProvider');
  return ctx;
}

export function useExtensions(): ExtensionsContextValue {
  const ctx = useContext(ExtensionsContext);
  if (!ctx) throw new Error('useExtensions must be used within CapabilitiesProvider');
  return ctx;
}

export function useAgentCapabilitiesContext(): AgentCapabilitiesContextValue {
  const ctx = useContext(AgentCapabilitiesContext);
  if (!ctx) throw new Error('useAgentCapabilitiesContext must be used within CapabilitiesProvider');
  return ctx;
}
