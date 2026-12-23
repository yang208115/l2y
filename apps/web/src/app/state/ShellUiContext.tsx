import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { Room } from '@l2y/shared';
import type { PetSessionSignal } from '../../pets/store.js';
import { useAppRoute } from '../../router/useNavigation.js';
import {
  getCollapsedWorkspacesSnapshot,
  getPetSignalSnapshot,
  resolveShareModalCloseOnRouteChange,
  subscribeCollapsedWorkspaces,
  subscribePetSignal,
} from './stores.js';

export type FolderModalMode = 'workspace' | 'bind';

export interface AppUiActionsValue {
  setCollapsed: Dispatch<SetStateAction<boolean>>;
  expandSidebar: () => void;
  collapseSidebar: () => void;
  collapseSidebarOnMobile: () => void;
  setFolder: Dispatch<SetStateAction<FolderModalMode | undefined>>;
  openFolderModal: (mode: FolderModalMode) => void;
  closeFolderModal: () => void;
  setShareModalOpen: Dispatch<SetStateAction<boolean>>;
  preserveShareModalForPath: (targetPathname: string) => void;
  openShareModal: () => void;
  closeShareModal: () => void;
  setPendingDelete: Dispatch<SetStateAction<Room | undefined>>;
  openDeleteModal: (room: Room) => void;
  closeDeleteModal: () => void;
  clearError: () => void;
  report: (err: Error) => void;
}

export interface SidebarUiValue {
  collapsed: boolean;
}

export interface AppModalsValue {
  folder: FolderModalMode | undefined;
  shareModalOpen: boolean;
  pendingDelete: Room | undefined;
}

export interface AppErrorValue {
  error: string;
  errorSeq: number;
}

const AppUiActionsContext = createContext<AppUiActionsValue | null>(null);
const SidebarUiContext = createContext<SidebarUiValue | null>(null);
const AppModalsContext = createContext<AppModalsValue | null>(null);
const AppErrorContext = createContext<AppErrorValue | null>(null);

export function ShellUiProvider({ children }: { children: ReactNode }) {
  const { pathname, draftWorkspacePath, draftToken } = useAppRoute();
  const [collapsed, setCollapsed] = useState(() => matchMedia('(max-width: 780px)').matches);
  const [folder, setFolder] = useState<FolderModalMode>();
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Room>();
  const [error, setError] = useState('');
  const [errorSeq, setErrorSeq] = useState(0);

  useEffect(() => {
    const mobile = matchMedia('(max-width: 780px)');
    const onResize = () => setCollapsed(mobile.matches);
    mobile.addEventListener('change', onResize);
    return () => mobile.removeEventListener('change', onResize);
  }, []);

  const routeTargetKey = `${pathname}\0${draftWorkspacePath}\0${draftToken}`;
  const prevTargetRef = useRef(routeTargetKey);
  const preserveShareModalForPathRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevTargetRef.current === routeTargetKey) return;
    prevTargetRef.current = routeTargetKey;
    const shouldCloseShare = resolveShareModalCloseOnRouteChange(
      preserveShareModalForPathRef.current,
      pathname,
    );
    preserveShareModalForPathRef.current = null;
    if (shouldCloseShare) {
      setShareModalOpen(false);
    }
    setFolder(undefined);
    setError('');
  }, [routeTargetKey, pathname]);

  const expandSidebar = useCallback(() => setCollapsed(false), []);
  const collapseSidebar = useCallback(() => setCollapsed(true), []);
  const collapseSidebarOnMobile = useCallback(() => {
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }, []);
  const openFolderModal = useCallback((mode: FolderModalMode) => setFolder(mode), []);
  const closeFolderModal = useCallback(() => setFolder(undefined), []);
  const preserveShareModalForPath = useCallback((targetPathname: string) => {
    preserveShareModalForPathRef.current = targetPathname;
  }, []);
  const openShareModal = useCallback(() => setShareModalOpen(true), []);
  const closeShareModal = useCallback(() => setShareModalOpen(false), []);
  const openDeleteModal = useCallback((room: Room) => setPendingDelete(room), []);
  const closeDeleteModal = useCallback(() => setPendingDelete(undefined), []);
  const clearError = useCallback(() => setError(''), []);
  const report = useCallback((err: Error) => {
    setError(err.message);
    setErrorSeq((n) => n + 1);
  }, []);

  const actionsValue = useMemo<AppUiActionsValue>(
    () => ({
      setCollapsed,
      expandSidebar,
      collapseSidebar,
      collapseSidebarOnMobile,
      setFolder,
      openFolderModal,
      closeFolderModal,
      setShareModalOpen,
      preserveShareModalForPath,
      openShareModal,
      closeShareModal,
      setPendingDelete,
      openDeleteModal,
      closeDeleteModal,
      clearError,
      report,
    }),
    [
      expandSidebar,
      collapseSidebar,
      collapseSidebarOnMobile,
      openFolderModal,
      closeFolderModal,
      preserveShareModalForPath,
      openShareModal,
      closeShareModal,
      openDeleteModal,
      closeDeleteModal,
      clearError,
      report,
    ],
  );

  const sidebarValue = useMemo<SidebarUiValue>(() => ({ collapsed }), [collapsed]);

  const modalsValue = useMemo<AppModalsValue>(
    () => ({ folder, shareModalOpen, pendingDelete }),
    [folder, shareModalOpen, pendingDelete],
  );

  const errorValue = useMemo<AppErrorValue>(
    () => ({ error, errorSeq }),
    [error, errorSeq],
  );

  return (
    <AppUiActionsContext.Provider value={actionsValue}>
      <SidebarUiContext.Provider value={sidebarValue}>
        <AppModalsContext.Provider value={modalsValue}>
          <AppErrorContext.Provider value={errorValue}>{children}</AppErrorContext.Provider>
        </AppModalsContext.Provider>
      </SidebarUiContext.Provider>
    </AppUiActionsContext.Provider>
  );
}

export function useAppUiActions(): AppUiActionsValue {
  const ctx = useContext(AppUiActionsContext);
  if (!ctx) throw new Error('useAppUiActions must be used within ShellUiProvider');
  return ctx;
}

export function useSidebarUi(): SidebarUiValue {
  const ctx = useContext(SidebarUiContext);
  if (!ctx) throw new Error('useSidebarUi must be used within ShellUiProvider');
  return ctx;
}

export function useAppModals(): AppModalsValue {
  const ctx = useContext(AppModalsContext);
  if (!ctx) throw new Error('useAppModals must be used within ShellUiProvider');
  return ctx;
}

export function useAppError(): AppErrorValue {
  const ctx = useContext(AppErrorContext);
  if (!ctx) throw new Error('useAppError must be used within ShellUiProvider');
  return ctx;
}

export function usePetSignal(): PetSessionSignal {
  return useSyncExternalStore(subscribePetSignal, getPetSignalSnapshot, getPetSignalSnapshot);
}

export function useCollapsedWorkspaces(): Record<string, boolean> {
  return useSyncExternalStore(
    subscribeCollapsedWorkspaces,
    getCollapsedWorkspacesSnapshot,
    getCollapsedWorkspacesSnapshot,
  );
}
