import path from 'node:path';
import type { Artifact, ChatMessage } from '@l2y/shared';
import { MAX_SHARE_UPLOAD_FILE_BYTES } from '@l2y/shared';
import { Hono, type Context } from 'hono';
import { inferMimeType } from '../core/artifacts.js';
import {
  ShareHttpError,
  ShareService,
  wrongShareFileField,
} from '../core/share-service.js';
import { renderGuestShareHtml } from './share-guest-html.js';

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

function isUploadedFile(value: unknown): value is File {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as File).arrayBuffer === 'function'
    && typeof (value as File).name === 'string'
  );
}

function wantsJson(c: Context): boolean {
  const format = c.req.query('format');
  if (format === 'json') return true;
  const accept = c.req.header('accept') ?? '';
  return accept.includes('application/json') && !accept.includes('text/plain');
}

function plainTextResponse(text: string, status: number): Response {
  return new Response(`${text.replace(/\n+$/, '')}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'",
    },
  });
}

function serializeGuestMessage(token: string, msg: ChatMessage, artifactsById: Map<string, Artifact>) {
  const files = msg.artifactIds
    .map((id) => artifactsById.get(id))
    .filter((art): art is Artifact => Boolean(art))
    .map((art) => ({
      id: art.id,
      title: art.title,
      mimeType: art.mimeType,
      byteSize: art.byteSize,
      type: art.type,
      url: `/s/${encodeURIComponent(token)}/files/${encodeURIComponent(art.id)}`,
    }));
  return {
    id: msg.id,
    seq: msg.seq,
    senderType: msg.senderType,
    senderName: msg.senderName,
    targetAgent: msg.targetAgent,
    content: msg.content,
    files,
    createdAt: msg.createdAt,
  };
}

function handleShareError(c: Context, err: unknown, forceJson = false): Response {
  const status = err instanceof ShareHttpError ? err.status : 500;
  const code = err instanceof ShareHttpError ? err.code : 'error';
  const message = err instanceof Error ? err.message : 'Internal error';
  if (forceJson || wantsJson(c)) {
    return c.json({ error: message, code }, status);
  }
  return plainTextResponse(`L2Y-STATUS: ${code}\n${message}`, status);
}

async function handleMultipartUpload(c: Context, service: ShareService, forceJson: boolean): Promise<Response> {
  try {
    const token = c.req.param('token') ?? '';
    const access = service.resolveAccess(token, {
      requireActive: true,
      requireCollaborate: true,
      requireGuest: true,
    });
    service.checkRateLimit('upload', access.guest!.id);

    const contentLengthHeader = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_SHARE_UPLOAD_FILE_BYTES + 2 * 1024 * 1024) {
      throw new ShareHttpError(
        413,
        'error',
        `上传体积超过限制（单文件最大 ${Math.round(MAX_SHARE_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB）`,
      );
    }

    const formData = await c.req.formData().catch(() => null);
    if (!formData) {
      throw new ShareHttpError(400, 'error', '请使用 multipart/form-data 上传文件（字段名 file）');
    }

    let uploaded: File | undefined;
    const preferred = formData.get('file');
    if (isUploadedFile(preferred)) {
      uploaded = preferred;
    } else {
      for (const [, entry] of formData.entries()) {
        if (isUploadedFile(entry)) {
          uploaded = entry;
          break;
        }
      }
    }
    if (!uploaded) {
      throw new ShareHttpError(400, 'error', '未收到文件（请使用 -F "file=@<路径>"）');
    }
    if (uploaded.size > MAX_SHARE_UPLOAD_FILE_BYTES) {
      throw new ShareHttpError(
        413,
        'error',
        `文件「${uploaded.name}」超过 ${Math.round(MAX_SHARE_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB 上限`,
      );
    }

    const safeName = path.basename(uploaded.name).replace(/[\r\n\0]/g, '').trim().slice(0, 160) || 'upload.bin';
    const data = Buffer.from(await uploaded.arrayBuffer());
    if (data.length > MAX_SHARE_UPLOAD_FILE_BYTES) {
      throw new ShareHttpError(413, 'error', `文件「${safeName}」超过最大体积限制`);
    }
    const mimeType = inferMimeType(safeName, uploaded.type);
    service.ensureWritable(access);
    const artifact = service.artifacts.saveBuffer({
      roomId: access.room.id,
      taskId: 'external-upload',
      producer: 'external',
      type: 'uploaded_file',
      title: safeName,
      summary: `外部协作者 ${access.guest!.name} 上传 · ${mimeType} · ${data.length} B`,
      mimeType,
      originalFilename: safeName,
      data,
    });

    if (forceJson || wantsJson(c)) {
      return c.json(
        {
          artifact: {
            id: artifact.id,
            title: artifact.title,
            mimeType: artifact.mimeType,
            byteSize: artifact.byteSize,
            type: artifact.type,
            url: `/s/${encodeURIComponent(token)}/files/${encodeURIComponent(artifact.id)}`,
          },
        },
        201,
      );
    }

    const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
    const base = `${baseUrl}/s/${token}`;
    return plainTextResponse(
      [
        'L2Y-STATUS: uploaded',
        `已上传：${artifact.title}（${artifact.byteSize} 字节，${artifact.mimeType ?? 'application/octet-stream'}）`,
        `产物编号：${artifact.id}`,
        `下一步：随消息发出（如要唤醒本地 Agent 请加上 @personal / @codex / @agy）：`,
        `curl -s -X POST "${base}/messages" -H "Content-Type: application/json" -d '{"text":"@personal 已上传 ${artifact.title}","files":["${artifact.id}"]}'`,
      ].join('\n'),
      201,
    );
  } catch (err) {
    return handleShareError(c, err, forceJson);
  }
}

export function createPublicShareRoutes(service: ShareService): Hono {
  const app = new Hono();

  const serveGuestPage = (c: Context): Response => {
    const token = c.req.param('token') ?? '';
    try {
      const access = service.resolveAccess(token);
      return htmlResponse(renderGuestShareHtml({ token, title: access.share.title }));
    } catch (err) {
      const status = err instanceof ShareHttpError ? err.status : 404;
      const message = err instanceof Error ? err.message : '分享链接无效';
      return htmlResponse(renderGuestShareHtml({ token, title: '分享不可用', error: message }), status);
    }
  };

  app.get('/:token', serveGuestPage);
  app.get('/:token/d', serveGuestPage);

  // --- Guest Web JSON Endpoints ---
  app.get('/:token/api/state', (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token);
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      return c.json({
        title: access.share.title,
        background: access.share.background,
        permission: access.share.permission,
        status: access.share.status,
        allowWakeAgents: access.share.allowWakeAgents,
        wakePaused: access.share.wakePaused,
        expiresAt: access.share.expiresAt,
        participants: service.listAvailableAgents(access.room),
        latestSeq: service.repos.messages.getLatestSeq(access.room.id),
        me: access.guest
          ? {
              id: access.guest.id,
              name: access.guest.name,
              kind: access.guest.kind,
              tool: access.guest.tool,
              model: access.guest.model,
            }
          : null,
        copyForAiText: service.buildCopyForAiText(baseUrl, access.share),
      });
    } catch (err) {
      return handleShareError(c, err, true);
    }
  });

  app.post('/:token/api/join', async (c) => {
    try {
      const access = service.resolveAccess(c.req.param('token'), {
        requireActive: true,
        requireCollaborate: true,
      });
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.name !== 'string') {
        throw new ShareHttpError(400, 'error', '请提供有效的 name 字段');
      }
      const kind = body.kind === 'ai' ? 'ai' : 'human';
      const created = service.join(access, {
        name: body.name,
        kind,
        tool: typeof body.tool === 'string' ? body.tool : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
      });
      return c.json({ guest: created.guest, guestToken: created.guestToken }, 201);
    } catch (err) {
      return handleShareError(c, err, true);
    }
  });

  app.get('/:token/api/messages', async (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token);
      const after = Number(c.req.query('after') ?? '0');
      const limit = Number(c.req.query('limit') ?? '50');
      const waitSec = Number(c.req.query('wait') ?? '0');
      const forMe = c.req.query('for') === 'me';
      const res = await service.waitForMessages(access, {
        after: Number.isFinite(after) ? after : 0,
        limit: Number.isFinite(limit) ? limit : 50,
        waitSec: Number.isFinite(waitSec) ? waitSec : 0,
        forMe,
        signal: c.req.raw.signal,
      });
      const map = service.buildArtifactMap(access.room.id, res.messages);
      return c.json({
        status: res.status,
        shareStatus: res.shareStatus,
        wakePaused: res.wakePaused,
        cursor: res.cursor,
        hasMore: res.hasMore,
        messages: res.messages.map((msg) => serializeGuestMessage(token, msg, map)),
      });
    } catch (err) {
      return handleShareError(c, err, true);
    }
  });

  app.post('/:token/api/messages', async (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token, {
        requireActive: true,
        requireCollaborate: true,
        requireGuest: true,
      });
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        throw new ShareHttpError(400, 'error', '请求体必须是 JSON 对象');
      }
      const badField = wrongShareFileField(body);
      if (badField) {
        throw new ShareHttpError(400, 'error', `附件字段名错误：收到 "${badField}"，请改用 "files": ["产物ID"]`);
      }
      const text = typeof body.text === 'string' ? body.text : '';
      const files = Array.isArray(body.files) ? (body.files as string[]) : undefined;
      const posted = service.postMessage(access, { text, files });
      const map = new Map(posted.attachedArtifacts.map((art) => [art.id, art]));
      return c.json(
        {
          message: serializeGuestMessage(token, posted.message, map),
          wakeStatus: posted.wakeStatus,
          targetAgent: posted.targetAgent,
        },
        201,
      );
    } catch (err) {
      return handleShareError(c, err, true);
    }
  });

  app.post('/:token/api/files', (c) => handleMultipartUpload(c, service, true));

  // --- External AI Plain-Text Protocol ---
  app.get('/:token/agent', (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token);
      if (access.guest) service.repos.roomShares.touchGuest(access.guest.id);
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      return plainTextResponse(service.renderAgentGuide(baseUrl, token, access), 200);
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  app.post('/:token/join', async (c) => {
    try {
      const access = service.resolveAccess(c.req.param('token'), {
        requireActive: true,
        requireCollaborate: true,
      });
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.name !== 'string') {
        throw new ShareHttpError(400, 'error', '请求体需为 JSON：{"name":"你的名字","kind":"ai","tool":"Gemini","model":"gemini-task"}');
      }
      const kind = body.kind === 'human' ? 'human' : 'ai';
      const created = service.join(access, {
        name: body.name,
        kind,
        tool: typeof body.tool === 'string' ? body.tool : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
      });
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      const personalBase = `${baseUrl}/s/${created.guestToken}`;
      if (wantsJson(c)) {
        return c.json(
          {
            status: 'joined',
            guest: created.guest,
            guestToken: created.guestToken,
            baseUrl: personalBase,
          },
          201,
        );
      }
      return plainTextResponse(
        [
          'L2Y-STATUS: joined',
          `已加入协作，你的身份是 @${created.guest.name}（${created.guest.kind === 'ai' ? 'AI' : '访客'}）。`,
          `专属地址：${personalBase}`,
          '后续所有读消息、传文件、发消息、等待回复都使用此专属地址。',
          '游标：after=0',
          `下一步：读取消息 curl -s "${personalBase}/messages?after=0"`,
        ].join('\n'),
        201,
      );
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  app.get('/:token/messages', async (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token);
      const after = Number(c.req.query('after') ?? '0');
      const limit = Number(c.req.query('limit') ?? '50');
      const waitSec = Number(c.req.query('wait') ?? '0');
      const forMe = c.req.query('for') === 'me';
      const res = await service.waitForMessages(access, {
        after: Number.isFinite(after) ? after : 0,
        limit: Number.isFinite(limit) ? limit : 50,
        waitSec: Number.isFinite(waitSec) ? waitSec : 0,
        forMe,
        signal: c.req.raw.signal,
      });
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      return plainTextResponse(service.formatPlainMessages(baseUrl, token, access, res), 200);
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  app.post('/:token/messages', async (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token, {
        requireActive: true,
        requireCollaborate: true,
        requireGuest: true,
      });
      const rawText = await c.req.text();
      if (rawText.length > 64 * 1024) {
        throw new ShareHttpError(413, 'error', '请求体超过 64 KB 上限');
      }
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
      if (!body) {
        throw new ShareHttpError(400, 'error', '请求体必须是 JSON：{"text":"正文","files":["产物ID"]}');
      }
      const badField = wrongShareFileField(body);
      if (badField) {
        throw new ShareHttpError(
          400,
          'error',
          `附件字段名不对：收到 "${badField}"，请改用 "files": ["产物ID"]，消息未发送。`,
        );
      }

      const text = typeof body.text === 'string' ? body.text : '';
      const files = Array.isArray(body.files) ? (body.files as string[]) : undefined;
      const posted = service.postMessage(access, { text, files });
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      const base = `${baseUrl}/s/${token}`;
      const cursor = posted.message.seq ?? 0;

      const wakeLine =
        posted.wakeStatus === 'dispatched'
          ? `已直接唤醒 @${posted.targetAgent} 处理。`
          : posted.wakeStatus === 'queued'
            ? `房间忙碌，已排队等待唤醒 @${posted.targetAgent}。`
            : posted.wakeStatus === 'paused_limit'
              ? '提示：连续自动唤醒已达上限并暂停，主人发言或恢复后才会继续自动唤醒。'
              : posted.wakeStatus === 'disabled'
                ? '提示：此分享未开启 @ 自动唤醒（消息已记录）。'
                : '提示：未 @ 本地 Agent，消息已记录。';

      const lines = [
        'L2Y-STATUS: sent',
        `已发送 #${cursor}。`,
        wakeLine,
      ];
      if (posted.attachedArtifacts.length > 0) {
        lines.push(`已绑定附件（${posted.attachedArtifacts.length} 个）：`);
        for (const art of posted.attachedArtifacts) {
          lines.push(`- ${art.id} ${art.title}（${art.byteSize} 字节）`);
        }
      }
      lines.push(
        `游标：after=${cursor}`,
        `下一步：等待回复 curl -s "${base}/messages?after=${cursor}&for=me&wait=45"`,
      );
      return plainTextResponse(lines.join('\n'), 201);
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  app.post('/:token/files', (c) => handleMultipartUpload(c, service, false));

  app.get('/:token/files/:artifactId', (c) => {
    try {
      const access = service.resolveAccess(c.req.param('token'));
      const artifact = service.getArtifactForShare(access, c.req.param('artifactId'));
      const data = service.artifacts.readBuffer(artifact);
      if (!data) {
        throw new ShareHttpError(404, 'error', '文件不存在');
      }
      const mime = artifact.mimeType?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
      const disposition = SAFE_INLINE_IMAGE_MIMES.has(mime) && !c.req.query('download') ? 'inline' : 'attachment';
      const rawName = (artifact.title || 'file').replace(/[\r\n\0]/g, '').trim() || 'file';
      const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
      const encodedName = encodeURIComponent(rawName);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': artifact.mimeType || 'application/octet-stream',
          'Content-Disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=300',
        },
      });
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  app.get('/:token/artifacts/:artifactId', (c) => {
    try {
      const token = c.req.param('token');
      const access = service.resolveAccess(token);
      const artifact = service.getArtifactForShare(access, c.req.param('artifactId'));
      const { baseUrl } = service.resolvePublicBaseUrl(c.req.raw);
      const downloadUrl = `${baseUrl}/s/${token}/files/${artifact.id}`;
      if (!service.artifacts.isTextArtifact(artifact)) {
        return plainTextResponse(
          [
            'L2Y-STATUS: content',
            `产物：${artifact.title}（ID ${artifact.id}，二进制文件）`,
            `类型：${artifact.mimeType ?? 'application/octet-stream'}，大小：${artifact.byteSize} 字节`,
            `下载原文件：curl -sL "${downloadUrl}" -o "${artifact.title.replace(/[/\\ "'\r\n]/g, '_')}"`,
          ].join('\n'),
          200,
        );
      }
      const content = service.artifacts.readContent(artifact, 64 * 1024);
      const truncated = artifact.byteSize > 64 * 1024;
      const lines = [
        'L2Y-STATUS: content',
        `产物：${artifact.title}（ID ${artifact.id}，${artifact.type}，${artifact.byteSize} 字节）`,
        '---',
        content,
      ];
      if (truncated) {
        lines.push('---', `（仅预览前 64 KB，完整下载：curl -sL "${downloadUrl}" -o "${artifact.title.replace(/[/\\ "'\r\n]/g, '_')}"）`);
      }
      return plainTextResponse(lines.join('\n'), 200);
    } catch (err) {
      return handleShareError(c, err);
    }
  });

  return app;
}
