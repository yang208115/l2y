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
import { persistWorkbenchOpen, readInitialWorkbenchOpen } from '../storage.js';

export interface WorkbenchUiStateValue {
  workbenchOpen: boolean;
  workbenchMaximized: boolean;
}

export interface WorkbenchUiActionsValue {
  openWorkbench: () => void;
  toggleWorkbench: () => void;
  setWorkbenchMaximized: Dispatch<SetStateAction<boolean>>;
  exitWorkbenchMaximize: () => void;
  toggleWorkbenchMaximize: () => void;
}

export interface WorkbenchUiValue extends WorkbenchUiStateValue, WorkbenchUiActionsValue {}

const WorkbenchUiStateContext = createContext<WorkbenchUiStateValue | null>(null);
const WorkbenchUiActionsContext = createContext<WorkbenchUiActionsValue | null>(null);

export function WorkbenchUiProvider({ children }: { children: ReactNode }) {
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(readInitialWorkbenchOpen);
  const [workbenchMaximized, setWorkbenchMaximized] = useState(false);

  const openWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      if (prev) return prev;
      persistWorkbenchOpen(true);
      return true;
    });
  }, []);

  const toggleWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      const next = !prev;
      if (!next) setWorkbenchMaximized(false);
      persistWorkbenchOpen(next);
      return next;
    });
  }, []);

  const exitWorkbenchMaximize = useCallback(() => setWorkbenchMaximized(false), []);
  const toggleWorkbenchMaximize = useCallback(
    () => setWorkbenchMaximized((prev) => !prev),
    [],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleWorkbench();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleWorkbench]);

  const stateValue = useMemo<WorkbenchUiStateValue>(
    () => ({ workbenchOpen, workbenchMaximized }),
    [workbenchOpen, workbenchMaximized],
  );

  const actionsValue = useMemo<WorkbenchUiActionsValue>(
    () => ({
      openWorkbench,
      toggleWorkbench,
      setWorkbenchMaximized,
      exitWorkbenchMaximize,
      toggleWorkbenchMaximize,
    }),
    [openWorkbench, toggleWorkbench, exitWorkbenchMaximize, toggleWorkbenchMaximize],
  );

  return (
    <WorkbenchUiActionsContext.Provider value={actionsValue}>
      <WorkbenchUiStateContext.Provider value={stateValue}>
        {children}
      </WorkbenchUiStateContext.Provider>
    </WorkbenchUiActionsContext.Provider>
  );
}

export function useWorkbenchUiActions(): WorkbenchUiActionsValue {
  const ctx = useContext(WorkbenchUiActionsContext);
  if (!ctx) throw new Error('useWorkbenchUiActions must be used within WorkbenchUiProvider');
  return ctx;
}

export function useWorkbenchUi(): WorkbenchUiValue {
  const state = useContext(WorkbenchUiStateContext);
  const actions = useContext(WorkbenchUiActionsContext);
  if (!state || !actions) {
    throw new Error('useWorkbenchUi must be used within WorkbenchUiProvider');
  }
  return useMemo(() => ({ ...state, ...actions }), [state, actions]);
}
