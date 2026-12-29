import path from 'node:path';
import {
  InstallPluginInputSchema,
  PreviewPluginInputSchema,
  TogglePluginActivationInputSchema,
  UpdatePluginIngressInputSchema,
  UpdatePluginRuntimeInputSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { RoomEventBus } from '../core/events.js';
import { getTrustedOriginSet } from '../core/trusted-origins.js';
import type { RoomRepo, TaskRepo } from '../db/repos.js';
import {
  buildPluginRoomTaskStatsSnapshot,
  subscribePluginRoomEvents,
  type PluginPanelStreamRegistry,
} from '../plugins/event-bridge.js';
import type { PluginIngressServer } from '../plugins/ingress.js';
import { loadVerifiedPlugin, PluginValidationError, resolvePluginUiFile } from '../plugins/loader.js';
import type { PluginRuntimeManager } from '../plugins/runtime-manager.js';
import type { PluginService } from '../plugins/service.js';

export interface PluginRouteOptions {
  allowLocalFilesystem?: boolean;
  rooms?: RoomRepo;
  tasks?: TaskRepo;
  bus?: RoomEventBus;
  streamRegistry?: PluginPanelStreamRegistry;
  runtimeManager?: PluginRuntimeManager;
  pluginIngress?: PluginIngressServer;
}

export function createPluginRoutes(
  pluginService: PluginService,
  options: PluginRouteOptions = {},
): Hono {
  const app = new Hono();
  const allowLocalFs = options.allowLocalFilesystem ?? true;

  const rejectNonLoopback = (c: { json: (body: unknown, status: 403) => Response }) =>
    c.json({ error: 'Local plugin management is only available on loopback hosts.' }, 403);

  app.get('/', (c) => {
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    return c.json(pluginService.list(workspacePath));
  });

  app.get('/ingress', (c) => {
    if (!options.pluginIngress) {
      return c.json({ error: 'Plugin ingress server is unavailable.' }, 503);
    }
    return c.json({ ingress: options.pluginIngress.getStatus() });
  });

  app.put('/ingress', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    if (!options.pluginIngress) {
      return c.json({ error: 'Plugin ingress server is unavailable.' }, 503);
    }
    const body = await c.req.json();
    const parsed = UpdatePluginIngressInputSchema.parse(body);
    try {
      const ingress = await options.pluginIngress.configure(parsed);
      return c.json({ ingress });
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/preview', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const body = await c.req.json();
    const parsed = PreviewPluginInputSchema.parse(body);
    try {
      return c.json(pluginService.preview(parsed));
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json(
          { error: err.message, ...(err.conflicts ? { conflicts: err.conflicts } : {}) },
          err.status,
        );
      }
      throw err;
    }
  });

  app.post('/install', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const body = await c.req.json();
    const parsed = InstallPluginInputSchema.parse(body);
    try {
      const result = await pluginService.installOrUpdate(parsed);
      return c.json(result, result.updated ? 200 : 201);
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json(
          { error: err.message, ...(err.conflicts ? { conflicts: err.conflicts } : {}) },
          err.status,
        );
      }
      throw err;
    }
  });

  app.put('/:id/activation', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = TogglePluginActivationInputSchema.parse(body);
    try {
      const plugin = await pluginService.setActivation(id, parsed);
      return c.json({ plugin });
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json(
          { error: err.message, ...(err.conflicts ? { conflicts: err.conflicts } : {}) },
          err.status,
        );
      }
      throw err;
    }
  });

  app.delete('/:id', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    if (!(await pluginService.uninstall(id))) {
      return c.json({ error: 'Plugin not found' }, 404);
    }
    return c.json({ ok: true });
  });

  app.put('/:id/runtime', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdatePluginRuntimeInputSchema.parse(body);
    try {
      const plugin = await pluginService.configureRuntime(id, parsed);
      return c.json({ plugin });
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/:id/runtime/restart', async (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    try {
      const plugin = await pluginService.restartRuntime(id);
      return c.json({ plugin });
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.get('/:id/runtime/logs', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    try {
      return c.json(pluginService.getRuntimeLogs(id));
    } catch (err) {
      if (err instanceof PluginValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.get('/:id/runtime/sessions', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    return c.json({ sessions: options.runtimeManager.getSessions(id) });
  });

  app.get('/:id/runtime/sessions/:sessionKey', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const { id, sessionKey } = c.req.param();
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    return c.json({
      sessionKey,
      messages: options.runtimeManager.getSessionMessages(id, sessionKey),
    });
  });

  app.delete('/:id/runtime/sessions/:sessionKey', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const { id, sessionKey } = c.req.param();
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    options.runtimeManager.clearSession(id, sessionKey);
    return c.json({ ok: true });
  });

  app.delete('/:id/runtime/sessions', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    options.runtimeManager.clearAllSessions(id);
    return c.json({ ok: true });
  });

  // Private loopback-only console APIs for plugin WebUIs; NEVER mounted on PluginIngressServer.
  const forwardConsoleApi = async (c: {
    req: { param: (name: string) => string; raw: Request };
    json: (body: unknown, status: 403 | 404 | 503) => Response;
  }) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    const response = await options.runtimeManager.handleConsoleRequest(id, c.req.raw);
    if (!response) {
      return c.json({ error: 'Plugin console API route is not active.' }, 404);
    }
    return response;
  };
  app.all('/:id/console-api', forwardConsoleApi);
  app.all('/:id/console-api/*', forwardConsoleApi);

  const buildPluginUiCsp = (): string => {
    const trusted = [...getTrustedOriginSet()];
    const extra = trusted.length > 0 ? ` ${trusted.join(' ')}` : '';
    const allowedSources = `http://127.0.0.1:* http://localhost:* http://[::1]:*${extra}`;
    return [
      "default-src 'none'",
      `script-src ${allowedSources}`,
      `style-src ${allowedSources} 'unsafe-inline'`,
      `img-src ${allowedSources} data: blob: https: http:`,
      `font-src ${allowedSources} data:`,
      "connect-src 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'self'",
    ].join('; ');
  };

  app.get('/:id/ui', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    const plugin = pluginService.getById(id);
    if (!plugin?.runtime?.ui) {
      return c.json({ error: 'Plugin WebUI is not available.' }, 404);
    }
    const search = new URL(c.req.url).search;
    return c.redirect(
      `/api/plugins/${encodeURIComponent(id)}/ui/${encodeURIComponent(path.basename(plugin.runtime.ui.entry))}${search}`,
      302,
    );
  });

  app.get('/:id/ui/*', (c) => {
    if (!allowLocalFs) return rejectNonLoopback(c);
    const id = c.req.param('id');
    const plugin = pluginService.getById(id);
    if (!plugin?.runtime?.ui) {
      return c.json({ error: 'Plugin WebUI is not available.' }, 404);
    }
    const pathname = new URL(c.req.url).pathname;
    const markers = [
      `/api/plugins/${encodeURIComponent(id)}/ui/`,
      `/api/plugins/${id}/ui/`,
      `/${encodeURIComponent(id)}/ui/`,
      `/${id}/ui/`,
    ];
    let rawSub = '';
    let matched = false;
    for (const marker of markers) {
      const idx = pathname.indexOf(marker);
      if (idx >= 0) {
        rawSub = pathname.slice(idx + marker.length);
        matched = true;
        break;
      }
    }
    if (!matched || !rawSub) {
      const search = new URL(c.req.url).search;
      return c.redirect(
        `/api/plugins/${encodeURIComponent(id)}/ui/${encodeURIComponent(path.basename(plugin.runtime.ui.entry))}${search}`,
        302,
      );
    }
    let decodedSub: string;
    try {
      decodedSub = rawSub
        .split('/')
        .map((segment) => decodeURIComponent(segment))
        .join('/');
    } catch {
      return c.json({ error: 'Invalid UI asset path.' }, 400);
    }
    if (decodedSub.split('/').some((seg) => seg === '..' || seg === '.')) {
      return c.json({ error: 'Invalid UI asset path.' }, 400);
    }
    let resolved;
    try {
      resolved = resolvePluginUiFile(loadVerifiedPlugin(plugin), decodedSub);
    } catch (error) {
      if (error instanceof PluginValidationError) return c.json({ error: error.message }, error.status);
      throw error;
    }
    if (!resolved) {
      return c.json({ error: 'Plugin UI asset not found.' }, 404);
    }
    return new Response(new Uint8Array(resolved.bytes), {
      status: 200,
      headers: {
        'Content-Type': resolved.contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': buildPluginUiCsp(),
      },
    });
  });

  // Extension HTTP routes are intentionally accessible beyond loopback so external webhooks
  // (e.g. OneBot HTTP POST) can reach running plugins; plugins handle their own auth tokens.
  const forwardExt = async (c: { req: { param: (name: string) => string; raw: Request }; json: (body: unknown, status: 404 | 503) => Response }) => {
    const id = c.req.param('id');
    if (!options.runtimeManager) {
      return c.json({ error: 'Plugin runtime manager is unavailable.' }, 503);
    }
    const response = await options.runtimeManager.handleHttpRequest(id, c.req.raw);
    if (!response) {
      return c.json({ error: 'Plugin HTTP extension route is not active.' }, 404);
    }
    return response;
  };
  app.all('/:id/ext', forwardExt);
  app.all('/:id/ext/*', forwardExt);

  app.get('/:id/panels/:panelId/rooms/:roomId/snapshot', (c) => {
    const { id: pluginId, panelId, roomId } = c.req.param();
    if (!options.rooms || !options.tasks) {
      return c.json({ error: 'Plugin panel data source is unavailable.' }, 503);
    }
    const room = options.rooms.getById(roomId);
    if (!room) {
      return c.json({ error: 'Room not found' }, 404);
    }
    if (!room.workspacePath.trim()) {
      return c.json({ error: '当前房间尚未绑定工作区，无法加载插件面板。' }, 403);
    }
    const auth = pluginService.resolveAuthorizedPanelForWorkspace(
      pluginId,
      panelId,
      room.workspacePath,
    );
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const snapshot = buildPluginRoomTaskStatsSnapshot(
      room.id,
      options.tasks.listByRoom(room.id),
      auth.panel.grantedEvents,
    );
    return c.json({ panel: auth.panel, snapshot });
  });

  app.get('/:id/panels/:panelId/rooms/:roomId/events', (c) => {
    const { id: pluginId, panelId, roomId } = c.req.param();
    const { rooms, tasks, bus, streamRegistry } = options;
    if (!rooms || !tasks || !bus) {
      return c.json({ error: 'Plugin panel event stream is unavailable.' }, 503);
    }
    const room = rooms.getById(roomId);
    if (!room) {
      return c.json({ error: 'Room not found' }, 404);
    }
    if (!room.workspacePath.trim()) {
      return c.json({ error: '当前房间尚未绑定工作区，无法加载插件面板。' }, 403);
    }
    const auth = pluginService.resolveAuthorizedPanelForWorkspace(
      pluginId,
      panelId,
      room.workspacePath,
    );
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    return streamSSE(c, async (stream) => {
      let closed = false;
      let finishStream!: () => void;
      const done = new Promise<void>((resolve) => {
        finishStream = resolve;
      });
      let resolveSnapshot!: () => void;
      const snapshotSent = new Promise<void>((resolve) => {
        resolveSnapshot = resolve;
      });
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let unregister: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;

      const teardown = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unregister?.();
        unsubscribe?.();
        resolveSnapshot();
        finishStream();
      };

      const closeRevoked = () => {
        teardown();
        void stream.close().catch(() => {});
      };

      // Register lifecycle hooks and RoomEventBus subscription synchronously before writing
      // the initial snapshot so there is zero race window and listeners exist immediately.
      stream.onAbort(() => {
        teardown();
      });
      unregister = streamRegistry?.register(pluginId, room.workspacePath, closeRevoked);

      const sub = subscribePluginRoomEvents({
        bus,
        roomId: room.id,
        grantedEvents: auth.panel.grantedEvents,
        lookupTask: (taskId) => tasks.getById(taskId),
        onRoomUpdated: (workspacePath) => {
          if (workspacePath !== room.workspacePath) closeRevoked();
        },
        onEvent: async (ev) => {
          await snapshotSent;
          if (closed) return;
          await stream
            .writeSSE({
              event: 'plugin_event',
              data: JSON.stringify(ev),
            })
            .catch(() => {
              teardown();
            });
        },
        onError: () => {
          teardown();
        },
      });
      unsubscribe = sub.unsubscribe;

      heartbeat = setInterval(() => {
        if (closed) return;
        void stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => {
          teardown();
        });
      }, 20000);
      heartbeat.unref?.();

      const initialSnapshot = buildPluginRoomTaskStatsSnapshot(
        room.id,
        tasks.listByRoom(room.id),
        auth.panel.grantedEvents,
      );
      await stream
        .writeSSE({
          event: 'plugin_event',
          data: JSON.stringify({
            type: 'snapshot',
            roomId: room.id,
            timestamp: initialSnapshot.generatedAt,
            snapshot: initialSnapshot,
          }),
        })
        .catch(() => {
          teardown();
        })
        .finally(() => {
          resolveSnapshot();
        });

      await done;
    });
  });

  return app;
}
