import { setTimeout as delay } from 'node:timers/promises';
import type { AcpClient, AcpProbeResult } from '../acp-client.js';
import { AcpConnectionError, RpcError } from './rpc-transport.js';

const BACKOFF_MS = [1000, 2000, 4000];
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ERR_STREAM_DESTROYED',
]);

function isConnectionFailure(error: unknown): boolean {
  return error instanceof AcpConnectionError
    || (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && TRANSIENT_CODES.has(error.code));
}

function isModelRejection(error: unknown): error is RpcError {
  return error instanceof RpcError && error.code === -32602
    && error.method === 'session/set_config_option' && error.configId === 'model'
    && /^unknown model id\b/i.test(error.reason.trim());
}

type Models = AcpProbeResult['models'];

function resolveModel(selected: string, previous: Models, fresh: Models): string | undefined {
  if (fresh.some((item) => item.value === selected)) return selected;

  // Only accept an unambiguous, unchanged display name across catalogs.
  const old = previous.filter((item) => item.value === selected);
  const name = old[0]?.name;
  if (name) {
    if (old.length !== 1 || previous.filter((item) => item.name === name).length !== 1) return;
    const matches = fresh.filter((item) => item.name === name);
    return matches.length === 1 ? matches[0].value : undefined;
  }

  // A cold start may have only the persisted Orchestrator ID. Keep the variant exact.
  if (selected === 'gemini-pro-orchestrator-neon') {
    const matches = fresh.filter((item) => /^Orchestrator \((?:Gemini 4 )?Neon\)$/i.test(item.name));
    if (matches.length === 1) return matches[0].value;
  }
}

interface RetryOptions<T> {
  signal: AbortSignal;
  model?: string;
  previousModels: Models;
  refresh: () => Promise<AcpProbeResult>;
  onModelRecovered: (models: Models, value: string) => void;
  report: (detail: string) => void;
  createClient: (model?: string) => AcpClient;
  run: (client: AcpClient) => Promise<T>;
  discard?: (client: AcpClient) => void;
}

export async function withAcpSetupRetry<T>(options: RetryOptions<T>): Promise<T> {
  const { signal, report } = options;
  let model = options.model;
  let rejected: RpcError | undefined;
  let refreshedModels: Models | undefined;
  let reconnects = 0;
  let outcome = '失败';
  try {
    while (true) {
      signal.throwIfAborted();
      let client: AcpClient | undefined;
      const abort = () => { void client?.cancel(); };
      try {
        if (rejected && model) {
          refreshedModels = (await options.refresh()).models;
          signal.throwIfAborted();
          const replacement = resolveModel(model, options.previousModels, refreshedModels);
          if (!replacement) {
            rejected.message += '。刷新后无法确认同一模型，请在 AGY 设置中重新选择模型。';
            throw rejected;
          }
          model = replacement;
          rejected = undefined;
        }
        client = options.createClient(model);
        signal.addEventListener('abort', abort, { once: true });
        signal.throwIfAborted();
        const result = await options.run(client);
        signal.throwIfAborted();
        if (refreshedModels && model) options.onModelRecovered(refreshedModels, model);
        outcome = '成功';
        return result;
      } catch (error) {
        if (client) {
          options.discard?.(client);
          await client.close();
          if (!client.canRetrySetup()) throw error;
        }
        signal.throwIfAborted();
        if (client && model && !refreshedModels && isModelRejection(error)) {
          rejected = error;
          report(`AGY 拒绝了模型 ID ${model}，正在刷新模型列表并重试 (1/1)。`);
          continue;
        }
        const wait = BACKOFF_MS[reconnects];
        if (!wait || !isConnectionFailure(error)) throw error;
        reconnects++;
        report(`AGY ACP 连接中断或超时，${wait / 1000} 秒后自动重试 (${reconnects}/${BACKOFF_MS.length})。`);
        await delay(wait, undefined, { signal });
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
  } finally {
    if (rejected || refreshedModels || reconnects) {
      const resolved = model !== options.model && outcome === '成功' ? `，本次使用同一模型的新 ID ${model}` : '';
      report(`AGY ACP 自动重试${signal.aborted ? '已取消' : outcome}${resolved}。`);
    }
  }
}
