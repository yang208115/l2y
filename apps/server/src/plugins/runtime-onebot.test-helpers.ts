import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { type WebSocket } from 'ws';
import { ZodError } from 'zod';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { HeadlessAgentService } from './headless-agent.js';
import { PluginRuntimeManager } from './runtime-manager.js';
import { PluginService } from './service.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const ONEBOT_PLUGIN_DIR = path.join(REPO_ROOT, 'examples/plugins/onebot-v11');

// Minimal valid 1x1 transparent PNG
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export interface CapturedCall {
  instructions: string;
  messages: unknown[];
  toolNames: string[];
  tools: ToolSet;
}

export function createRuntimeHarness(
  t: TestContext,
  opts?: {
    onTurn?: (call: CapturedCall, userText: string, idx: number) => Promise<string> | string;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-runtime-plugin-test-'));
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    defaultModel: 'mock-model',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  const repos = createRepositories(db);
  let turnIdx = 0;
  const capturedCalls: CapturedCall[] = [];

  const headlessAgent = new HeadlessAgentService({
    personas: repos.personas,
    settings: repos.settings,
    memories: repos.memories,
    skills: repos.skills,
    plugins: repos.plugins,
    dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (streamOpts) => {
      const idx = turnIdx++;
      const messages = (streamOpts.messages ?? []) as unknown[];
      const tools = (streamOpts.tools ?? {}) as ToolSet;
      const captured: CapturedCall = {
        instructions: String(streamOpts.instructions ?? ''),
        messages,
        toolNames: Object.keys(tools),
        tools,
      };
      capturedCalls.push(captured);

      const lastUser = [...(streamOpts.messages ?? [])].reverse().find((m) => m.role === 'user');
      const userText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join(' ')
            : '';

      return {
        fullStream: (async function* () {
          const reply = opts?.onTurn
            ? await opts.onTurn(captured, userText, idx)
            : `回复#${idx + 1}:${userText}`;
          yield { type: 'text-start' as const, id: 't1' };
          yield { type: 'text-delta' as const, id: 't1', text: reply };
          yield { type: 'text-end' as const, id: 't1' };
          yield {
            type: 'finish-step' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          await streamOpts.onStepEnd?.({
            response: { messages: [{ role: 'assistant', content: reply }] },
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          } as never);
          yield {
            type: 'finish' as const,
            finishReason: 'stop' as const,
            totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        })() as AsyncIterable<never>,
      };
    },
  });

  const runtimeManager = new PluginRuntimeManager({
    plugins: repos.plugins,
    headlessAgent,
  });
  t.after(async () => {
    await runtimeManager.stopAll();
  });

  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    customAgents: repos.customAgents,
    mcpServers: repos.mcpServers,
    runtimeManager,
    dataDir,
  });

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'Validation failed', issues: err.issues }, 400);
    }
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: true,
      runtimeManager,
    }),
  );

  return { dir, repos, headlessAgent, runtimeManager, pluginService, app, capturedCalls };
}

export function attachMockOneBotResponder(
  ws: WebSocket,
  actionLog: Array<{ action: string; params: Record<string, unknown> }>,
) {
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString('utf8')) as {
      action?: string;
      params?: Record<string, unknown>;
      echo?: string;
    };
    if (!frame.action) return;
    actionLog.push({ action: frame.action, params: frame.params ?? {} });

    if (!frame.echo) return;
    let data: unknown = {};
    if (frame.action === 'get_login_info') {
      data = { user_id: 10001, nickname: '嘻阳Bot' };
    } else if (frame.action === 'get_version_info') {
      data = { app_name: 'NapCat', app_version: '4.18.0', protocol_version: '11' };
    } else if (frame.action === 'get_msg') {
      data = {
        sender: { card: '引用作者' },
        message: [{ type: 'text', data: { text: '这是被引用的原话' } }],
      };
    } else if (frame.action === 'get_forward_msg') {
      data = {
        messages: [
          {
            sender: { nickname: 'Alice' },
            content: [{ type: 'text', data: { text: '转发第一条' } }],
          },
          {
            sender: { nickname: 'Bob' },
            content: [{ type: 'text', data: { text: '转发第二条' } }],
          },
        ],
      };
    } else if (frame.action === 'get_group_member_info') {
      data = { card: '测试群友', nickname: '群友' };
    } else if (frame.action === 'send_group_msg' || frame.action === 'send_private_msg') {
      data = { message_id: Math.floor(Math.random() * 100000) + 1000 };
    } else if (frame.action === 'send_group_forward_msg') {
      data = { message_id: 99999 };
    }
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: frame.echo }));
  });
}

export async function waitForAction(
  actionLog: Array<{ action: string; params: Record<string, unknown> }>,
  predicate: (entry: { action: string; params: Record<string, unknown> }) => boolean,
  timeoutMs = 3000,
): Promise<{ action: string; params: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = actionLog.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for OneBot action. Seen: ${actionLog.map((a) => a.action).join(', ')}`);
}

export function waitForWsOpen(ws: WebSocket, timeoutMs = 3000): Promise<void> {
  if (ws.readyState === ws.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS open')), timeoutMs);
    timer.unref?.();
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export function waitForWsClose(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  if (ws.readyState === ws.CLOSED) return Promise.resolve(1000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
    timer.unref?.();
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}
