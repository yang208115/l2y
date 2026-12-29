import {
  createRootRoute,
  createRoute,
  createRouter,
  type NotFoundRouteComponent,
  type RouteComponent,
  type RouterHistory,
} from '@tanstack/react-router';
import { validatePluginsSearch, validateRootSearch } from './search.js';

export interface AppRouteComponents {
  RootComponent: RouteComponent;
  NotFoundComponent: NotFoundRouteComponent;
  NewChatComponent: RouteComponent;
  ChatRoomComponent: RouteComponent;
  PluginsLayoutComponent: RouteComponent;
  UsageComponent?: RouteComponent;
}

export function buildRouteTree(components: AppRouteComponents) {
  const rootRoute = createRootRoute({
    validateSearch: validateRootSearch,
    component: components.RootComponent,
    notFoundComponent: components.NotFoundComponent,
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: components.NewChatComponent,
  });

  const chatRoomRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat/$roomId',
    component: components.ChatRoomComponent,
  });

  const pluginsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/plugins',
    validateSearch: validatePluginsSearch,
    component: components.PluginsLayoutComponent,
  });

  const pluginsIndexRoute = createRoute({
    getParentRoute: () => pluginsRoute,
    path: '/',
    component: () => null,
  });

  const pluginDetailRoute = createRoute({
    getParentRoute: () => pluginsRoute,
    path: '/$pluginId',
    component: () => null,
  });

  const usageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/usage',
    validateSearch: validatePluginsSearch,
    component: components.UsageComponent ?? (() => null),
  });

  return rootRoute.addChildren([
    indexRoute,
    chatRoomRoute,
    pluginsRoute.addChildren([pluginsIndexRoute, pluginDetailRoute]),
    usageRoute,
  ]);
}

export type AppRouteTree = ReturnType<typeof buildRouteTree>;

export function createTypedRouter(
  routeTree: AppRouteTree,
  options?: { history?: RouterHistory; isServer?: boolean; origin?: string },
) {
  return createRouter({
    routeTree,
    history: options?.history,
    notFoundMode: 'root',
    ...(options?.isServer !== undefined ? { isServer: options.isServer } : {}),
    ...(options?.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export type AppRouter = ReturnType<typeof createTypedRouter>;
