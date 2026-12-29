import {
  TranslateDraftInputSchema,
  TranslateMessageInputSchema,
  UpdateProviderSettingsInputSchema,
  UpdateShareSettingsInputSchema,
  UpdateUtilityAiSettingsInputSchema,
  UtilityAiModelsRequestSchema,
  UtilityAiTestRequestSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import { providerStatus } from '../core/provider-settings.js';
import {
  getShareSettingsStatus,
  SETTING_KEY_SHARE_PUBLIC_BASE_URL,
  validateSharePublicBaseUrl,
} from '../core/share-service.js';
import { UtilityAiService } from '../core/utility-ai.js';
import type { SettingsRepo } from '../db/repos.js';

export function createSettingsRoutes(settings: SettingsRepo, utilityAi?: UtilityAiService): Hono {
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

  return app;
}

export { TranslateDraftInputSchema, TranslateMessageInputSchema };
