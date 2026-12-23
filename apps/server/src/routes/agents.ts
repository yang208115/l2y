import path from 'node:path';
import {
  ProviderKindSchema,
  UpdateAgyConfigInputSchema,
  UpdateCodexConfigInputSchema,
  type ProviderConnectionTestResult,
  type ProviderKind,
  type ProviderModelOption,
} from '@l2y/shared';
import { Hono } from 'hono';
import type { AgyAcpAdapter } from '../adapters/agy-acp.js';
import { buildCodexHookConfigSnippet, type CodexAdapter } from '../adapters/codex.js';
import type { AdapterRegistry } from '../adapters/types.js';
import { REPO_ROOT } from '../config.js';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import { resolveProviderSettings } from '../core/provider-settings.js';
import type { Repositories, SettingsRepo } from '../db/repos.js';
import { listSiwcModels, type SiwcAuthManager, type SiwcModelsService } from '../siwc/index.js';
import { listRegisteredToolNames, listToolMetadata } from '../tools/registry.js';

const PRESET_MODELS: Record<Exclude<ProviderKind, 'chatgpt-oauth'>, ReadonlyArray<string>> = {
  openai: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  'openai-compatible': ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'gpt-5-mini', 'deepseek-chat', 'deepseek-reasoner'],
  anthropic: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
  google: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'],
};

function presetModelsFor(provider: Exclude<ProviderKind, 'chatgpt-oauth'>): ProviderModelOption[] {
  return PRESET_MODELS[provider].map((id) => ({ id, name: id, provider }));
}

function validateHttpUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid base URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://');
  }
  return trimmed.replace(/\/+$/, '');
}

function formatProviderTestError(err: unknown): string {
  const raw = err instanceof Error ? err.message : '连接测试失败';
  if (raw === 'HTTP 401' || raw === 'HTTP 403') {
    return `鉴权失败 (${raw})，请检查 API Key 是否有效`;
  }
  if (raw === 'HTTP 404') {
    return '接口端点未找到 (HTTP 404)，请检查 Base URL 路径';
  }
  if (
    (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
    /timeout|timed out|abort/i.test(raw)
  ) {
    return '连接超时 (5s)，请检查网络或 Base URL';
  }
  return raw;
}

function hasKeyForProvider(
  provider: Exclude<ProviderKind, 'chatgpt-oauth'>,
  settings?: SettingsRepo,
): boolean {
  const resolved = resolveProviderSettings(settings);
  if (provider === 'openai' || provider === 'openai-compatible') {
    return Boolean(resolved.openaiApiKey);
  }
  if (provider === 'anthropic') {
    return Boolean(resolved.anthropicApiKey);
  }
  return Boolean(resolved.googleApiKey);
}

async function fetchLivePersonalModels(
  provider: Exclude<ProviderKind, 'chatgpt-oauth'>,
  rawBaseUrl: string | undefined,
  settings?: SettingsRepo,
): Promise<ProviderModelOption[] | null> {
  const resolved = resolveProviderSettings(settings);
  const customBase = validateHttpUrl(rawBaseUrl);

  if (provider === 'openai' || provider === 'openai-compatible') {
    if (!resolved.openaiApiKey) return null;
    const base = customBase || validateHttpUrl(resolved.openaiBaseUrl) || 'https://api.openai.com/v1';
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${resolved.openaiApiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(data.data)) return null;
    const seen = new Set<string>();
    const items: ProviderModelOption[] = [];
    for (const entry of data.data) {
      if (typeof entry?.id === 'string' && entry.id.trim() && !seen.has(entry.id.trim())) {
        const id = entry.id.trim();
        seen.add(id);
        items.push({ id, name: id, provider });
      }
      if (items.length >= 200) break;
    }
    return items.length > 0 ? items : null;
  }

  if (provider === 'anthropic') {
    if (!resolved.anthropicApiKey) return null;
    const base = customBase || 'https://api.anthropic.com';
    const modelsEndpoint = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
    const res = await fetch(modelsEndpoint, {
      headers: {
        'x-api-key': resolved.anthropicApiKey,
        'anthropic-version': '2023-06-01',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ id?: unknown; display_name?: unknown }> };
    if (!Array.isArray(data.data)) return null;
    const items: ProviderModelOption[] = [];
    for (const entry of data.data) {
      if (typeof entry?.id === 'string' && entry.id.trim()) {
        const id = entry.id.trim();
        const name = typeof entry.display_name === 'string' && entry.display_name.trim()
          ? entry.display_name.trim()
          : id;
        items.push({ id, name, provider });
      }
      if (items.length >= 200) break;
    }
    return items.length > 0 ? items : null;
  }

  if (!resolved.googleApiKey) return null;
  const base = customBase || 'https://generativelanguage.googleapis.com/v1beta';
  const modelsEndpoint = base.endsWith('/v1beta') || base.endsWith('/v1')
    ? `${base}/models`
    : `${base}/v1beta/models`;
  const res = await fetch(modelsEndpoint, {
    headers: { 'x-goog-api-key': resolved.googleApiKey },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    models?: Array<{ name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown }>;
  };
  if (!Array.isArray(data.models)) return null;
  const items: ProviderModelOption[] = [];
  for (const entry of data.models) {
    const rawName = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!rawName) continue;
    const methods = Array.isArray(entry.supportedGenerationMethods) ? entry.supportedGenerationMethods : [];
    if (methods.length > 0 && !methods.includes('generateContent')) continue;
    const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
    const name = typeof entry.displayName === 'string' && entry.displayName.trim()
      ? entry.displayName.trim()
      : id;
    items.push({ id, name, provider });
    if (items.length >= 200) break;
  }
  return items.length > 0 ? items : null;
}

export function createAgentRoutes(
  adapters: AdapterRegistry,
  agy?: Pick<AgyAcpAdapter, 'getCapabilities' | 'updateConfig' | 'getUsage'>,
  settings?: SettingsRepo,
  siwc?: SiwcAuthManager,
  modelsService?: SiwcModelsService,
  codex?: Pick<CodexAdapter, 'getCapabilities' | 'updateConfig'>,
  personalCapabilitiesDeps?: { repos: Repositories; dataDir?: string },
): Hono {
  const app = new Hono();

  app.get('/personal/capabilities', (c) => {
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    const personaId = c.req.query('personaId')?.trim() || undefined;
    if (!personalCapabilitiesDeps) {
      return c.json({
        workspacePath: workspacePath ?? '',
        personaId,
        skills: [],
        pluginAgents: [],
        mcpServers: [],
        panels: [],
        conflicts: [],
      });
    }
    const { repos, dataDir } = personalCapabilitiesDeps;
    const defaultId = repos.settings.get('defaultPersonaId') ?? 'default-personal';
    const persona =
      (personaId ? repos.personas.getById(personaId) : undefined)
      ?? repos.personas.getById(defaultId)
      ?? repos.personas.list()[0];
    const capabilities = resolvePersonalCapabilities({
      workspacePath,
      persona,
      repos,
      dataDir,
    });
    return c.json({
      workspacePath: capabilities.workspacePath,
      personaId: persona?.id,
      skills: capabilities.skills,
      pluginAgents: capabilities.pluginAgents,
      mcpServers: capabilities.mcpServers,
      panels: capabilities.panels,
      conflicts: capabilities.conflicts,
    });
  });

  app.get('/health', async (c) => {
    const checks = await Promise.all(
      adapters.list().map((adapter) => adapter.healthCheck()),
    );
    return c.json({
      agents: checks,
      tools: listRegisteredToolNames(),
      toolDefinitions: listToolMetadata(),
      codexHook: buildCodexHookConfigSnippet(path.join(REPO_ROOT, 'apps/server/src/adapters/codex-hook.mjs')),
    });
  });

  app.get('/personal/models', async (c) => {
    const rawProvider = c.req.query('provider')?.trim() || 'openai-compatible';
    const parsed = ProviderKindSchema.safeParse(rawProvider);
    if (!parsed.success) {
      return c.json({ error: 'Invalid provider' }, 400);
    }
    const provider = parsed.data;
    if (provider === 'chatgpt-oauth') {
      if (!siwc || !siwc.isProfileReadySync('siwc:active')) {
        return c.json({
          source: 'live' as const,
          models: [],
          warning: '尚未完成 ChatGPT 订阅登录，请在「接口与模型」中先登录。',
        });
      }
      try {
        const forceRaw = c.req.query('force');
        const force = forceRaw === '1' || forceRaw === 'true';
        const siwcModels = modelsService
          ? await modelsService.read({ force })
          : await listSiwcModels(siwc, { reference: 'siwc:active' });
        return c.json({
          source: 'live' as const,
          models: siwcModels.map((m) => ({
            id: m.slug,
            name: m.displayName,
            provider: 'chatgpt-oauth' as const,
          })),
        });
      } catch (err) {
        return c.json({
          source: 'live' as const,
          models: [],
          warning: err instanceof Error ? err.message : '获取 ChatGPT 模型失败',
        });
      }
    }

    const baseUrl = c.req.query('baseUrl')?.trim() || undefined;
    try {
      const live = await fetchLivePersonalModels(provider, baseUrl, settings);
      if (live && live.length > 0) {
        return c.json({ source: 'live' as const, models: live });
      }
      return c.json({ source: 'preset' as const, models: presetModelsFor(provider) });
    } catch (err) {
      const reason = err instanceof Error ? err.message : '拉取模型列表失败';
      if (reason === 'Invalid base URL' || reason.startsWith('Base URL must use')) {
        return c.json({ error: reason }, 400);
      }
      return c.json({
        source: 'preset' as const,
        models: presetModelsFor(provider),
        warning: `已回退至推荐列表（实时拉取失败：${reason}）`,
      });
    }
  });

  app.get('/personal/test', async (c) => {
    const rawProvider = c.req.query('provider')?.trim() || 'openai-compatible';
    const parsed = ProviderKindSchema.safeParse(rawProvider);
    if (!parsed.success) {
      return c.json({ error: 'Invalid provider' }, 400);
    }
    const provider = parsed.data;
    const startedAt = Date.now();

    if (provider === 'chatgpt-oauth') {
      if (!siwc || !siwc.isProfileReadySync('siwc:active')) {
        const result: ProviderConnectionTestResult = {
          ok: false,
          provider,
          source: 'live',
          models: [],
          latencyMs: Date.now() - startedAt,
          error: '尚未完成 ChatGPT 订阅授权登录',
        };
        return c.json(result);
      }
      try {
        const siwcModels = await listSiwcModels(siwc, { reference: 'siwc:active' });
        const result: ProviderConnectionTestResult = {
          ok: true,
          provider,
          source: 'live',
          models: siwcModels.map((m) => ({
            id: m.slug,
            name: m.displayName,
            provider: 'chatgpt-oauth' as const,
          })),
          latencyMs: Date.now() - startedAt,
        };
        return c.json(result);
      } catch (err) {
        const result: ProviderConnectionTestResult = {
          ok: false,
          provider,
          source: 'live',
          models: [],
          latencyMs: Date.now() - startedAt,
          error: formatProviderTestError(err),
        };
        return c.json(result);
      }
    }

    const baseUrl = c.req.query('baseUrl')?.trim() || undefined;
    try {
      validateHttpUrl(baseUrl);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Invalid base URL';
      return c.json({ error: reason }, 400);
    }

    if (!hasKeyForProvider(provider, settings)) {
      const result: ProviderConnectionTestResult = {
        ok: false,
        provider,
        source: 'preset',
        models: presetModelsFor(provider),
        latencyMs: Date.now() - startedAt,
        error: '未配置对应 API Key（未检测到本地保存值或服务端环境变量）',
      };
      return c.json(result);
    }

    try {
      const live = await fetchLivePersonalModels(provider, baseUrl, settings);
      const latencyMs = Date.now() - startedAt;
      if (live && live.length > 0) {
        const result: ProviderConnectionTestResult = {
          ok: true,
          provider,
          source: 'live',
          models: live,
          latencyMs,
        };
        return c.json(result);
      }
      const result: ProviderConnectionTestResult = {
        ok: true,
        provider,
        source: 'preset',
        models: presetModelsFor(provider),
        latencyMs,
        warning: '接口已连通，但未返回可用模型列表，已展示推荐模型',
      };
      return c.json(result);
    } catch (err) {
      const result: ProviderConnectionTestResult = {
        ok: false,
        provider,
        source: 'preset',
        models: presetModelsFor(provider),
        latencyMs: Date.now() - startedAt,
        error: formatProviderTestError(err),
      };
      return c.json(result);
    }
  });

  app.get('/agy/models', async (c) => {
    if (!agy) {
      return c.json({ available: false, models: [], commands: [], error: 'AGY adapter not registered' });
    }
    const refresh = c.req.query('refresh') === '1';
    const cwd = c.req.query('cwd')?.trim() || undefined;
    return c.json(await agy.getCapabilities({ cwd, refresh }));
  });

  app.get('/agy/usage', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!agy) {
      return c.json({
        available: false,
        fetchedAt: Date.now(),
        groups: [],
        error: 'AGY adapter not registered',
      });
    }
    const refreshRaw = c.req.query('refresh');
    const forceRaw = c.req.query('force');
    const refresh =
      refreshRaw === '1'
      || refreshRaw === 'true'
      || forceRaw === '1'
      || forceRaw === 'true';
    return c.json(await agy.getUsage({ refresh }));
  });

  app.get('/codex/capabilities', async (c) => {
    if (!codex) {
      return c.json({ available: false, models: [], commands: [], error: 'Codex adapter not registered' });
    }
    const refresh = c.req.query('refresh') === '1';
    const cwd = c.req.query('cwd')?.trim() || undefined;
    return c.json(await codex.getCapabilities({ cwd, refresh }));
  });

  app.patch('/codex/config', async (c) => {
    if (!codex) return c.json({ error: 'Codex adapter not registered' }, 404);
    const cwd = c.req.query('cwd')?.trim();
    const input = UpdateCodexConfigInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!cwd || !input.success) return c.json({ error: '请指定工作区和 Codex 模型或思考强度' }, 400);
    const caps = await codex.updateConfig(input.data, cwd);
    if (!caps) return c.json({ error: '工作区、模型或思考强度不可用，请刷新模型列表' }, 400);
    return c.json(caps);
  });

  app.patch('/agy/config', async (c) => {
    if (!agy) {
      return c.json({ error: 'AGY adapter not registered' }, 404);
    }
    const body = await c.req.json();
    const parsed = UpdateAgyConfigInputSchema.parse(body);
    const cwd = c.req.query('cwd')?.trim() || undefined;
    return c.json(await agy.updateConfig(parsed, cwd));
  });

  return app;
}
