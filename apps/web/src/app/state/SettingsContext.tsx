import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  DEFAULT_APPROVAL_MODE,
  type ApprovalMode,
  type Persona,
  type ReasoningEffort,
  type UtilityAiSettingsStatus,
} from '@l2y/shared';
import {
  getSettings,
  getUtilityAiSettings,
  listPersonas,
  setDefaultPersona,
  updatePersona,
} from '../../api/client.js';
import { hydratePetsSettings, readRawStoredPetsSettings } from '../../pets/store.js';
import { hydrateSoundEnabled, readRawStoredSoundEnabled } from '../../sound.js';
import { hydrateColorScheme, readRawStoredColorScheme } from '../../theme.js';
import {
  hydrateStashedDrafts,
  readAgentBySession,
  readCollapsedWorkspaces,
  readRawStashedDrafts,
} from '../storage.js';
import { hydrateUiPreferences } from '../ui-preferences-sync.js';
import { useAppUiActions } from './ShellUiContext.js';
import {
  agentBySessionStore,
  collapsedWorkspacesStore,
  deriveSafetyGuardReady,
} from './stores.js';

export interface SettingsContextValue {
  personas: Persona[];
  defaultPersonaId: string;
  defaultApprovalMode: ApprovalMode;
  setDefaultApprovalMode: Dispatch<SetStateAction<ApprovalMode>>;
  utilityAiStatus: UtilityAiSettingsStatus | undefined;
  setUtilityAiStatus: Dispatch<SetStateAction<UtilityAiSettingsStatus | undefined>>;
  safetyGuardReady: boolean;
  utilityAiConfigured: boolean;
  upsertPersona: (saved: Persona) => void;
  removePersona: (deletedId: string) => void;
  changeDefaultPersona: (personaId: string) => Promise<void>;
  changePersonaReasoningEffort: (
    personaId: string,
    effort: ReasoningEffort | '',
  ) => Promise<void>;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const { report } = useAppUiActions();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [defaultPersonaId, setDefaultPersonaId] = useState('default-personal');
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>(
    DEFAULT_APPROVAL_MODE,
  );
  const [utilityAiStatus, setUtilityAiStatus] = useState<UtilityAiSettingsStatus>();

  useEffect(() => {
    let disposed = false;
    void listPersonas()
      .then((profiles) => {
        if (disposed) return;
        setDefaultPersonaId(profiles.defaultPersonaId);
        setPersonas(profiles.personas);
      })
      .catch(report);
    void getUtilityAiSettings()
      .then((next) => {
        if (!disposed) setUtilityAiStatus(next);
      })
      .catch(() => {});
    void getSettings()
      .then((next) => {
        if (!disposed) setDefaultApprovalMode(next.defaultApprovalMode);
      })
      .catch(() => {});
    void hydrateUiPreferences({
      readLocal: () => ({
        colorScheme: readRawStoredColorScheme(),
        soundEnabled: readRawStoredSoundEnabled(),
        pets: readRawStoredPetsSettings() ?? undefined,
        collapsedWorkspaces: readCollapsedWorkspaces(),
        agentBySession: readAgentBySession(),
        stashedDrafts: readRawStashedDrafts(),
      }),
      applyColorScheme: hydrateColorScheme,
      applySoundEnabled: hydrateSoundEnabled,
      applyPets: hydratePetsSettings,
      applyCollapsedWorkspaces: (serverMap, dirtyKeys) => {
        collapsedWorkspacesStore.hydrate(serverMap, dirtyKeys);
      },
      applyAgentBySession: (serverMap, dirtyKeys) => {
        agentBySessionStore.hydrate(serverMap, dirtyKeys);
      },
      applyStashedDrafts: hydrateStashedDrafts,
    });
    return () => {
      disposed = true;
    };
  }, [report]);

  const safetyGuardReady = useMemo(
    () => deriveSafetyGuardReady(utilityAiStatus),
    [utilityAiStatus],
  );
  const utilityAiConfigured = Boolean(utilityAiStatus?.configured);

  const upsertPersona = useCallback((saved: Persona) => {
    setPersonas((prev) => [...prev.filter((p) => p.id !== saved.id), saved]);
  }, []);

  const removePersona = useCallback((deletedId: string) => {
    setPersonas((prev) => prev.filter((p) => p.id !== deletedId));
  }, []);

  const changeDefaultPersona = useCallback(async (personaId: string) => {
    await setDefaultPersona(personaId);
    setDefaultPersonaId(personaId);
  }, []);

  const changePersonaReasoningEffort = useCallback(
    async (personaId: string, effort: ReasoningEffort | '') => {
      try {
        const updated = await updatePersona(personaId, { reasoningEffort: effort });
        setPersonas((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      } catch (err) {
        report(err as Error);
      }
    },
    [report],
  );

  const value = useMemo<SettingsContextValue>(
    () => ({
      personas,
      defaultPersonaId,
      defaultApprovalMode,
      setDefaultApprovalMode,
      utilityAiStatus,
      setUtilityAiStatus,
      safetyGuardReady,
      utilityAiConfigured,
      upsertPersona,
      removePersona,
      changeDefaultPersona,
      changePersonaReasoningEffort,
    }),
    [
      personas,
      defaultPersonaId,
      defaultApprovalMode,
      utilityAiStatus,
      safetyGuardReady,
      utilityAiConfigured,
      upsertPersona,
      removePersona,
      changeDefaultPersona,
      changePersonaReasoningEffort,
    ],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings must be used within SettingsProvider');
  return ctx;
}
