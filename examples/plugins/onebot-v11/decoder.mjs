import { oneBotObject, oneBotStringId } from './transport.mjs';

const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const FORWARD_NODE_LIMIT = 50;
const FORWARD_TEXT_BUDGET = 24 * 1024;
const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;

function compactText(value, maxLen = 120) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function numberValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function formatDuration(seconds) {
  if (seconds === undefined || seconds <= 0) return '';
  if (seconds % 86_400 === 0) return `${seconds / 86_400} 天`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${Math.trunc(seconds)} 秒`;
}

function formatByteSize(bytes) {
  if (bytes === undefined || bytes < 0) return '';
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
}

function fileSegmentName(data) {
  const named = compactText(data?.name, 200) ?? compactText(data?.file_name, 200);
  if (named) return named;
  const file = compactText(data?.file, 200);
  if (!file || /^[a-z][a-z0-9+.-]*:/iu.test(file) || /[\\/]/u.test(file) || /^[0-9a-f]{32,}$/iu.test(file)) {
    return undefined;
  }
  return file;
}

function isStickerSegment(seg) {
  if (seg.type === 'mface') return true;
  if (numberValue(seg.data?.sub_type) === 1) return true;
  return /表情/u.test(typeof seg.data?.summary === 'string' ? seg.data.summary : '');
}

function summarizeRich(type, data) {
  if (type === 'face') {
    const id = oneBotStringId(data?.id);
    return id ? `[QQ表情:${id}]` : '[QQ表情]';
  }
  const raw =
    (typeof data?.data === 'string' ? data.data : undefined)
    ?? (typeof data?.content === 'string' ? data.content : undefined)
    ?? (typeof data?.text === 'string' ? data.text : undefined);
  if (raw) {
    try {
      const obj = oneBotObject(JSON.parse(raw));
      const title = compactText(obj?.prompt, 200) ?? compactText(obj?.title, 200);
      if (title) return `[${type.toUpperCase()}卡片: ${title}]`;
    } catch {
      // Never dump untrusted raw card JSON verbatim
    }
  }
  return `[${type.toUpperCase()}消息]`;
}

/**
 * Normalizes OneBot v11 message payload (array segments OR CQ-code string) into uniform segments.
 */
export function normalizeMessageSegments(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        const obj = oneBotObject(item);
        const type = typeof obj?.type === 'string' ? obj.type : '';
        const data = oneBotObject(obj?.data) ?? {};
        return type ? { type, data } : null;
      })
      .filter(Boolean);
  }
  if (typeof raw !== 'string' || !raw) return [];
  const out = [];
  const cqRegex = /\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]*))?\]/g;
  let lastIndex = 0;
  let match;
  while ((match = cqRegex.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      const text = raw.slice(lastIndex, match.index);
      if (text) out.push({ type: 'text', data: { text } });
    }
    const type = match[1];
    const data = {};
    if (match[2]) {
      for (const pair of match[2].split(',')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          const key = pair.slice(0, eqIdx).trim();
          const val = pair.slice(eqIdx + 1)
            .replace(/&amp;/g, '&')
            .replace(/&#91;/g, '[')
            .replace(/&#93;/g, ']')
            .replace(/&#44;/g, ',');
          data[key] = val;
        }
      }
    }
    out.push({ type, data });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < raw.length) {
    const tail = raw.slice(lastIndex);
    if (tail) out.push({ type: 'text', data: { text: tail } });
  }
  return out;
}

export function createMemberNameResolver(transport) {
  const cache = new Map();
  return async (userId, groupId) => {
    const uid = oneBotStringId(userId);
    if (!uid) return '';
    const key = groupId ? `${groupId}:${uid}` : `dm:${uid}`;
    const now = Date.now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) return cached.name;

    let name = '';
    if (groupId) {
      try {
        const info = oneBotObject(
          await transport.call('get_group_member_info', {
            group_id: groupId,
            user_id: uid,
            no_cache: false,
          }, { timeoutMs: 4000 }),
        );
        name = compactText(info?.card) ?? compactText(info?.nickname) ?? '';
      } catch {
        // Ignore lookup failures
      }
    }
    if (!name) {
      try {
        const info = oneBotObject(
          await transport.call('get_stranger_info', { user_id: uid, no_cache: false }, { timeoutMs: 4000 }),
        );
        name = compactText(info?.nickname) ?? '';
      } catch {
        // Ignore lookup failures
      }
    }
    if (name) {
      cache.set(key, { name, expiresAt: now + MEMBER_CACHE_TTL_MS });
      if (cache.size > 500) {
        const firstKey = cache.keys().next().value;
        if (firstKey) cache.delete(firstKey);
      }
    }
    return name || uid;
  };
}

async function fetchImageAttachment(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const rawMime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!rawMime.startsWith('image/')) return null;
    const lenHeader = Number(res.headers.get('content-length'));
    if (Number.isFinite(lenHeader) && lenHeader > MAX_IMAGE_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) return null;
    return { data: buf, mimeType: rawMime };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveFileUrl(transport, data, isGroup, groupId) {
  const directUrl = typeof data?.url === 'string' && data.url.trim() ? data.url.trim() : '';
  if (directUrl) return directUrl;
  const fileId = oneBotStringId(data?.file_id);
  if (!fileId) return '';
  const busid = oneBotStringId(data?.busid);
  try {
    const res = oneBotObject(
      isGroup && groupId
        ? await transport.call('get_group_file_url', {
            group_id: groupId,
            file_id: fileId,
            ...(busid ? { busid } : {}),
          }, { timeoutMs: 5000 })
        : await transport.call('get_private_file_url', { file_id: fileId }, { timeoutMs: 5000 }),
    );
    return typeof res?.url === 'string' ? res.url.trim() : '';
  } catch {
    return '';
  }
}

async function expandForward(transport, id, depth, budget) {
  if (!id || depth > 2 || budget.remaining <= 0 || budget.chars <= 0) {
    budget.truncated = true;
    return '';
  }
  const resp = oneBotObject(await transport.callOptional('get_forward_msg', { id }, { timeoutMs: 8000 }));
  const nodes = Array.isArray(resp?.messages) ? resp.messages : [];
  const lines = [];
  for (const node of nodes) {
    if (budget.remaining <= 0 || budget.chars <= 0) {
      budget.truncated = true;
      break;
    }
    budget.remaining -= 1;
    const obj = oneBotObject(node);
    const senderInfo = oneBotObject(obj?.sender);
    const sender = compactText(senderInfo?.card) ?? compactText(senderInfo?.nickname) ?? '群成员';
    const rawBody = Array.isArray(obj?.content) ? obj.content : obj?.message;
    const segs = normalizeMessageSegments(rawBody);
    const bodyParts = [];
    for (const seg of segs) {
      if (seg.type === 'text' && typeof seg.data?.text === 'string') {
        bodyParts.push(seg.data.text.slice(0, 500));
      } else if (seg.type === 'image' || seg.type === 'mface') {
        bodyParts.push(isStickerSegment(seg) ? '[表情]' : '[图片]');
      } else if (seg.type === 'record') {
        bodyParts.push('[语音]');
      } else if (seg.type === 'file') {
        bodyParts.push(`[文件:${fileSegmentName(seg.data) ?? '未命名'}]`);
      } else if (seg.type === 'forward') {
        const nested = await expandForward(transport, oneBotStringId(seg.data?.id), depth + 1, budget);
        bodyParts.push(nested ? `\n  [嵌套转发]\n${nested}` : '[嵌套转发]');
      } else if (['json', 'xml', 'markdown', 'face'].includes(seg.type)) {
        bodyParts.push(summarizeRich(seg.type, seg.data));
      }
    }
    const line = `  - ${sender}: ${bodyParts.join('').trim() || '(空)'}`;
    if (line.length > budget.chars) {
      budget.truncated = true;
      break;
    }
    budget.chars -= line.length;
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Decodes an incoming OneBot v11 message event into prompt text, trigger metadata,
 * downloaded multimodal images, quote expansion, and forward-message summaries.
 */
export async function decodeOneBotMessage(event, deps) {
  const { transport, selfId, resolveMemberName, isGroup, groupId, downloadImages = true } = deps;
  const segments = normalizeMessageSegments(event.message ?? event.raw_message ?? '');
  const parts = [];
  const images = [];
  let atSelf = false;
  let replyMessageId = null;

  for (const seg of segments) {
    if (seg.type === 'text') {
      if (typeof seg.data?.text === 'string' && seg.data.text) {
        parts.push(seg.data.text);
      }
      continue;
    }

    if (seg.type === 'at') {
      const qq = oneBotStringId(seg.data?.qq);
      if (!qq) continue;
      if (qq === 'all') {
        parts.push('@全体成员');
        continue;
      }
      if (selfId && qq === String(selfId)) {
        atSelf = true;
        continue;
      }
      const name = resolveMemberName ? await resolveMemberName(qq, isGroup ? groupId : undefined) : qq;
      parts.push(`@${name}`);
      continue;
    }

    if (seg.type === 'reply') {
      const id = oneBotStringId(seg.data?.id);
      if (id && !replyMessageId) {
        replyMessageId = id;
        try {
          const quoted = oneBotObject(await transport.callOptional('get_msg', { message_id: id }, { timeoutMs: 5000 }));
          const qSender = oneBotObject(quoted?.sender);
          const qName = compactText(qSender?.card) ?? compactText(qSender?.nickname) ?? '某人';
          const qSegs = normalizeMessageSegments(quoted?.message ?? quoted?.raw_message ?? '');
          const qText = qSegs
            .map((s) =>
              s.type === 'text' && typeof s.data?.text === 'string'
                ? s.data.text
                : s.type === 'image'
                  ? '[图片]'
                  : s.type === 'mface'
                    ? '[表情]'
                    : s.type === 'record'
                      ? '[语音]'
                      : '',
            )
            .join('')
            .trim()
            .slice(0, 240);
          parts.unshift(`[引用 ${qName}: ${qText || '(无文本)'}]\n`);
        } catch {
          parts.unshift(`[引用消息 #${id}]\n`);
        }
      }
      continue;
    }

    if (seg.type === 'image' || seg.type === 'mface') {
      const sticker = isStickerSegment(seg);
      const url = typeof seg.data?.url === 'string' ? seg.data.url.trim() : '';
      if (downloadImages && url && images.length < MAX_IMAGES_PER_MESSAGE) {
        const fetched = await fetchImageAttachment(url);
        if (fetched) {
          images.push(fetched);
          parts.push(sticker ? '[表情包]' : '[图片]');
          continue;
        }
      }
      parts.push(sticker ? '[表情包]' : url ? `[图片: ${url}]` : '[图片]');
      continue;
    }

    if (seg.type === 'record') {
      parts.push('[语音消息]');
      continue;
    }

    if (seg.type === 'file') {
      const name = fileSegmentName(seg.data) ?? '未命名文件';
      const size = formatByteSize(numberValue(seg.data?.file_size));
      const url = await resolveFileUrl(transport, seg.data, isGroup, groupId);
      parts.push(`[文件: ${name}${size ? ` (${size})` : ''}${url ? ` ${url}` : ''}]`);
      continue;
    }

    if (seg.type === 'forward') {
      const fwdId = oneBotStringId(seg.data?.id);
      if (!fwdId) {
        parts.push('[合并转发消息]');
        continue;
      }
      try {
        const budget = { remaining: FORWARD_NODE_LIMIT, chars: FORWARD_TEXT_BUDGET, truncated: false };
        const expanded = await expandForward(transport, fwdId, 0, budget);
        parts.push(
          expanded
            ? `[合并转发消息${budget.truncated ? '（部分截断）' : ''}]\n${expanded}`
            : '[合并转发消息（无可展示内容）]',
        );
      } catch {
        parts.push('[合并转发消息（无法展开）]');
      }
      continue;
    }

    if (['json', 'xml', 'markdown', 'keyboard', 'face'].includes(seg.type)) {
      parts.push(summarizeRich(seg.type, seg.data));
      continue;
    }

    parts.push(`[${seg.type}]`);
  }

  return {
    text: parts.join('').trim(),
    images,
    atSelf,
    replyMessageId,
  };
}

/**
 * Decodes OneBot v11 notice events into concise Chinese summaries or poke triggers,
 * filtering out echoes from the bot's own processing-feedback emoji likes and recalls.
 */
export async function decodeOneBotNotice(event, deps) {
  const { selfId, resolveMemberName, capturePokeEvents, captureGroupNotices, isFeedbackEcho, isRecallEcho } = deps;
  const noticeType = typeof event.notice_type === 'string' ? event.notice_type : '';
  const subType = typeof event.sub_type === 'string' ? event.sub_type : '';
  const groupId = oneBotStringId(event.group_id);
  const userId = oneBotStringId(event.user_id) ?? oneBotStringId(event.target_id);
  const operatorId = oneBotStringId(event.operator_id);
  const senderId = oneBotStringId(event.sender_id);
  const targetId = oneBotStringId(event.target_id);
  const messageId = oneBotStringId(event.message_id);

  const label = async (uid) => {
    if (!uid) return '某成员';
    if (selfId && uid === String(selfId)) return '机器人自己';
    return resolveMemberName ? resolveMemberName(uid, groupId) : uid;
  };

  if (noticeType === 'notify' && subType === 'poke') {
    if (!capturePokeEvents) return null;
    const actor = senderId ?? userId;
    const pokedBot = Boolean(selfId && targetId === String(selfId) && actor !== String(selfId));
    return {
      kind: 'poke',
      pokedBot,
      actorId: actor,
      summary: `${await label(actor)} 戳了戳 ${await label(targetId)}。`,
    };
  }

  if (noticeType === 'group_msg_emoji_like') {
    const firstLike = Array.isArray(event.likes) ? oneBotObject(event.likes[0]) : undefined;
    const emojiId = oneBotStringId(event.emoji_id) ?? oneBotStringId(event.emoji_type) ?? oneBotStringId(firstLike?.emoji_id);
    const added = subType !== 'remove' && event.set !== false;
    if (isFeedbackEcho?.(messageId, emojiId, added, userId)) return null;
    if (!captureGroupNotices) return null;
    return {
      kind: 'notice',
      summary: `${await label(userId)} ${added ? '给消息贴了' : '移除了'}表情回应(${emojiId ?? '?'})。`,
    };
  }

  if (noticeType === 'group_recall' || noticeType === 'friend_recall') {
    if (isRecallEcho?.(messageId, userId, operatorId)) return null;
    if (!captureGroupNotices) return null;
    const actor = operatorId ?? userId;
    return {
      kind: 'notice',
      summary:
        actor && userId && actor !== userId
          ? `${await label(actor)} 撤回了 ${await label(userId)} 的一条消息。`
          : `${await label(actor)} 撤回了一条消息。`,
    };
  }

  if (!captureGroupNotices) return null;

  if (noticeType === 'group_increase') {
    return { kind: 'notice', summary: `${await label(userId)} 加入了群聊。` };
  }
  if (noticeType === 'group_decrease') {
    return {
      kind: 'notice',
      summary:
        subType === 'kick' || subType === 'kick_me'
          ? `${await label(userId)} 被移出了群聊。`
          : `${await label(userId)} 退出了群聊。`,
    };
  }
  if (noticeType === 'group_ban') {
    const dur = numberValue(event.duration);
    const lifted = subType === 'lift_ban' || dur === 0;
    return {
      kind: 'notice',
      summary: lifted
        ? `${await label(userId)} 被解除了禁言。`
        : `${await label(userId)} 被禁言 ${formatDuration(dur) || '一段时间'}。`,
    };
  }
  if (noticeType === 'group_admin') {
    return {
      kind: 'notice',
      summary: `${await label(userId)} ${subType === 'unset' ? '不再担任' : '被设为'}群管理员。`,
    };
  }
  if (noticeType === 'group_card') {
    const nextCard = compactText(event.card_new) ?? '(空)';
    return { kind: 'notice', summary: `${await label(userId)} 将群名片改为「${nextCard}」。` };
  }
  if (noticeType === 'notify' && subType === 'title') {
    return { kind: 'notice', summary: `${await label(userId)} 获得了群头衔「${compactText(event.title) ?? ''}」。` };
  }
  if (noticeType === 'notify' && (subType === 'group_name' || subType === 'group_name_change')) {
    const name = compactText(event.name_new) ?? compactText(event.group_name) ?? compactText(event.name) ?? '';
    return { kind: 'notice', summary: `群名称已变更为「${name}」。` };
  }
  if (noticeType === 'group_upload') {
    const file = oneBotObject(event.file);
    const fName = compactText(file?.name, 160) ?? '文件';
    const fSize = formatByteSize(numberValue(file?.size));
    return { kind: 'notice', summary: `${await label(userId)} 上传了文件「${fName}」${fSize ? ` (${fSize})` : ''}。` };
  }
  if (noticeType === 'essence') {
    return {
      kind: 'notice',
      summary: `${await label(operatorId ?? userId)} ${subType === 'delete' || subType === 'remove' ? '取消了' : '设置了'}一条精华消息。`,
    };
  }
  if (noticeType === 'friend_add') {
    return { kind: 'notice', summary: `${await label(userId)} 添加为好友。` };
  }
  if ((noticeType === 'notify' && subType === 'profile_like') || noticeType === 'profile_like') {
    const times = numberValue(event.times) ?? 1;
    return { kind: 'notice', summary: `${await label(operatorId ?? userId)} 为资料卡点了 ${times} 次赞。` };
  }
  return null;
}
