import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { firstString, object, type JsonObject } from '../process.js';

export class RpcError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly reason: string,
    readonly method: string,
    readonly configId?: string,
    readonly data?: unknown,
  ) {
    super(`ACP RPC error ${code}: ${reason}`);
  }
}

export class AcpConnectionError extends Error {}

export interface PendingCall {
  method: string;
  configId?: string;
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export type RpcId = number | string;

export interface AcpRpcTransportHost {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending: Map<number, PendingCall>;
  nextId: number;
  getClosing: () => Promise<void> | undefined;
  getSessionId: () => string;
  onRawMessage?: (
    message: JsonObject,
    meta: { sessionId?: string; method?: string; sessionUpdate?: string },
  ) => void;
  onPermissionRequest: (id: RpcId, params: JsonObject) => void;
  onSessionUpdate: (update: JsonObject) => void;
  onPromptResult: (result: JsonObject) => void | Promise<void>;
  onFatalError: (error: Error) => void;
}

export function sendAcpMessage(
  child: ChildProcessWithoutNullStreams,
  closing: Promise<void> | undefined,
  message: JsonObject,
): void {
  if (!closing && child.stdin.writable) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
}

export function callAcpMethod(
  host: AcpRpcTransportHost,
  method: string,
  params: JsonObject,
): Promise<JsonObject> {
  if (host.getClosing() || !host.child.stdin.writable) {
    throw new AcpConnectionError('ACP connection closed');
  }
  const id = host.nextId++;
  return new Promise((resolve, reject) => {
    const timer = method === 'session/prompt' ? undefined : setTimeout(() => {
      host.pending.delete(id);
      reject(new AcpConnectionError(`ACP ${method} timed out`));
    }, 35_000);
    host.pending.set(id, { method, configId: firstString(params.configId), resolve, reject, timer });
    sendAcpMessage(host.child, host.getClosing(), { id, method, params });
  });
}

export function dispatchAcpMessage(host: AcpRpcTransportHost, message: JsonObject): void {
  if (host.getClosing() || message.jsonrpc !== '2.0') return;
  const { id, method } = message;
  const params = object(message.params);
  const methodName = typeof method === 'string' ? method : undefined;
  const sessionUpdate = methodName === 'session/update'
    ? firstString(object(params.update).sessionUpdate) || undefined
    : undefined;
  const currentSessionId = host.getSessionId();
  const sid = currentSessionId
    || firstString(params.sessionId, object(message.result).sessionId)
    || undefined;
  try {
    host.onRawMessage?.(message, {
      sessionId: sid,
      method: methodName,
      sessionUpdate,
    });
  } catch {
    // Raw ACP persistence must never interrupt live streaming.
  }
  if (typeof method === 'string') {
    if (typeof id === 'string' || typeof id === 'number') {
      if (method === 'session/request_permission') {
        // Keep dispatching other RPCs while the browser waits for a decision.
        host.onPermissionRequest(id, params);
      } else {
        sendAcpMessage(host.child, host.getClosing(), {
          id,
          error: { code: -32601, message: 'Method not found' },
        });
      }
    } else if (
      method === 'session/update' &&
      ((sessionUpdate === 'available_commands_update' &&
        (!currentSessionId || !params.sessionId || currentSessionId === params.sessionId)) ||
        (currentSessionId && (!params.sessionId || currentSessionId === params.sessionId)))
    ) {
      host.onSessionUpdate(object(params.update));
    }
    return;
  }

  if (typeof id !== 'number') return;
  const call = host.pending.get(id);
  if (!call) return;
  clearTimeout(call.timer);
  host.pending.delete(id);
  if (message.error) {
    const { code, message: reason, data } = object(message.error);
    call.reject(new RpcError(
      typeof code === 'number' ? code : undefined,
      firstString(reason) || 'Unknown error',
      call.method,
      call.configId,
      data,
    ));
  } else if ('result' in message) {
    const result = object(message.result);
    if (call.method === 'session/prompt') {
      try {
        const settled = host.onPromptResult(result);
        if (settled && typeof (settled as Promise<void>).then === 'function') {
          void settled.then(
            () => call.resolve(result),
            (error) => {
              const failure = error instanceof Error ? error : new Error(String(error));
              host.onFatalError(failure);
              call.reject(failure);
            },
          );
          return;
        }
      } catch (error) {
        // This call is no longer pending. A local failure is fatal even before steer acknowledgement.
        const failure = error instanceof Error ? error : new Error(String(error));
        host.onFatalError(failure);
        call.reject(failure);
        return;
      }
    }
    call.resolve(result);
  } else {
    call.reject(new Error('Invalid ACP response'));
  }
}

export function rejectAllPendingAcpCalls(pending: Map<number, PendingCall>, error: Error): void {
  for (const call of pending.values()) {
    clearTimeout(call.timer);
    call.reject(error);
  }
  pending.clear();
}
