import crypto from 'node:crypto';

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_DEDUPE_ENTRIES = 512;

export function oneBotObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

export function oneBotStringId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

export function redactSecret(text, secret) {
  const raw = String(text ?? '');
  if (!secret || !raw) return raw;
  return raw.split(secret).join('***');
}

function safeTokenEqual(expected, actual) {
  if (!expected) return true;
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractIncomingToken(req) {
  const auth = req.headers?.['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    return url.searchParams.get('access_token') || '';
  } catch {
    return '';
  }
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
    .join(',')}}`;
}

function eventDigest(event) {
  return crypto.createHash('sha256').update(stableJson(event)).digest('hex');
}

export class OneBotActionError extends Error {
  constructor(message, kind, submitted, retcode, action) {
    super(message);
    this.name = 'OneBotActionError';
    this.kind = kind;
    this.submitted = submitted;
    this.retcode = retcode;
    this.action = action;
  }
}

function classifyFailure(payload, action, secret) {
  const retcode =
    typeof payload?.retcode === 'number' && Number.isSafeInteger(payload.retcode)
      ? payload.retcode
      : undefined;
  const wording = [payload?.message, payload?.wording]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  const normalized = wording.toLowerCase();
  const unsupported =
    retcode === 1404
    || retcode === 404
    || /unsupported|not support|unknown action|不支持|未实现/u.test(normalized);
  const kind = unsupported
    ? 'unsupported'
    : retcode === 1401 || /token|auth|unauthor/u.test(normalized)
      ? 'authentication'
      : retcode === 1400
        ? 'invalid'
        : retcode === 1408 || /rate|频率|限流/u.test(normalized)
          ? 'rate-limited'
          : retcode !== undefined && retcode >= 1000 && retcode < 2000
            ? 'permanent'
            : 'transient';
  return new OneBotActionError(
    redactSecret(wording || `OneBot 动作 "${action}" 被协议端拒绝。`, secret),
    kind,
    true,
    retcode,
    action,
  );
}

/**
 * Dual-mode (forward_ws + reverse_ws) OneBot v11 WebSocket transport featuring:
 * - ping/pong dead-socket heartbeat (.unref()'d)
 * - get_login_info + get_version_info handshake
 * - echo correlation with typed errors and secret redaction
 * - cached optional-capability probing (callOptional)
 * - serialized event queue with digest deduplication
 */
export class OneBotTransport {
  constructor(options) {
    this.ctx = options.ctx;
    this.mode = options.mode === 'forward_ws' ? 'forward_ws' : 'reverse_ws';
    this.wsUrl = options.wsUrl;
    this.accessToken = options.accessToken || '';
    this.onEvent = options.onEvent;
    this.onStateChange = options.onStateChange;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.reconnectDelaysMs = options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;

    this.socket = null;
    this.generation = 0;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.disposed = false;
    this.unregisterReverse = null;
    this.pending = new Map();
    this.optionalCapabilities = new Map();
    this.seenDigests = new Set();
    this.digestOrder = [];
    this.eventQueue = Promise.resolve();
    this.handshakePromise = Promise.resolve();
    this.selfId = '';
    this.nickname = '';
    this.implementation = null;
  }

  get connected() {
    return Boolean(this.socket && this.socket.readyState === 1);
  }

  getOptionalCapabilities() {
    return Object.fromEntries(this.optionalCapabilities);
  }

  start() {
    this.disposed = false;
    if (this.mode === 'reverse_ws') {
      this.unregisterReverse = this.ctx.ws.registerPath('/', (socket, req) => {
        const token = extractIncomingToken(req);
        if (!safeTokenEqual(this.accessToken, token)) {
          this.ctx.log.warn('拒绝未经授权的反向 WS 连接（Access Token 不匹配）');
          socket.close(4401, 'Unauthorized');
          return;
        }
        const headerSelfId = req.headers?.['x-self-id'];
        const initialSelfId = typeof headerSelfId === 'string' ? headerSelfId.trim() : '';
        this.ctx.log.info(`已接受 OneBot 反向 WS 连接${initialSelfId ? ` (self_id=${initialSelfId})` : ''}`);
        this._attachSocket(socket, initialSelfId);
        // Kick off login/version handshake asynchronously; falls back to header/event self_id.
        this.handshakePromise = this._runHandshake(this.generation, socket);
      });
      this.ctx.log.info('OneBot v11 反向 WS 已就绪：/ws/plugins/onebot-v11');
      this._notify();
    } else {
      this._connectForward();
    }
  }

  async stop() {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.unregisterReverse) {
      this.unregisterReverse();
      this.unregisterReverse = null;
    }
    this._rejectPending('OneBot 连接已停止。');
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState !== 3) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        socket.once('close', done);
        try {
          socket.close(1000, 'Plugin stopped');
        } catch {
          done();
        }
      });
    }
    await this.handshakePromise.catch(() => {});
    await this.eventQueue.catch(() => {});
    this._notify();
  }

  call(action, params = {}, options = {}) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) {
      return Promise.reject(
        new OneBotActionError('OneBot WebSocket 尚未连接。', 'transient', false, undefined, action),
      );
    }
    const echo = `l2y-ob:${crypto.randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(
          new OneBotActionError(
            `等待 OneBot 动作 "${action}" 回执超时。`,
            'unknown',
            true,
            undefined,
            action,
          ),
        );
      }, options.timeoutMs ?? this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(echo, { action, resolve, reject, timer });
      socket.send(JSON.stringify({ action, params, echo }), (err) => {
        if (!err) return;
        const entry = this.pending.get(echo);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(echo);
        reject(
          new OneBotActionError(
            `发送 OneBot 动作 "${action}" 失败。`,
            'transient',
            false,
            undefined,
            action,
          ),
        );
      });
    });
  }

  async callOptional(action, params = {}, options = {}) {
    if (this.optionalCapabilities.get(action) === 'unsupported') {
      throw new OneBotActionError(`协议端不支持 "${action}"。`, 'unsupported', false, undefined, action);
    }
    try {
      const result = await this.call(action, params, options);
      this.optionalCapabilities.set(action, 'available');
      this._notify();
      return result;
    } catch (err) {
      if (err instanceof OneBotActionError && err.kind === 'unsupported') {
        this.optionalCapabilities.set(action, 'unsupported');
        this._notify();
      }
      throw err;
    }
  }

  _connectForward() {
    if (this.disposed) return;
    const headers = this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : undefined;
    this.ctx.log.info(`正在连接 OneBot 正向 WS：${this.wsUrl}`);
    const socket = this.ctx.ws.connect(this.wsUrl, {
      ...(headers ? { headers } : {}),
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    this._attachSocket(socket, '');
    socket.once('open', () => {
      this.ctx.log.info('已连接 OneBot 正向 WS');
      this.handshakePromise = this._runHandshake(this.generation, socket);
      this._notify();
    });
  }

  _attachSocket(socket, initialSelfId) {
    if (this.socket && this.socket !== socket) {
      try {
        this.socket.close(1000, 'Replaced by new connection');
      } catch {
        // Ignore teardown errors
      }
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.socket = socket;
    const gen = ++this.generation;
    if (initialSelfId) this.selfId = String(initialSelfId);
    this.reconnectAttempt = 0;

    let heard = true;
    const startHeartbeat = () => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (this.disposed || this.socket !== socket) return;
        if (!heard) {
          this.ctx.log.warn('OneBot 心跳超时，主动断开重连');
          socket.terminate();
          return;
        }
        heard = false;
        try {
          socket.ping();
        } catch {
          // close handles reconnect
        }
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    };
    if (socket.readyState === 1) startHeartbeat();
    else socket.once('open', startHeartbeat);

    socket.on('pong', () => {
      heard = true;
    });

    socket.on('message', (data, isBinary) => {
      heard = true;
      if (gen !== this.generation || this.disposed) return;
      if (isBinary) {
        this.ctx.log.warn('忽略 OneBot 二进制帧（仅接受 JSON 文本）');
        return;
      }
      let payload;
      try {
        payload = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      const obj = oneBotObject(payload);
      if (!obj) return;

      const echo = typeof obj.echo === 'string' ? obj.echo : undefined;
      if (echo && this.pending.has(echo)) {
        const entry = this.pending.get(echo);
        this.pending.delete(echo);
        clearTimeout(entry.timer);
        const status = obj.status;
        const retcode = obj.retcode;
        if ((status === 'ok' || status === undefined) && (retcode === 0 || retcode === undefined)) {
          entry.resolve(obj.data);
        } else {
          entry.reject(classifyFailure(obj, entry.action, this.accessToken));
        }
        return;
      }

      if (obj.self_id !== undefined && obj.self_id !== null) {
        const nextSelfId = oneBotStringId(obj.self_id);
        if (nextSelfId && nextSelfId !== this.selfId) {
          this.selfId = nextSelfId;
          this._notify();
        }
      }

      if (obj.post_type === 'message_sent') return;
      if (this._isDuplicate(obj)) return;

      this.eventQueue = this.eventQueue
        .then(async () => {
          if (this.disposed) return;
          await this.onEvent(obj);
        })
        .catch((err) => {
          if (!this.disposed) {
            this.ctx.log.error(`OneBot 事件处理异常：${err instanceof Error ? err.message : String(err)}`, err);
          }
        });
    });

    socket.on('error', (err) => {
      if (!this.disposed) {
        this.ctx.log.warn(`OneBot WebSocket 错误：${redactSecret(err.message, this.accessToken)}`);
      }
    });

    socket.on('close', () => {
      if (gen !== this.generation || this.socket !== socket) return;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.socket = null;
      this._rejectPending('OneBot WebSocket 在回执前断开。');
      this._notify();
      if (this.mode === 'forward_ws' && !this.disposed) {
        this._scheduleReconnect();
      }
    });

    this._notify();
  }

  async _runHandshake(gen, socket) {
    const alive = () => !this.disposed && gen === this.generation && this.socket === socket;
    try {
      const login = oneBotObject(await this.call('get_login_info', {}, { timeoutMs: 5000 }));
      if (!alive()) return;
      const loginId = oneBotStringId(login?.user_id);
      if (loginId) this.selfId = loginId;
      if (typeof login?.nickname === 'string' && login.nickname.trim()) {
        this.nickname = login.nickname.trim().slice(0, 120);
      }
    } catch (err) {
      if (!alive()) return;
      this.ctx.log.warn(
        `get_login_info 握手跳过：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const ver = oneBotObject(await this.callOptional('get_version_info', {}, { timeoutMs: 5000 }));
      if (!alive()) return;
      if (ver) {
        this.implementation = {
          ...(typeof ver.app_name === 'string' ? { name: ver.app_name } : {}),
          ...(typeof ver.app_version === 'string' ? { version: ver.app_version } : {}),
          ...(typeof ver.protocol_version === 'string' ? { protocolVersion: ver.protocol_version } : {}),
        };
      }
    } catch {
      // Optional; ignore if endpoint doesn't implement get_version_info.
    }
    if (alive()) this._notify();
  }

  _isDuplicate(event) {
    // Only deduplicate message & notice events (meta_event heartbeats may repeat).
    if (event.post_type !== 'message' && event.post_type !== 'notice') return false;
    const digest = eventDigest(event);
    if (this.seenDigests.has(digest)) return true;
    this.seenDigests.add(digest);
    this.digestOrder.push(digest);
    if (this.digestOrder.length > MAX_DEDUPE_ENTRIES) {
      const oldest = this.digestOrder.shift();
      if (oldest) this.seenDigests.delete(oldest);
    }
    return false;
  }

  _scheduleReconnect() {
    if (this.disposed || this.reconnectTimer) return;
    const idx = Math.min(this.reconnectAttempt, this.reconnectDelaysMs.length - 1);
    const delayMs = this.reconnectDelaysMs[idx] ?? 30_000;
    this.reconnectAttempt += 1;
    this.ctx.log.info(`将在 ${Math.round(delayMs / 1000)}s 后重连正向 WS：${this.wsUrl}`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) this._connectForward();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  _rejectPending(reason) {
    for (const [echo, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new OneBotActionError(reason, 'unknown', true, undefined, entry.action));
      this.pending.delete(echo);
    }
  }

  _notify() {
    this.onStateChange?.();
  }
}
