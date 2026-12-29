import type { HttpBindings } from '@hono/node-server';
import {
  TranslateDraftInputSchema,
  TranslateMessageInputSchema,
  UpdateProviderSettingsInputSchema,
  UpdateRemoteAccessInputSchema,
  UpdateShareSettingsInputSchema,
  UpdateUiPreferencesInputSchema,
  UpdateUtilityAiSettingsInputSchema,
  UtilityAiModelsRequestSchema,
  UtilityAiTestRequestSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import { providerStatus } from '../core/provider-settings.js';
import {
  RemoteAccessServer,
  RemoteAccessValidationError,
} from '../core/remote-access.js';
import {
  getShareSettingsStatus,
  SETTING_KEY_SHARE_PUBLIC_BASE_URL,
  validateSharePublicBaseUrl,
} from '../core/share-service.js';
import { isAllowedLocalOrTrustedRequest } from '../core/trusted-origins.js';
import { getUiPreferences, updateUiPreferences } from '../core/ui-preferences.js';
import { UtilityAiService } from '../core/utility-ai.js';
import type { SettingsRepo } from '../db/repos.js';

export function createSettingsRoutes(
  settings: SettingsRepo,
  utilityAi?: UtilityAiService,
  remoteAccess?: RemoteAccessServer,
): Hono {
  const app = new Hono();
  const resolveUtilityAi = () => utilityAi ?? new UtilityAiService({ settings });

  app.get('/', (c) => c.json(providerStatus(settings)));
  app.patch('/', async (c) => {
    const input = UpdateProviderSettingsInputSchema.safeParse(await c.req.json());
    if (!input.success) return c.json({ error: 'Invalid provider settings' }, 400);
    const {
      maxHandoffs,
      defaultApprovalMode,
      agyQuotaCircuitBreakerEnabled,
      agyQuotaCircuitBreakerMin5hPercent,
      ...rest
    } = input.data;
    const entries: Record<string, string | undefined> = { ...rest };
    if (maxHandoffs !== undefined) {
      entries.maxHandoffs = String(maxHandoffs);
    }
    if (defaultApprovalMode !== undefined) {
      entries.defaultApprovalMode = defaultApprovalMode;
    }
    if (agyQuotaCircuitBreakerEnabled !== undefined) {
      entries.agyQuotaCircuitBreakerEnabled = String(agyQuotaCircuitBreakerEnabled);
    }
    if (agyQuotaCircuitBreakerMin5hPercent !== undefined) {
      entries.agyQuotaCircuitBreakerMin5hPercent = String(agyQuotaCircuitBreakerMin5hPercent);
    }
    settings.setMany(entries);
    return c.json(providerStatus(settings));
  });

  app.get('/utility-ai', (c) => {
    return c.json(resolveUtilityAi().getStatus());
  });

  app.patch('/utility-ai', async (c) => {
    const parsed = UpdateUtilityAiSettingsInputSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid utility AI settings' }, 400);
    try {
      return c.json(resolveUtilityAi().updateSettings(parsed.data));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid utility AI settings';
      return c.json({ error: msg }, 400);
    }
  });

  app.post('/utility-ai/models', async (c) => {
    const parsed = UtilityAiModelsRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid models request' }, 400);
    try {
      const result = await resolveUtilityAi().fetchModels(parsed.data);
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch models';
      return c.json({ error: msg }, 400);
    }
  });

  app.post('/utility-ai/test', async (c) => {
    const parsed = UtilityAiTestRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid test request' }, 400);
    try {
      const result = await resolveUtilityAi().testConnection(parsed.data);
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to test utility AI';
      return c.json({ error: msg }, 400);
    }
  });

  app.get('/share', (c) => {
    return c.json(getShareSettingsStatus(settings));
  });

  app.patch('/share', async (c) => {
    const parsed = UpdateShareSettingsInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid share settings' }, 400);
    try {
      const normalized = validateSharePublicBaseUrl(parsed.data.sharePublicBaseUrl);
      settings.setMany({
        [SETTING_KEY_SHARE_PUBLIC_BASE_URL]: normalized || undefined,
      });
      return c.json(getShareSettingsStatus(settings));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid share public URL';
      return c.json({ error: msg }, 400);
    }
  });

  app.get('/remote-access', (c) => {
    const server = remoteAccess ?? new RemoteAccessServer({
      settings,
      mainHost: '127.0.0.1',
      mainPort: 4321,
      webPort: 5173,
      fetch: () => new Response('Not found', { status: 404 }),
      onUpgrade: () => false,
    });
    return c.json(server.getStatus());
  });

  app.patch('/remote-access', async (c) => {
    if (!isAllowedLocalOrTrustedRequest(c.req.header('origin'), c.req.header('sec-fetch-site'))) {
      return c.json({ error: '禁止跨站修改远程访问配置', code: 'FORBIDDEN_ORIGIN' }, 403);
    }
    if (!remoteAccess) {
      return c.json({ error: '当前实例未启用远程访问管理服务' }, 503);
    }
    const parsed = UpdateRemoteAccessInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: '远程访问配置格式无效' }, 400);
    }
    try {
      const pendingCloses: Array<() => Promise<void>> = [];
      const status = await remoteAccess.configure(parsed.data, {
        deferOldClose: (closer) => {
          pendingCloses.push(closer);
        },
      });
      if (pendingCloses.length > 0) {
        const closeAll = () => Promise.allSettled(pendingCloses.map((fn) => fn()));
        const outgoing = (c.env as Partial<HttpBindings> | undefined)?.outgoing;
        if (outgoing) {
          let started = false;
          const runClose = () => {
            if (started) return;
            started = true;
            clearTimeout(timer);
            void closeAll();
          };
          const timer = setTimeout(runClose, 1000);
          timer.unref?.();
          outgoing.once('finish', runClose);
          outgoing.once('close', runClose);
        } else {
          await closeAll();
        }
      }
      return c.json(status);
    } catch (err) {
      if (err instanceof RemoteAccessValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      const msg = err instanceof Error ? err.message : '更新远程访问配置失败';
      return c.json({ error: msg }, 400);
    }
  });

  app.get('/ui-preferences', (c) => {
    return c.json(getUiPreferences(settings));
  });

  app.patch('/ui-preferences', async (c) => {
    if (!isAllowedLocalOrTrustedRequest(c.req.header('origin'), c.req.header('sec-fetch-site'))) {
      return c.json({ error: '禁止跨站修改界面偏好配置', code: 'FORBIDDEN_ORIGIN' }, 403);
    }
    const parsed = UpdateUiPreferencesInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: '界面偏好配置格式无效' }, 400);
    }
    return c.json(updateUiPreferences(settings, parsed.data));
  });

  return app;
}

export { TranslateDraftInputSchema, TranslateMessageInputSchema };
