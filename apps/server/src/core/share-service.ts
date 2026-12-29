import type {
  Artifact,
  ChatMessage,
  Room,
  RoomShare,
  RoomShareGuest,
  RoomShareGuestKind,
  SettingValueSource,
  ShareSettingsStatus,
} from '@l2y/shared';
import { MAX_SHARE_MESSAGE_CHARS } from '@l2y/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { MAX_MESSAGE_PAGE_SIZE, type Repositories, type SettingsRepo } from '../db/repos.js';
import { isLoopbackHost } from '../siwc/constants.js';
import type { ArtifactStore } from './artifacts.js';
import type { RoomEventBus } from './events.js';
import type { RoomHub } from './hub.js';
import { resolvePersonalCapabilities } from './personal-capabilities.js';
import { isTrustedProxyHost } from './trusted-origins.js';

export const SETTING_KEY_SHARE_PUBLIC_BASE_URL = 'sharePublicBaseUrl';
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_UPLOADS = 30;
const RATE_LIMIT_MESSAGES = 60;
const RATE_LIMIT_JOINS = 20;
const MAX_WAIT_SECONDS = 50;

const WRONG_FILE_FIELDS = new Set([
  'file',
  'fileid',
  'file_id',
  'fileids',
  'file_ids',
  'filesid',
  'files_id',
  'attachment',
  'attachments',
  'attachmentid',
  'attachment_id',
  'attachmentids',
  'attachment_ids',
]);

export function resolveSharePublicBaseUrl(settings: SettingsRepo): {
  url: string;
  source: SettingValueSource;
} {
  const localRaw = settings.get(SETTING_KEY_SHARE_PUBLIC_BASE_URL)?.trim();
  if (localRaw) {
    return { url: localRaw.replace(/\/+$/, ''), source: 'local' };
  }
  const envRaw = process.env.L2Y_SHARE_PUBLIC_URL?.trim();
  if (envRaw) {
    return { url: envRaw.replace(/\/+$/, ''), source: 'env' };
  }
  return { url: '', source: 'none' };
}

export function getShareSettingsStatus(settings: SettingsRepo): ShareSettingsStatus {
  const resolved = resolveSharePublicBaseUrl(settings);
  return {
    sharePublicBaseUrl: resolved.url,
    sharePublicBaseUrlSource: resolved.source,
  };
}

export function validateSharePublicBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('分享公网地址格式无效，请输入完整的 http:// 或 https:// 域名');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('分享公网地址仅支持 http:// 或 https://');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('分享公网地址不能包含查询参数或锚点');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function extractHostOnly(headerVal: string | undefined): string {
  if (!headerVal) return '';
  const first = headerVal.split(',')[0]?.trim().toLowerCase() ?? '';
  if (!first) return '';
  if (first.startsWith('[')) {
    const endIdx = first.indexOf(']');
    return endIdx > 0 ? first.slice(1, endIdx) : first;
  }
  const lastColon = first.lastIndexOf(':');
  if (lastColon > 0 && first.indexOf(':') === lastColon) {
    return first.slice(0, lastColon);
  }
  return first;
}

export function createShareBoundaryMiddleware(settings: SettingsRepo): MiddlewareHandler {
  return async (c: Context, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/s' || reqPath.startsWith('/s/')) {
      return next();
    }

    const hostHeader = c.req.header('host');
    const fwdHostHeader = c.req.header('x-forwarded-host');
    const hostOnly = extractHostOnly(hostHeader);
    const fwdHostOnly = extractHostOnly(fwdHostHeader);

    const { url: shareBaseUrl } = resolveSharePublicBaseUrl(settings);
    if (shareBaseUrl) {
      try {
        const shareHost = extractHostOnly(new URL(shareBaseUrl).host);
        if (
          shareHost
          && !isLoopbackHost(shareHost)
          && (hostOnly === shareHost || fwdHostOnly === shareHost)
        ) {
          return c.json({ error: 'Not found' }, 404);
        }
      } catch {
        // Ignore invalid persisted URL
      }
    }

    const hasProxyHeader = Boolean(
      fwdHostHeader
      || c.req.header('x-forwarded-for')
      || c.req.header('cf-connecting-ip'),
    );
    const effectiveRawHost =
      (fwdHostHeader?.split(',')[0]?.trim()) || (hostHeader?.split(',')[0]?.trim()) || '';
    const effectiveProto = c.req.header('x-forwarded-proto');
    const effectiveHost = fwdHostOnly || hostOnly;
    if (
      hasProxyHeader
      && effectiveHost
      && !isLoopbackHost(effectiveHost)
      && !isTrustedProxyHost(effectiveRawHost, effectiveProto)
    ) {
      return c.json({ error: 'External reverse proxy may only access /s/* routes.' }, 403);
    }

    return next();
  };
}

class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  allow(key: string, maxRequests: number, now = Date.now()): boolean {
    const cutoff = now - RATE_WINDOW_MS;
    const prev = this.buckets.get(key);
    const kept = prev ? prev.filter((ts) => ts > cutoff) : [];
    if (kept.length >= maxRequests) {
      this.buckets.set(key, kept);
      return false;
    }
    kept.push(now);
    this.buckets.set(key, kept);
    if (this.buckets.size > 1024) {
      for (const [bucketKey, list] of this.buckets) {
        if (list.every((ts) => ts <= cutoff)) {
          this.buckets.delete(bucketKey);
        }
      }
    }
    return true;
  }
}

export class ShareHttpError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 422 | 429,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ResolvedShareAccess {
  share: RoomShare;
  room: Room;
  guest?: RoomShareGuest;
  isGuestToken: boolean;
}

export function wrongShareFileField(raw: Record<string, unknown>): string | undefined {
  const found = Object.keys(raw).filter((k) => WRONG_FILE_FIELDS.has(k.toLowerCase())).sort();
  return found[0];
}

export function isValidGuestName(name: string): string | undefined {
  const clean = name.trim().replace(/^@+/, '');
  const len = Array.from(clean).length;
  if (len < 2 || len > 24) {
    return '名字长度需在 2～24 个字符之间';
  }
  if (!/^[\p{L}\p{N}_\- ]+$/u.test(clean) || /\s{2,}/.test(clean)) {
    return '名字只能包含中文、字母、数字、单个空格、- 和 _';
  }
  return undefined;
}

export function buildGuestDisplaySenderName(guest: RoomShareGuest): string {
  const metaParts: string[] = [];
  if (guest.model) metaParts.push(guest.model);
  else if (guest.tool) metaParts.push(guest.tool);
  return metaParts.length > 0
    ? `${guest.name} · ${metaParts.join(' / ')}`.slice(0, 64)
    : guest.name.slice(0, 64);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function safeDownloadName(name: string): string {
  return name.replace(/[/\\ "'\r\n\0\t]/g, '_') || 'file';
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsName(content: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const pattern = new RegExp(
    `(?:^|[\\s([{"'“‘，,。；;：:!?！？])@${escapeRegExp(trimmed)}(?=$|[\\s)\\]}"'”’，,。；;：:!?！？])`,
    'i',
  );
  return pattern.test(content);
}

export interface WaitMessagesResult {
  status: 'new' | 'empty' | 'timeout' | 'paused' | 'ended';
  messages: ChatMessage[];
  cursor: number;
  hasMore: boolean;
  shareStatus: RoomShare['status'];
  wakePaused: boolean;
}

export class ShareService {
  private readonly rateLimiter = new SlidingWindowRateLimiter();

  constructor(
    public readonly repos: Repositories,
    public readonly bus: RoomEventBus,
    public readonly hub: RoomHub,
    public readonly artifacts: ArtifactStore,
  ) {}

  resolvePublicBaseUrl(req?: Request): { baseUrl: string; isLocalOnly: boolean } {
    const configured = resolveSharePublicBaseUrl(this.repos.settings).url;
    if (configured) {
      let local = false;
      try {
        local = isLoopbackHost(extractHostOnly(new URL(configured).host));
      } catch {
        local = false;
      }
      return { baseUrl: configured, isLocalOnly: local };
    }
    if (req) {
      const fwdProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
      const fwdHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
      const url = new URL(req.url);
      const proto = fwdProto === 'https' || fwdProto === 'http' ? fwdProto : url.protocol.replace(':', '');
      const host = fwdHost || req.headers.get('host') || url.host;
      return {
        baseUrl: `${proto}://${host}`.replace(/\/+$/, ''),
        isLocalOnly: isLoopbackHost(extractHostOnly(host)),
      };
    }
    return { baseUrl: 'http://127.0.0.1:4321', isLocalOnly: true };
  }

  buildCopyForAiText(baseUrl: string, share: RoomShare): string {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const agentUrl = `${cleanBase}/s/${share.token}/agent`;
    return [
      `你是我的外部协作者，加入 l2y 房间「${share.title}」一起协作。`,
      agentUrl,
      '打开这个链接阅读接入说明并起名加入；完成后可通过接口上传文件或 @ 房间内的本地 Agent。',
    ].join('\n');
  }

  resolveAccess(token: string, options?: { requireActive?: boolean; requireGuest?: boolean; requireCollaborate?: boolean }): ResolvedShareAccess {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new ShareHttpError(404, 'error', '分享链接不存在');
    }

    let share: RoomShare | undefined;
    let guest: RoomShareGuest | undefined;
    let isGuestToken = false;

    if (trimmed.startsWith('l2yg_')) {
      const found = this.repos.roomShares.getGuestByToken(trimmed);
      if (!found) {
        throw new ShareHttpError(404, 'error', '访客专属链接不存在');
      }
      guest = found.guest;
      share = found.share;
      isGuestToken = true;
      if (guest.status !== 'active') {
        throw new ShareHttpError(410, 'ended', '你已被移出此次协作分享');
      }
    } else {
      share = this.repos.roomShares.getByToken(trimmed);
      if (!share) {
        throw new ShareHttpError(404, 'error', '分享链接不存在');
      }
    }

    if (share.status === 'revoked') {
      throw new ShareHttpError(410, 'ended', '此分享链接已撤回');
    }
    if (share.expiresAt !== undefined && Date.now() >= share.expiresAt) {
      throw new ShareHttpError(410, 'ended', '此分享链接已过期');
    }
    if (options?.requireActive && share.status === 'paused') {
      throw new ShareHttpError(409, 'paused', '此分享链接已暂停，暂时不能发言或上传文件');
    }
    if (options?.requireCollaborate && share.permission !== 'collaborate') {
      throw new ShareHttpError(403, 'error', '当前分享链接为只读模式，不允许发言或上传');
    }
    if (options?.requireGuest && !guest) {
      throw new ShareHttpError(400, 'error', '请先调用 POST /join 起名加入，获取专属地址后再执行此操作');
    }

    const room = this.repos.rooms.getById(share.roomId);
    if (!room) {
      throw new ShareHttpError(404, 'ended', '关联房间已不存在');
    }
    return { share, room, guest, isGuestToken };
  }

  checkRateLimit(scope: 'upload' | 'message' | 'join', key: string): void {
    const limit = scope === 'upload'
      ? RATE_LIMIT_UPLOADS
      : scope === 'message'
        ? RATE_LIMIT_MESSAGES
        : RATE_LIMIT_JOINS;
    if (!this.rateLimiter.allow(`${scope}:${key}`, limit)) {
      throw new ShareHttpError(429, 'error', '请求过于频繁，请稍后再试');
    }
  }

  // Request bodies and long polls can outlive the permissions checked at the route entry.
  private currentShare(access: ResolvedShareAccess): RoomShare {
    const share = this.repos.roomShares.getAccessibleById(access.share.id, access.guest?.id);
    if (!share || share.roomId !== access.room.id) {
      throw new ShareHttpError(410, 'ended', '分享已失效或你已被移出协作');
    }
    return share;
  }

  ensureWritable(access: ResolvedShareAccess): void {
    const share = this.currentShare(access);
    if (share.status !== 'active') throw new ShareHttpError(409, 'paused', '此分享链接已暂停');
    if (share.permission !== 'collaborate') throw new ShareHttpError(403, 'error', '当前分享链接为只读模式');
  }

  join(
    access: ResolvedShareAccess,
    params: { name: string; kind?: RoomShareGuestKind; tool?: string; model?: string },
  ): { guest: RoomShareGuest; guestToken: string } {
    if (access.isGuestToken) {
      throw new ShareHttpError(400, 'error', '当前已经是专属访客链接，无需重复加入');
    }
    this.ensureWritable(access);
    this.checkRateLimit('join', access.share.id);
    const nameErr = isValidGuestName(params.name);
    if (nameErr) {
      throw new ShareHttpError(400, 'error', nameErr);
    }
    const kind: RoomShareGuestKind = params.kind === 'human' ? 'human' : 'ai';
    try {
      const created = this.repos.roomShares.addGuest(access.share.id, access.room.id, {
        name: params.name,
        kind,
        tool: params.tool,
        model: params.model,
      });
      this.bus.emit(access.room.id, { type: 'share_updated', roomId: access.room.id });
      return { guest: created.guest, guestToken: created.token };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加入失败';
      throw new ShareHttpError(409, 'error', msg);
    }
  }

  listAvailableAgents(room: Room): string[] {
    const agents: string[] = [...room.participants];
    if (room.participants.includes('personal')) {
      const defaultPersonaId = this.repos.settings.get('defaultPersonaId') ?? 'default-personal';
      const persona =
        this.repos.personas.getById(room.defaultPersonaId)
        ?? this.repos.personas.getById(defaultPersonaId)
        ?? this.repos.personas.list()[0];
      const capabilities = resolvePersonalCapabilities({
        workspacePath: room.workspacePath || undefined,
        persona,
        repos: this.repos,
        includeFilesystemSkills: false,
      });
      for (const pluginAgent of capabilities.pluginAgents) {
        if (pluginAgent.enabled && !agents.includes(pluginAgent.slug)) {
          agents.push(pluginAgent.slug);
        }
      }
    }
    return agents;
  }

  buildArtifactMap(roomId: string, messages: readonly ChatMessage[]): Map<string, Artifact> {
    const map = new Map<string, Artifact>();
    const ids = [...new Set(messages.flatMap((msg) => msg.artifactIds))];
    for (let i = 0; i < ids.length; i += 500) {
      for (const art of this.repos.artifacts.listByIds(ids.slice(i, i + 500))) {
        if (art.roomId === roomId) map.set(art.id, art);
      }
    }
    return map;
  }

  renderAgentGuide(baseUrl: string, token: string, access: ResolvedShareAccess): string {
    const { share, room, guest } = access;
    const base = `${baseUrl.replace(/\/+$/, '')}/s/${token}`;
    const agents = this.listAvailableAgents(room);
    const latestSeq = this.repos.messages.getLatestSeq(room.id);
    const activeGuests = share.guests.filter((g) => g.status === 'active');
    const recentArtifacts = this.repos.artifacts.listByRoom(room.id).slice(0, 12);

    const lines: string[] = [
      '# l2y 外部 AI 协作接入说明',
      `房间：${share.title}`,
      share.expiresAt
        ? `有效期至：${new Date(share.expiresAt).toLocaleString('zh-CN')}`
        : '有效期：撤回前长期有效',
      `权限：${share.permission === 'collaborate' ? '可发言与上传文件' : '只读'}`,
      `自动唤醒：${share.allowWakeAgents ? '允许直接 @ 房间内本地 Agent（受本机审批/安全策略保护）' : '已关闭（仅记录消息）'}`,
    ];

    if (share.status === 'paused') {
      lines.push('当前状态：分享已暂停（可查看说明与历史消息，暂不可发言或上传）。');
    } else if (share.wakePaused) {
      lines.push('当前状态：连续自动唤醒已达上限并暂停（仍可发言，需主人发言或点恢复）。');
    }

    if (guest) {
      lines.push(
        `你的身份：@${guest.name}（${guest.kind === 'ai' ? 'AI' : '访客'}${guest.model ? ` / ${guest.model}` : guest.tool ? ` / ${guest.tool}` : ''}）`,
        `当前进度：上次读到 after=${guest.readSeq}（最新 #${latestSeq}）`,
        `立刻接续：curl -s "${base}/messages?after=${guest.readSeq}"`,
      );
    } else {
      lines.push(
        `当前进度：尚未加入（最新 #${latestSeq}）。先完成第 1 步获取专属地址，再读消息。`,
      );
    }

    lines.push('', '## 可用参与者（@ 名用于点名或唤醒）');
    if (agents.length > 0) {
      lines.push(`本地 Agent：${agents.map((a) => `@${a}`).join('、')}`);
    }
    if (activeGuests.length > 0) {
      lines.push(
        `已加入协作者：${activeGuests.map((g) => `@${g.name}${g.model ? ` (${g.model})` : ''}`).join('、')}`,
      );
    }

    if (share.background) {
      lines.push('', '## 任务背景（主人填写）', share.background);
    }

    if (recentArtifacts.length > 0) {
      lines.push('', '## 房间最近产物（按需读取）');
      for (const art of recentArtifacts) {
        lines.push(`- ${art.id} ${art.title}（${art.type}，${formatByteSize(art.byteSize)}）`);
      }
      lines.push(`读取说明/文本：curl -s "${base}/artifacts/${recentArtifacts[0].id}"`);
      lines.push(`下载原文件：curl -sL "${base}/files/${recentArtifacts[0].id}" -o "${safeDownloadName(recentArtifacts[0].title)}"`);
    }

    lines.push(
      '',
      '## 调用步骤（纯文本协议，首行 L2Y-STATUS，末尾含游标与下一步）',
      `1. 起名加入（只需一次，返回专属地址；后续第 2～5 步务必改用专属地址）：`,
      `   curl -s -X POST "${base}/join" -H "Content-Type: application/json" -d '{"name":"你的名字","kind":"ai","tool":"Gemini","model":"gemini-task"}'`,
      `2. 读取消息（首次填 after=0）：`,
      `   curl -s "${base}/messages?after=${guest ? guest.readSeq : 0}"`,
      `3. 上传文件（支持 .glb / .gltf / .fbx / .obj / 图片 / 文档等，单文件上限 50 MiB）：`,
      `   curl -s -X POST "${base}/files" -F "file=@model.glb"`,
      `4. 发送消息（正文上限 ${MAX_SHARE_MESSAGE_CHARS} 字，超长请转成文件上传；附件字段名固定为 "files": ["产物ID"]；正文含 @personal / @codex / @agy 可唤醒本地 Agent）：`,
      `   curl -s -X POST "${base}/messages" -H "Content-Type: application/json" -d '{"text":"@personal 模型已上传，请导入检查","files":["<产物ID>"]}'`,
      `5. 等待回复（最长 50 秒长轮询；timeout 时用同游标续等，ended 时停止）：`,
      `   curl -s "${base}/messages?after=${guest ? guest.readSeq : latestSeq}&for=me&wait=45"`,
      '',
      '## 约定与状态码',
      '- 正文超过上限会被整条拒绝，绝不静默截断。',
      '- 不要发送密钥、令牌或本地隐私凭证。',
      '- L2Y-STATUS: new 有新消息 / timeout 本轮无新消息（继续用同一游标等）/ paused 分享暂停 / ended 分享已撤回或过期 / error 参数或权限错误。',
      '- 上传或写入结果不明时，先 GET /messages 核对，避免重复提交。',
    );

    return lines.join('\n');
  }

  private isQualifyingForGuest(
    msg: ChatMessage,
    guest: RoomShareGuest | undefined,
    guestSenderPrefix: string | undefined,
  ): boolean {
    if (!guest) return true;
    const isSelf = msg.senderType === 'external'
      && guestSenderPrefix
      && (msg.senderName === guest.name || msg.senderName.startsWith(`${guest.name} · `));
    if (isSelf) return false;
    if (mentionsName(msg.content, guest.name)) return true;
    if (
      msg.senderType === 'user'
      || msg.senderType === 'personal'
      || msg.senderType === 'codex'
      || msg.senderType === 'agy'
    ) {
      return true;
    }
    return false;
  }

  async waitForMessages(
    access: ResolvedShareAccess,
    params: { after: number; limit: number; waitSec: number; forMe: boolean; signal: AbortSignal },
  ): Promise<WaitMessagesResult> {
    const safeAfter = Math.max(0, Math.floor(params.after));
    const safeLimit = Math.max(1, Math.min(MAX_MESSAGE_PAGE_SIZE, Math.floor(params.limit || 50)));
    const safeWaitSec = Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.floor(params.waitSec || 0)));

    if (access.guest) {
      this.repos.roomShares.touchGuest(access.guest.id);
    }

    const readBatch = (): { rows: ChatMessage[]; hasMore: boolean; nextCursor: number; shareStatus: RoomShare['status']; wakePaused: boolean } => {
      const { status: shareStatus, wakePaused } = this.currentShare(access);
      const raw = this.repos.messages.listAfterSeq(access.room.id, safeAfter, safeLimit + 1);
      const hasMore = raw.length > safeLimit;
      const rows = hasMore ? raw.slice(0, safeLimit) : raw;
      const lastSeq = rows.length > 0 ? (rows[rows.length - 1].seq ?? safeAfter) : safeAfter;
      return { rows, hasMore, nextCursor: lastSeq, shareStatus, wakePaused };
    };

    const guestPrefix = access.guest?.name;
    const isHit = (batch: ReturnType<typeof readBatch>): boolean => {
      if (batch.hasMore) return true;
      if (batch.rows.length === 0) return false;
      if (!params.forMe || !access.guest) return true;
      return batch.rows.some((msg) => this.isQualifyingForGuest(msg, access.guest, guestPrefix));
    };

    let batch = readBatch();
    let waited = false;
    if (!isHit(batch) && safeWaitSec > 0 && batch.shareStatus === 'active' && !params.signal.aborted) {
      waited = true;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubscribe();
          params.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, safeWaitSec * 1000);
        const unsubscribe = this.bus.subscribe(access.room.id, (event) => {
          if (event.type === 'message_created') {
            if (!params.forMe || !access.guest || this.isQualifyingForGuest(event.message, access.guest, guestPrefix)) {
              finish();
            }
          } else if (event.type === 'share_updated') {
            const latest = this.repos.roomShares.getAccessibleById(access.share.id, access.guest?.id);
            if (latest?.status !== 'active') finish();
          }
        });
        params.signal.addEventListener('abort', finish, { once: true });
      });
      batch = readBatch();
    }

    let status: WaitMessagesResult['status'];
    if (batch.shareStatus === 'paused') status = 'paused';
    else if (batch.rows.length > 0) status = 'new';
    else if (waited) status = 'timeout';
    else status = 'empty';

    if (access.guest && batch.nextCursor > access.guest.readSeq) {
      this.repos.roomShares.updateGuestReadSeq(access.guest.id, batch.nextCursor);
    }

    return {
      status,
      messages: batch.rows,
      cursor: batch.nextCursor,
      hasMore: batch.hasMore,
      shareStatus: batch.shareStatus,
      wakePaused: batch.wakePaused,
    };
  }

  formatPlainMessages(baseUrl: string, token: string, access: ResolvedShareAccess, res: WaitMessagesResult): string {
    const base = `${baseUrl.replace(/\/+$/, '')}/s/${token}`;
    const artifacts = this.buildArtifactMap(access.room.id, res.messages);
    const lines: string[] = [`L2Y-STATUS: ${res.status}`];

    for (const msg of res.messages) {
      const seq = msg.seq ?? 0;
      const at = formatClock(msg.createdAt);
      const who = msg.senderType === 'user'
        ? '主人'
        : msg.senderType === 'system'
          ? '系统'
          : msg.senderType === 'external'
            ? `@${msg.senderName}（外部）`
            : `${msg.senderName}（${msg.senderType}）`;
      const target = msg.targetAgent ? ` -> @${msg.targetAgent}` : '';
      const body = msg.content.replaceAll('\n', '\n    ');
      lines.push(`#${seq} ${at} ${who}${target}：${body}`);
      for (const artId of msg.artifactIds) {
        const art = artifacts.get(artId);
        if (!art) continue;
        lines.push(
          `    附件 ${art.title}（ID ${art.id}，${formatByteSize(art.byteSize)}）：curl -sL "${base}/files/${art.id}" -o "${safeDownloadName(art.title)}"`,
        );
      }
    }

    if (res.hasMore) {
      lines.push(`（本次返回 ${res.messages.length} 条，后面还有更多消息，请用 after=${res.cursor} 继续读取）`);
    }
    lines.push(`游标：after=${res.cursor}`);

    if (res.status === 'ended') {
      lines.push('分享已撤回或已过期，请停止等待。');
    } else if (res.status === 'paused') {
      lines.push('分享已暂停，请等待主人恢复。');
    } else if (res.hasMore) {
      lines.push(`下一步：继续读取 curl -s "${base}/messages?after=${res.cursor}"`);
    } else if (res.status === 'timeout') {
      lines.push(`本轮等待无新消息。\n下一步：继续等待 curl -s "${base}/messages?after=${res.cursor}&for=me&wait=45"`);
    } else {
      lines.push(`下一步：如需回复或上传后通知本地 Agent 请 POST ${base}/messages，否则继续等待 curl -s "${base}/messages?after=${res.cursor}&for=me&wait=45"`);
    }

    return lines.join('\n');
  }

  postMessage(
    access: ResolvedShareAccess,
    params: { text: string; files?: string[] },
  ): {
    message: ChatMessage;
    wakeStatus: 'none' | 'dispatched' | 'queued' | 'paused_limit' | 'disabled';
    targetAgent?: string;
    attachedArtifacts: Artifact[];
  } {
    if (!access.guest) {
      throw new ShareHttpError(400, 'error', '请先调用 POST /join 起名加入，获取专属地址后再发言');
    }
    this.ensureWritable(access);
    this.checkRateLimit('message', access.guest.id);

    const text = params.text.trim();
    const rawFiles = Array.isArray(params.files) ? params.files : [];
    const fileIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawFiles) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new ShareHttpError(400, 'error', '附件 ID 不能为空，请传入有效的 files 字符串数组');
      }
      const id = rawId.trim();
      if (!seen.has(id)) {
        seen.add(id);
        fileIds.push(id);
      }
    }

    if (!text && fileIds.length === 0) {
      throw new ShareHttpError(400, 'error', '消息正文或附件至少需要一项');
    }
    if (Array.from(text).length > MAX_SHARE_MESSAGE_CHARS) {
      throw new ShareHttpError(
        422,
        'error',
        `消息正文共 ${Array.from(text).length} 字，超过上限 ${MAX_SHARE_MESSAGE_CHARS} 字，未发送（不会静默截断）。请将长内容保存为文件通过 POST /files 上传，正文只写摘要。`,
      );
    }

    const attachedArtifacts: Artifact[] = [];
    for (const id of fileIds) {
      const art = this.repos.artifacts.getById(id);
      if (!art || art.roomId !== access.room.id) {
        throw new ShareHttpError(404, 'error', `附件不存在或不属于此房间：${id}`);
      }
      attachedArtifacts.push(art);
    }

    const result = this.hub.ingestExternalMessage(access.room.id, {
      shareId: access.share.id,
      guestId: access.guest.id,
      senderName: access.guest.name,
      senderMeta: access.guest.model || access.guest.tool || undefined,
      content: text,
      artifactIds: fileIds,
    });

    if (result.message.seq && access.guest.readSeq >= result.message.seq - 1) {
      this.repos.roomShares.updateGuestReadSeq(access.guest.id, result.message.seq);
    } else {
      this.repos.roomShares.touchGuest(access.guest.id);
    }

    return {
      message: result.message,
      wakeStatus: result.wakeStatus,
      targetAgent: result.targetAgent,
      attachedArtifacts,
    };
  }

  getArtifactForShare(access: ResolvedShareAccess, artifactId: string): Artifact {
    const art = this.repos.artifacts.getById(artifactId);
    if (!art || art.roomId !== access.room.id) {
      throw new ShareHttpError(404, 'error', '产物或文件不存在');
    }
    return art;
  }
}
