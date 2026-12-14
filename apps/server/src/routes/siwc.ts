import {
  SiwcCompleteLoginInputSchema,
  SiwcLoginInputSchema,
  SiwcLogoutInputSchema,
  SiwcSelectProfileInputSchema,
} from '@l2y/shared';
import { type Context, Hono } from 'hono';
import { ZodError } from 'zod';
import {
  type SiwcAuthManager,
  SiwcError,
  SiwcModelsService,
  SiwcUsageService,
} from '../siwc/index.js';

function mapSiwcErrorToResponse(c: Context, error: unknown) {
  if (error instanceof ZodError) throw error;
  if (error instanceof SiwcError) {
    let status: 400 | 401 | 403 | 409 | 500 | 503 | 504 = 400;
    switch (error.code) {
      case 'SIWC_UNAVAILABLE_REMOTE_HOST':
        status = 403;
        break;
      case 'SIWC_LOGIN_IN_PROGRESS':
      case 'SIWC_CODEX_AUTH_REQUIRED':
        status = 409;
        break;
      case 'SIWC_NOT_CONNECTED':
      case 'SIWC_AUTH_EXPIRED':
      case 'SIWC_PLAN_USAGE_NOT_ENABLED':
        status = 401;
        break;
      case 'SIWC_TRANSIENT_NETWORK_ERROR':
        status = 503;
        break;
      case 'SIWC_STORAGE_ERROR':
        status = 500;
        break;
      case 'SIWC_LOGIN_TIMEOUT':
        status = 504;
        break;
    }
    return c.json({ error: error.message, code: error.code }, status);
  }
  throw error;
}

async function optionalJsonBody(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  return JSON.parse(raw) as unknown;
}

export function createSiwcRoutes(
  siwc: SiwcAuthManager,
  usageService: SiwcUsageService = new SiwcUsageService(siwc),
  modelsService: SiwcModelsService = new SiwcModelsService(siwc),
): Hono {
  const app = new Hono();

  app.get('/status', async (c) => {
    try {
      return c.json(await siwc.getAuthStatus());
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.post('/login', async (c) => {
    try {
      const input = SiwcLoginInputSchema.parse(await optionalJsonBody(c));
      const started = await siwc.startLogin(input);
      return c.json(
        {
          attemptId: started.attemptId,
          status: 'pending' as const,
          authMode: started.authMode,
          authorizationUrl: started.authorizationUrl,
          browserOpened: started.browserOpened,
          callbackListening: started.callbackListening,
        },
        202,
      );
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.post('/login/complete', async (c) => {
    try {
      const input = SiwcCompleteLoginInputSchema.parse(await c.req.json());
      const status = await siwc.completeLogin(input.callbackInput);
      usageService.clear();
      modelsService.clear();
      return c.json(status);
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.post('/login/cancel', async (c) => {
    try {
      await siwc.cancelLogin();
      return c.json(await siwc.getAuthStatus());
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.post('/logout', async (c) => {
    try {
      const input = SiwcLogoutInputSchema.parse(await optionalJsonBody(c));
      const result = await siwc.logout(input.profileId);
      usageService.clear(input.profileId);
      modelsService.clear(input.profileId);
      return c.json(result);
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.get('/models', async (c) => {
    try {
      const profileId = c.req.query('profileId')?.trim() || undefined;
      const forceRaw = c.req.query('force');
      const force = forceRaw === '1' || forceRaw === 'true';
      const models = await modelsService.read({ profileId, force });
      return c.json({ models });
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.get('/usage', async (c) => {
    try {
      const profileId = c.req.query('profileId')?.trim() || undefined;
      const forceRaw = c.req.query('force');
      const force = forceRaw === '1' || forceRaw === 'true';
      const usage = await usageService.read({ profileId, force });
      return c.json(usage);
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  app.post('/profiles/select', async (c) => {
    try {
      const input = SiwcSelectProfileInputSchema.parse(await c.req.json());
      const status = await siwc.selectProfile(input.profileId);
      usageService.clear();
      modelsService.clear();
      return c.json(status);
    } catch (error) {
      return mapSiwcErrorToResponse(c, error);
    }
  });

  return app;
}
