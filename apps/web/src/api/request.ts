export interface ApiRequestError extends Error {
  code?: string;
  status?: number;
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
    const error = new Error(message) as ApiRequestError;
    error.status = res.status;
    if (typeof data.code === 'string') error.code = data.code;
    throw error;
  }
  return data as T;
}

async function getServerInstance(): Promise<string | undefined> {
  const health = await requestJson<{ ok: boolean; name: string; instanceId?: string }>('/api/health', {
    cache: 'no-store',
    signal: AbortSignal.timeout(2500),
  });
  return health.ok && health.name === 'l2y-server' ? health.instanceId : undefined;
}

export async function restartServer(): Promise<void> {
  const previous = await getServerInstance();
  if (!previous) throw new Error('当前后端不支持网页重启，请先在终端重新启动一次。');

  const result = await requestJson<{ restarting: boolean }>('/api/server/restart', {
    method: 'POST',
    headers: { 'x-l2y-instance': previous },
    signal: AbortSignal.timeout(5000),
  });
  if (!result.restarting) throw new Error('后端未确认重启请求，请检查服务日志。');

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const current = await getServerInstance().catch(() => undefined);
    if (current && current !== previous) return;
  }
  throw new Error('尚未检测到新的后端实例，请检查服务日志，必要时在终端重新启动。');
}
