import type { IncomingMessage } from 'node:http';
import type { PluginSessionMessage, PluginSessionSummary, TokenUsage } from '@l2y/shared';
import type { Hono } from 'hono';
import type { WebSocket } from 'ws';
import type { z } from 'zod';
import type { AgentLoopEvent } from '../core/agent-loop.js';

export interface PluginAgentImageInput {
  data: Buffer | Uint8Array | string;
  mimeType: string;
}

export interface PluginAgentApprovalRequest {
  toolName: string;
  description: string;
  payload: Record<string, unknown>;
}

export type PluginAgentApprovalPolicy =
  | 'deny'
  | 'allow_all'
  | ((req: PluginAgentApprovalRequest) => Promise<boolean> | boolean);

export interface PluginAgentExtraTool {
  description: string;
  inputSchema: z.ZodTypeAny | Record<string, unknown>;
  execute: (input: unknown, ctx: { signal: AbortSignal }) => Promise<string> | string;
}

export interface PluginAgentRunOptions {
  sessionKey?: string;
  prompt: string;
  senderName?: string;
  personaId?: string;
  workspacePath?: string;
  systemPromptAppend?: string;
  allowedTools?: readonly string[];
  includeSkills?: boolean;
  includeMcp?: boolean;
  includeMemories?: boolean;
  includeProfileMemory?: boolean;
  extraTools?: Record<string, PluginAgentExtraTool>;
  images?: readonly PluginAgentImageInput[];
  approvalPolicy?: PluginAgentApprovalPolicy;
  maxSteps?: number;
  maxHistoryTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentLoopEvent) => void;
}

export interface PluginAgentMemoryRoutingSummary {
  profileCoreInjected: boolean;
  method: 'utility_ai' | 'local_rules' | 'none';
  capsuleIds: string[];
  latencyMs: number;
}

export interface PluginAgentRunResult {
  text: string;
  completedSteps: number;
  aborted: boolean;
  usage?: TokenUsage;
  toolCalls: Array<{ toolCallId: string; toolName: string; isError: boolean }>;
  memoryRouting?: PluginAgentMemoryRoutingSummary;
}

export interface PluginLogger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

export interface PluginStorageContext {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  all(): Record<string, unknown>;
}

export interface PluginWsConnectOptions {
  headers?: Record<string, string>;
  protocols?: string | string[];
  maxPayload?: number;
  perMessageDeflate?: boolean;
}

export interface PluginWsContext {
  connect(url: string, options?: PluginWsConnectOptions): WebSocket;
  registerPath(
    subPath: string,
    onConnection: (socket: WebSocket, req: IncomingMessage) => void,
  ): () => void;
}

export interface PluginHttpContext {
  route(configure: (app: Hono) => void): void;
}

export interface PluginAgentAppendContextOptions {
  senderName?: string;
  maxHistoryTurns?: number;
}

export interface PluginAgentContext {
  run(options: PluginAgentRunOptions): Promise<PluginAgentRunResult>;
  appendContext(
    sessionKey: string,
    content: string,
    options?: PluginAgentAppendContextOptions,
  ): void;
  clearSession(sessionKey: string): void;
  listSessions(): string[];
  getSessionSummaries(): PluginSessionSummary[];
  getSessionMessages(sessionKey: string): PluginSessionMessage[];
}

export type PluginDisposeFn = () => Promise<void> | void;

export interface L2yPluginContext {
  pluginId: string;
  pluginDir: string;
  getConfig<T = Record<string, unknown>>(): T;
  log: PluginLogger;
  storage: PluginStorageContext;
  agent: PluginAgentContext;
  ws: PluginWsContext;
  http: PluginHttpContext;
  console: PluginHttpContext;
  setRuntimeMeta(meta: Record<string, unknown>): void;
  onDispose(fn: PluginDisposeFn): void;
}

export interface L2yPluginModule {
  setup(ctx: L2yPluginContext): Promise<PluginDisposeFn | void> | PluginDisposeFn | void;
}

export function definePlugin(mod: L2yPluginModule): L2yPluginModule {
  return mod;
}
