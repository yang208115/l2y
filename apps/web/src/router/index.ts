import type { RouterHistory } from '@tanstack/react-router';
import { createTypedRouter } from './route-tree.js';
import { routeTree } from './routes.js';

export function createAppRouter(history?: RouterHistory) {
  return createTypedRouter(routeTree, { history });
}

export const router = createAppRouter();

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
