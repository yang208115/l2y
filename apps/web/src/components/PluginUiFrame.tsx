import { useEffect, useMemo, useRef } from 'react';
import type {
  InstalledPlugin,
  Persona,
  PluginIngressStatus,
  UpdatePluginIngressInput,
  UpdatePluginRuntimeInput,
} from '@l2y/shared';
import {
  callPluginConsoleApi,
  checkPluginRuntimeResult,
  clearAllPluginSessions,
  clearPluginSession,
  getPluginRuntimeLogs,
  getPluginSessionMessages,
  listPluginSessions,
  restartPluginRuntime,
  updatePluginIngress,
  updatePluginRuntime,
} from '../api/client.js';

interface PluginUiFrameProps {
  plugin: InstalledPlugin;
  ingress: PluginIngressStatus | null;
  personas: Persona[];
  dark: boolean;
  onPluginChanged: (next: InstalledPlugin) => void;
  onIngressChanged: (next: PluginIngressStatus) => void;
}

interface OriginLike {
  isSameOrigin(other: OriginLike): boolean;
}

interface OriginCtor {
  new (): OriginLike;
  from(value: unknown): OriginLike;
}

function getOriginCtor(): OriginCtor | null {
  const candidate = (globalThis as { Origin?: unknown }).Origin;
  if (typeof candidate === 'function' && 'from' in candidate) {
    return candidate as OriginCtor;
  }
  return null;
}

/**
 * Mounts a plugin's self-contained WebUI inside a restricted sandbox iframe and
 * bridges host/console RPC strictly over a dedicated MessageChannel port.
 */
export function PluginUiFrame({
  plugin,
  ingress,
  personas,
  dark,
  onPluginChanged,
  onIngressChanged,
}: PluginUiFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const latestRef = useRef({
    plugin,
    ingress,
    personas,
    dark,
    onPluginChanged,
    onIngressChanged,
  });
  latestRef.current = { plugin, ingress, personas, dark, onPluginChanged, onIngressChanged };

  const initialThemeRef = useRef<'light' | 'dark'>(dark ? 'dark' : 'light');
  const iframeSrc = useMemo(() => {
    const base = plugin.runtimeState?.uiEntryUrl ?? '';
    if (!base) return '';
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}theme=${initialThemeRef.current}`;
  }, [plugin.runtimeState?.uiEntryUrl]);

  useEffect(() => {
    const OriginApi = getOriginCtor();
    let pinnedOrigin: OriginLike | null = OriginApi ? new OriginApi() : null;
    let isPinned = false;
    let activePort: MessagePort | null = null;

    const handleRpc = async (method: string, rawParams: unknown): Promise<unknown> => {
      const currentPluginId = latestRef.current.plugin.id;
      const params =
        rawParams && typeof rawParams === 'object' ? (rawParams as Record<string, unknown>) : {};

      switch (method) {
        case 'getState':
          return {
            plugin: latestRef.current.plugin,
            ingress: latestRef.current.ingress,
            personas: latestRef.current.personas.map((p) => ({
              id: p.id,
              name: p.name,
              model: p.model,
            })),
          };
        case 'getLogs':
          return getPluginRuntimeLogs(currentPluginId);
        case 'getSessions':
          return { sessions: await listPluginSessions(currentPluginId) };
        case 'getSessionMessages':
          return {
            sessionKey: String(params.sessionKey ?? ''),
            messages: await getPluginSessionMessages(
              currentPluginId,
              String(params.sessionKey ?? ''),
            ),
          };
        case 'clearSession':
          await clearPluginSession(currentPluginId, String(params.sessionKey ?? ''));
          return { ok: true };
        case 'clearAllSessions':
          await clearAllPluginSessions(currentPluginId);
          return { ok: true };
        case 'updateRuntime': {
          const updated = await updatePluginRuntime(
            currentPluginId,
            params as UpdatePluginRuntimeInput,
          );
          latestRef.current.onPluginChanged(updated);
          checkPluginRuntimeResult(updated);
          return updated;
        }
        case 'restartRuntime': {
          const updated = await restartPluginRuntime(currentPluginId);
          latestRef.current.onPluginChanged(updated);
          checkPluginRuntimeResult(updated);
          return updated;
        }
        case 'updateIngress': {
          const updated = await updatePluginIngress(params as UpdatePluginIngressInput);
          latestRef.current.onIngressChanged(updated);
          return updated;
        }
        case 'consoleFetch':
          return callPluginConsoleApi(currentPluginId, String(params.path ?? ''), {
            method: typeof params.method === 'string' ? params.method : 'GET',
            body: params.body,
          });
        default:
          throw new Error(`不支持的宿主 RPC 方法：${method}`);
      }
    };

    const onWindowMessage = (event: MessageEvent) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;
      const data = event.data as { type?: unknown } | null;
      if (!data || data.type !== 'l2y:ui:hello') return;

      if (OriginApi) {
        try {
          const senderOrigin = OriginApi.from(event);
          if (!isPinned) {
            pinnedOrigin = senderOrigin;
            isPinned = true;
          } else if (pinnedOrigin && !senderOrigin.isSameOrigin(pinnedOrigin)) {
            return;
          }
        } catch {
          return;
        }
      }

      if (activePort) {
        activePort.close();
        activePort = null;
        portRef.current = null;
      }

      const channel = new MessageChannel();
      activePort = channel.port1;
      portRef.current = channel.port1;

      channel.port1.onmessage = (portEvent: MessageEvent) => {
        const msg = portEvent.data as {
          type?: unknown;
          id?: unknown;
          method?: unknown;
          params?: unknown;
        } | null;
        if (!msg || msg.type !== 'l2y:rpc' || typeof msg.id !== 'number' || typeof msg.method !== 'string') {
          return;
        }
        const reqId = msg.id;
        void handleRpc(msg.method, msg.params)
          .then((result) => {
            activePort?.postMessage({ type: 'l2y:rpc:res', id: reqId, ok: true, result });
          })
          .catch((err) => {
            activePort?.postMessage({
              type: 'l2y:rpc:res',
              id: reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      };
      channel.port1.start();

      // Sandboxed iframes have an opaque origin ("null"), so targetOrigin must be '*';
      // subsequent RPC traffic travels exclusively over the transferred MessageChannel port.
      targetWindow.postMessage(
        {
          type: 'l2y:host:init',
          pluginId: latestRef.current.plugin.id,
          theme: latestRef.current.dark ? 'dark' : 'light',
        },
        '*',
        [channel.port2],
      );
    };

    window.addEventListener('message', onWindowMessage);
    return () => {
      window.removeEventListener('message', onWindowMessage);
      if (activePort) {
        activePort.close();
        activePort = null;
      }
      portRef.current = null;
    };
  }, [plugin.id, iframeSrc]);

  useEffect(() => {
    portRef.current?.postMessage({
      type: 'l2y:theme',
      theme: dark ? 'dark' : 'light',
    });
  }, [dark]);

  useEffect(() => {
    portRef.current?.postMessage({
      type: 'l2y:host_state',
      plugin,
      ingress,
      personas: personas.map((p) => ({
        id: p.id,
        name: p.name,
        model: p.model,
      })),
    });
  }, [plugin, ingress, personas]);

  if (!iframeSrc) return null;

  return (
    <iframe
      ref={iframeRef}
      key={`${plugin.id}:${plugin.digest}`}
      sandbox="allow-scripts allow-forms"
      src={iframeSrc}
      title={plugin.runtime?.ui?.title || `${plugin.name} 控制台`}
      className="block size-full border-0 bg-canvas"
      referrerPolicy="no-referrer"
    />
  );
}
