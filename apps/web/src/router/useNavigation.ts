import { useMemo, type MouseEvent } from 'react';
import {
  rootRouteId,
  useLocation,
  useMatch,
  useRouter,
  useSearch,
} from '@tanstack/react-router';
import type { SettingsTab } from '../components/settings/types.js';
import {
  createNavigationController,
  readDraftHistoryState,
  type ActiveAppView,
  type NavigationController,
} from './navigation.js';
import { parsePluginRoomParam } from './search.js';
import { resolveSettingsTabFromUrl } from './settings.js';

export interface AppRouteState {
  activeView: ActiveAppView;
  isNewChatRoute: boolean;
  roomId: string | undefined;
  pluginId: string | undefined;
  pluginRoomId: string | undefined;
  usageRoomId: string | undefined;
  settingsTab: SettingsTab | undefined;
  draftWorkspacePath: string;
  draftToken: string;
  pathname: string;
}

export function useNavigation(): NavigationController {
  const router = useRouter();
  return useMemo(() => createNavigationController(router), [router]);
}

export function useAppRoute(): AppRouteState {
  const rootMatch = useMatch({ from: rootRouteId });
  const indexMatch = useMatch({ from: '/', shouldThrow: false });
  const chatMatch = useMatch({ from: '/chat/$roomId', shouldThrow: false });
  const pluginsMatch = useMatch({ from: '/plugins', shouldThrow: false });
  const pluginDetailMatch = useMatch({ from: '/plugins/$pluginId', shouldThrow: false });
  const usageMatch = useMatch({ from: '/usage', shouldThrow: false });
  const rootSearch = useSearch({ from: rootRouteId });
  const loc = useLocation({
    select: (location) => {
      const draft = readDraftHistoryState(location.state);
      return {
        pathname: location.pathname,
        draftWorkspacePath: draft.draftWorkspacePath,
        draftToken: draft.draftToken,
      };
    },
  });

  const isNotFound = Boolean(rootMatch._notFound);
  const settingsTab = resolveSettingsTabFromUrl(rootSearch.settings);

  if (isNotFound) {
    return {
      activeView: 'not-found',
      isNewChatRoute: false,
      roomId: undefined,
      pluginId: undefined,
      pluginRoomId: undefined,
      usageRoomId: undefined,
      settingsTab,
      draftWorkspacePath: '',
      draftToken: '',
      pathname: loc.pathname,
    };
  }

  const activeView: ActiveAppView = pluginsMatch
    ? 'plugin-console'
    : usageMatch
      ? 'usage'
      : indexMatch || chatMatch
        ? 'chat'
        : 'not-found';

  return {
    activeView,
    isNewChatRoute: Boolean(indexMatch),
    roomId: chatMatch?.params.roomId,
    pluginId: pluginDetailMatch?.params.pluginId,
    pluginRoomId: parsePluginRoomParam(pluginsMatch?.search.room),
    usageRoomId: parsePluginRoomParam(usageMatch?.search.room),
    settingsTab,
    draftWorkspacePath: indexMatch ? loc.draftWorkspacePath : '',
    draftToken: indexMatch ? loc.draftToken : '',
    pathname: loc.pathname,
  };
}

export function isUnmodifiedPrimaryClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
