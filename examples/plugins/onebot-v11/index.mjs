import { createMemberNameResolver, decodeOneBotMessage, decodeOneBotNotice } from './decoder.mjs';
import { buildOneBotTools } from './tools.mjs';
import { OneBotTransport, oneBotStringId } from './transport.mjs';

const MAX_REPLY_CHARS = 3000;
const FEEDBACK_EMOJI_ID = '212';
const ECHO_TTL_MS = 15_000;
const MAX_ACTIVITY = 200;
const TARGETS_CACHE_TTL_MS = 60_000;

function normalizeList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function splitReplyChunks(text, maxLen = MAX_REPLY_CHARS) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];
  const chunks = [];
  for (let i = 0; i < trimmed.length; i += maxLen) {
    chunks.push(trimmed.slice(i, i + maxLen));
  }
  return chunks;
}

export default {
  async setup(ctx) {
    const config = ctx.getConfig();
    const mode = config.mode === 'forward_ws' ? 'forward_ws' : 'reverse_ws';
    const wsUrl = String(config.wsUrl || 'ws://127.0.0.1:3001').trim();
    const accessToken = typeof config.accessToken === 'string' ? config.accessToken.trim() : '';
    const personaId = typeof config.personaId === 'string' ? config.personaId.trim() || undefined : undefined;
    const workspacePath = typeof config.workspacePath === 'string' ? config.workspacePath.trim() || undefined : undefined;
    const triggerMode = ['at_or_private', 'prefix', 'all'].includes(config.triggerMode)
      ? config.triggerMode
      : 'at_or_private';
    const commandPrefix = typeof config.commandPrefix === 'string' ? config.commandPrefix : '/ai ';
    const allowedGroups = new Set(normalizeList(config.allowedGroups));
    const allowedUsers = new Set(normalizeList(config.allowedUsers));
    const allowedTools = normalizeList(config.allowedTools);
    const maxHistoryTurns = Number.isFinite(Number(config.maxHistoryTurns))
      ? Math.max(1, Math.min(50, Math.floor(Number(config.maxHistoryTurns))))
      : 15;
    const replyQuote = config.replyQuote !== false;
    const passiveGroupContext = config.passiveGroupContext !== false;
    const processingFeedback = config.processingFeedback !== false;
    const capturePokeEvents = config.capturePokeEvents !== false;
    const captureGroupNotices = config.captureGroupNotices !== false;
    const enablePlatformActions = config.enablePlatformActions !== false;
    const enableAdminActions = config.enableAdminActions === true;
    const enableRawApi = config.enableRawApi === true;
    const systemPromptExtra =
      typeof config.systemPromptExtra === 'string' ? config.systemPromptExtra.trim() : '';

    let handledMessages = 0;
    let recentErrors = 0;
    let paused = false;
    let disposed = false;
    const startedAt = Date.now();
    const privateSourceGroups = new Map();
    const feedbackEchoes = new Map();
    const recallEchoes = new Map();
    const sessionLabels = new Map();
    const activity = [];
    let nextActivityId = 1;
    let targetsCache = { groups: [], friends: [], fetchedAt: 0, warning: undefined };

    const recordActivity = (entry) => {
      activity.push({
        id: nextActivityId++,
        timestamp: Date.now(),
        kind: entry.kind,
        ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
        ...(entry.targetType ? { targetType: entry.targetType } : {}),
        ...(entry.targetId ? { targetId: entry.targetId } : {}),
        ...(entry.senderName ? { senderName: entry.senderName } : {}),
        summary: String(entry.summary || '').slice(0, 280),
        ...(entry.detail ? { detail: String(entry.detail).slice(0, 1200) } : {}),
        ...(typeof entry.durationMs === 'number' ? { durationMs: Math.round(entry.durationMs) } : {}),
        ...(Array.isArray(entry.toolNames) && entry.toolNames.length > 0
          ? { toolNames: entry.toolNames.slice(0, 20) }
          : {}),
      });
      if (activity.length > MAX_ACTIVITY) {
        activity.splice(0, activity.length - MAX_ACTIVITY);
      }
    };

    const parseSessionKey = (sessionKey) => {
      if (sessionKey.startsWith('qq:group:')) {
        return { kind: 'group', targetId: sessionKey.slice('qq:group:'.length) };
      }
      if (sessionKey.startsWith('qq:private:')) {
        return { kind: 'private', targetId: sessionKey.slice('qq:private:'.length) };
      }
      return { kind: 'other', targetId: sessionKey };
    };

    const lookupTargetName = (kind, targetId) => {
      if (kind === 'group') {
        const hit = targetsCache.groups.find((g) => g.id === targetId);
        if (hit?.name) return hit.name;
      } else if (kind === 'private') {
        const hit = targetsCache.friends.find((f) => f.id === targetId);
        if (hit) return hit.remark || hit.name || '';
      }
      return '';
    };

    const rememberSessionLabel = (sessionKey, label) => {
      const cleaned = String(label || '').trim();
      if (sessionKey && cleaned) {
        sessionLabels.set(sessionKey, cleaned.slice(0, 80));
      }
    };

    const loadTargets = async (forceRefresh = false) => {
      const now = Date.now();
      const hasFreshCache =
        !forceRefresh && targetsCache.fetchedAt > 0 && now - targetsCache.fetchedAt < TARGETS_CACHE_TTL_MS;
      if (hasFreshCache) {
        return targetsCache;
      }

      const groupMap = new Map();
      const friendMap = new Map();
      const warnings = [];

      if (transport.connected) {
        try {
          const groupRes = await transport.callOptional('get_group_list', {});
          const rawGroups = Array.isArray(groupRes) ? groupRes : groupRes?.groups;
          if (Array.isArray(rawGroups)) {
            for (const g of rawGroups) {
              const id = oneBotStringId(g?.group_id);
              if (!id) continue;
              const name = String(g?.group_name || '').trim() || `群 ${id}`;
              const memberCount = Number.isFinite(Number(g?.member_count)) ? Number(g.member_count) : undefined;
              groupMap.set(id, { id, name, ...(memberCount !== undefined ? { memberCount } : {}) });
              rememberSessionLabel(`qq:group:${id}`, name);
            }
          }
        } catch (err) {
          warnings.push(`群列表拉取失败：${err instanceof Error ? err.message : String(err)}`);
        }

        try {
          const friendRes = await transport.callOptional('get_friend_list', {});
          const rawFriends = Array.isArray(friendRes) ? friendRes : friendRes?.friends;
          if (Array.isArray(rawFriends)) {
            for (const f of rawFriends) {
              const id = oneBotStringId(f?.user_id);
              if (!id) continue;
              const name = String(f?.nickname || '').trim() || `QQ ${id}`;
              const remark = String(f?.remark || '').trim() || undefined;
              friendMap.set(id, { id, name, ...(remark ? { remark } : {}) });
              rememberSessionLabel(`qq:private:${id}`, remark || name);
            }
          }
        } catch (err) {
          warnings.push(`好友列表拉取失败：${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        warnings.push('当前未连接 OneBot 端，仅展示历史会话记录。');
      }

      // Merge any observed sessions so manual/observed targets stay selectable even without list APIs.
      for (const [sessionKey, label] of sessionLabels.entries()) {
        const parsed = parseSessionKey(sessionKey);
        if (parsed.kind === 'group' && !groupMap.has(parsed.targetId)) {
          groupMap.set(parsed.targetId, { id: parsed.targetId, name: label || `群 ${parsed.targetId}` });
        } else if (parsed.kind === 'private' && !friendMap.has(parsed.targetId)) {
          friendMap.set(parsed.targetId, { id: parsed.targetId, name: label || `QQ ${parsed.targetId}` });
        }
      }

      targetsCache = {
        groups: Array.from(groupMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
        friends: Array.from(friendMap.values()).sort((a, b) => (a.remark || a.name).localeCompare(b.remark || b.name, 'zh-CN')),
        fetchedAt: now,
        warning: warnings.length > 0 ? warnings.join('；') : undefined,
      };
      return targetsCache;
    };

    const expireEchoes = () => {
      const now = Date.now();
      for (const [k, exp] of feedbackEchoes) if (exp <= now) feedbackEchoes.delete(k);
      for (const [k, exp] of recallEchoes) if (exp <= now) recallEchoes.delete(k);
    };

    const isFeedbackEcho = (messageId, emojiId, added, userId) => {
      if (!messageId || !emojiId || (userId && transport.selfId && userId !== transport.selfId)) {
        return false;
      }
      return feedbackEchoes.has(`${messageId}:${emojiId}:${added ? 'add' : 'remove'}`);
    };

    const isRecallEcho = (messageId, userId, operatorId) => {
      if (!messageId || !recallEchoes.has(messageId)) return false;
      return Boolean(transport.selfId && (userId === transport.selfId || operatorId === transport.selfId));
    };

    const registerRecallEcho = (messageId) => {
      if (messageId) recallEchoes.set(String(messageId), Date.now() + ECHO_TTL_MS);
    };

    const syncMeta = () => {
      ctx.setRuntimeMeta({
        connected: transport.connected,
        mode,
        paused,
        recentErrors,
        ...(transport.selfId ? { selfId: transport.selfId } : {}),
        ...(transport.nickname ? { nickname: transport.nickname } : {}),
        ...(transport.implementation ? { implementation: transport.implementation } : {}),
        handledMessages,
        activeSessions: ctx.agent.listSessions().length,
      });
    };

    const sendReply = async ({ isGroup, groupId, userId, messageId, text }) => {
      const chunks = splitReplyChunks(text);
      const sourceGroup = !isGroup && userId ? privateSourceGroups.get(String(userId)) : undefined;
      for (let i = 0; i < chunks.length; i += 1) {
        const message = [];
        if (i === 0 && isGroup && replyQuote && messageId !== undefined && messageId !== null) {
          message.push({ type: 'reply', data: { id: String(messageId) } });
        }
        message.push({ type: 'text', data: { text: chunks[i] } });
        if (isGroup) {
          await transport.call('send_group_msg', { group_id: groupId, message });
        } else {
          await transport.call('send_private_msg', {
            user_id: userId,
            ...(sourceGroup ? { group_id: sourceGroup } : {}),
            message,
          });
        }
      }
    };

    const setFeedback = async (isGroup, messageId, set) => {
      if (!isGroup || !processingFeedback || !messageId) return;
      const key = `${messageId}:${FEEDBACK_EMOJI_ID}:${set ? 'add' : 'remove'}`;
      feedbackEchoes.set(key, Date.now() + ECHO_TTL_MS);
      try {
        await transport.callOptional('set_msg_emoji_like', {
          message_id: String(messageId),
          emoji_id: FEEDBACK_EMOJI_ID,
          set,
        });
      } catch {
        feedbackEchoes.delete(key);
      }
    };

    const runAgentReply = async ({ sessionKey, prompt, senderName, images, isGroup, groupId, userId, messageId }) => {
      handledMessages += 1;
      syncMeta();
      const targetType = isGroup ? 'group' : 'private';
      const targetId = isGroup ? oneBotStringId(groupId) : oneBotStringId(userId);
      const started = Date.now();
      const toolNames = [];
      await setFeedback(isGroup, messageId, true);
      try {
        const extraTools = buildOneBotTools({
          transport,
          isGroup,
          groupId: isGroup ? oneBotStringId(groupId) : undefined,
          userId: oneBotStringId(userId),
          selfId: transport.selfId,
          enablePlatformActions,
          enableAdminActions,
          enableRawApi,
          onSelfRecall: registerRecallEcho,
        });
        const result = await ctx.agent.run({
          sessionKey,
          prompt,
          senderName,
          personaId,
          workspacePath,
          allowedTools,
          extraTools,
          ...(images && images.length > 0 ? { images } : {}),
          systemPromptAppend: systemPromptExtra || undefined,
          maxHistoryTurns,
          approvalPolicy: 'deny',
          onEvent: (event) => {
            if (event.type === 'tool_end') {
              if (!toolNames.includes(event.toolName)) toolNames.push(event.toolName);
              recordActivity({
                kind: event.isError ? 'error' : 'tool_call',
                sessionKey,
                targetType,
                targetId,
                senderName,
                summary: `调用工具 ${event.toolName}${event.isError ? '（失败）' : ''}`,
              });
            }
          },
        });
        if (disposed || result.aborted) return;
        syncMeta();
        if (result.memoryRouting && result.memoryRouting.capsuleIds.length > 0) {
          const methodLabel =
            result.memoryRouting.method === 'utility_ai'
              ? 'AI 路由'
              : result.memoryRouting.method === 'local_rules'
                ? '规则路由'
                : '路由';
          recordActivity({
            kind: 'memory_route',
            sessionKey,
            targetType,
            targetId,
            senderName,
            summary: `前置记忆路由（${methodLabel}）：命中 ${result.memoryRouting.capsuleIds.length} 个胶囊 [${result.memoryRouting.capsuleIds.join(', ')}]`,
            durationMs: result.memoryRouting.latencyMs,
          });
        }
        const replyText = result.text.trim();
        if (!replyText) {
          recordActivity({
            kind: 'agent_reply',
            sessionKey,
            targetType,
            targetId,
            senderName,
            summary:
              toolNames.length > 0
                ? `已执行动作（${toolNames.join(', ')}），未发送文本回复`
                : '本轮无文本回复（已静默跳过发送）',
            durationMs: Date.now() - started,
            toolNames,
          });
          return;
        }
        await sendReply({
          isGroup,
          groupId,
          userId,
          messageId,
          text: replyText,
        });
        recordActivity({
          kind: 'agent_reply',
          sessionKey,
          targetType,
          targetId,
          senderName,
          summary: replyText.slice(0, 140),
          detail: replyText,
          durationMs: Date.now() - started,
          toolNames,
        });
      } catch (err) {
        if (disposed) return;
        recentErrors += 1;
        syncMeta();
        const msg = err instanceof Error ? err.message : String(err);
        ctx.log.error(`处理 QQ 消息失败 (${sessionKey})：${msg}`, err);
        recordActivity({
          kind: 'error',
          sessionKey,
          targetType,
          targetId,
          senderName,
          summary: `处理失败：${msg.slice(0, 180)}`,
          detail: msg,
          durationMs: Date.now() - started,
          toolNames,
        });
        await sendReply({
          isGroup,
          groupId,
          userId,
          messageId,
          text: `处理失败：${msg.slice(0, 200)}`,
        }).catch(() => {});
      } finally {
        if (!disposed) {
          await setFeedback(isGroup, messageId, false).catch(() => {});
        }
      }
    };

    const handleNotice = async (event) => {
      expireEchoes();
      const groupId = oneBotStringId(event.group_id);
      const userId = oneBotStringId(event.user_id) ?? oneBotStringId(event.target_id);
      const isGroup = Boolean(groupId);
      if (isGroup && allowedGroups.size > 0 && !allowedGroups.has(groupId)) return;
      if (!isGroup && userId && allowedUsers.size > 0 && !allowedUsers.has(userId)) return;

      const decoded = await decodeOneBotNotice(event, {
        selfId: transport.selfId,
        resolveMemberName,
        capturePokeEvents,
        captureGroupNotices,
        isFeedbackEcho,
        isRecallEcho,
      });
      if (!decoded) return;

      const sessionKey = isGroup
        ? `qq:group:${groupId}`
        : userId
          ? `qq:private:${userId}`
          : '';
      if (!sessionKey) return;

      if (decoded.kind === 'poke' && decoded.pokedBot) {
        const actorName = decoded.actorId
          ? await resolveMemberName(decoded.actorId, groupId)
          : '某成员';
        if (paused) {
          recordActivity({
            kind: 'notice',
            sessionKey,
            targetType: isGroup ? 'group' : 'private',
            targetId: isGroup ? groupId : userId,
            senderName: actorName,
            summary: `[已暂停回复] ${decoded.summary}`,
          });
          return;
        }
        recordActivity({
          kind: 'notice',
          sessionKey,
          targetType: isGroup ? 'group' : 'private',
          targetId: isGroup ? groupId : userId,
          senderName: actorName,
          summary: decoded.summary,
        });
        await runAgentReply({
          sessionKey,
          prompt: `[事件] ${decoded.summary}`,
          senderName: actorName,
          images: [],
          isGroup,
          groupId: event.group_id,
          userId: decoded.actorId ?? event.user_id,
          messageId: undefined,
        });
        return;
      }

      if (passiveGroupContext) {
        ctx.agent.appendContext(sessionKey, `[通知] ${decoded.summary}`, { maxHistoryTurns });
        recordActivity({
          kind: 'notice',
          sessionKey,
          targetType: isGroup ? 'group' : 'private',
          targetId: isGroup ? groupId : userId,
          summary: decoded.summary,
        });
        syncMeta();
      }
    };

    const handleMessage = async (event) => {
      expireEchoes();
      const isGroup = event.message_type === 'group';
      const userId = oneBotStringId(event.user_id);
      const groupId = isGroup ? oneBotStringId(event.group_id) : undefined;
      if (!userId || (transport.selfId && userId === transport.selfId)) return;
      if (isGroup && (!groupId || (allowedGroups.size > 0 && !allowedGroups.has(groupId)))) return;
      if (!isGroup && allowedUsers.size > 0 && !allowedUsers.has(userId)) return;

      if (!isGroup && event.group_id !== undefined && event.group_id !== null) {
        privateSourceGroups.set(userId, oneBotStringId(event.group_id));
      }

      const senderName =
        event.sender?.card?.trim()
        || event.sender?.nickname?.trim()
        || `QQ:${userId}`;
      const sessionKey = isGroup ? `qq:group:${groupId}` : `qq:private:${userId}`;
      const existingGroupName = isGroup ? lookupTargetName('group', groupId) : '';
      if (isGroup) {
        rememberSessionLabel(sessionKey, existingGroupName || sessionLabels.get(sessionKey) || `群 ${groupId}`);
      } else {
        rememberSessionLabel(sessionKey, senderName);
      }

      const decoded = await decodeOneBotMessage(event, {
        transport,
        selfId: transport.selfId,
        resolveMemberName,
        isGroup,
        groupId,
        downloadImages: true,
      });

      let prompt = decoded.text;
      let triggered = true;
      if (triggerMode === 'at_or_private') {
        if (isGroup && !decoded.atSelf) triggered = false;
      } else if (triggerMode === 'prefix') {
        if (!commandPrefix || !prompt.startsWith(commandPrefix)) {
          triggered = false;
        } else {
          prompt = prompt.slice(commandPrefix.length).trim();
        }
      }

      if (!triggered) {
        if (isGroup && passiveGroupContext && prompt) {
          ctx.agent.appendContext(sessionKey, prompt, { senderName, maxHistoryTurns });
          recordActivity({
            kind: 'passive_context',
            sessionKey,
            targetType: 'group',
            targetId: groupId,
            senderName,
            summary: prompt.slice(0, 140),
          });
          syncMeta();
        }
        return;
      }

      if (!prompt && decoded.images.length === 0) return;

      if (paused) {
        if (passiveGroupContext && prompt) {
          ctx.agent.appendContext(sessionKey, prompt, { senderName, maxHistoryTurns });
        }
        recordActivity({
          kind: 'message_in',
          sessionKey,
          targetType: isGroup ? 'group' : 'private',
          targetId: isGroup ? groupId : userId,
          senderName,
          summary: `[已暂停回复] ${prompt || '[图片]'}`,
        });
        syncMeta();
        return;
      }

      recordActivity({
        kind: 'message_in',
        sessionKey,
        targetType: isGroup ? 'group' : 'private',
        targetId: isGroup ? groupId : userId,
        senderName,
        summary: prompt || `[${decoded.images.length} 张图片]`,
        detail: decoded.images.length > 0 ? `${prompt || ''}\n（附带 ${decoded.images.length} 张图片）`.trim() : undefined,
      });

      if (/^\/(reset|clear)\b/i.test(prompt)) {
        ctx.agent.clearSession(sessionKey);
        syncMeta();
        await sendReply({
          isGroup,
          groupId: event.group_id,
          userId: event.user_id,
          messageId: event.message_id,
          text: '已清空当前对话上下文喵~',
        }).catch(() => {});
        return;
      }

      if (/^\/status\b/i.test(prompt)) {
        const impl = transport.implementation
          ? `${transport.implementation.name || 'OneBot'} ${transport.implementation.version || ''}`.trim()
          : '未知协议端';
        await sendReply({
          isGroup,
          groupId: event.group_id,
          userId: event.user_id,
          messageId: event.message_id,
          text: [
            `连接模式：${mode}`,
            `账号：${transport.nickname ? `${transport.nickname} (${transport.selfId})` : transport.selfId || '未知'}`,
            `协议端：${impl}`,
            `已处理消息：${handledMessages} · 活跃会话：${ctx.agent.listSessions().length}`,
          ].join('\n'),
        }).catch(() => {});
        return;
      }

      await runAgentReply({
        sessionKey,
        prompt: prompt || '[图片]',
        senderName,
        images: decoded.images,
        isGroup,
        groupId: event.group_id,
        userId: event.user_id,
        messageId: event.message_id,
      });
    };

    const transport = new OneBotTransport({
      ctx,
      mode,
      wsUrl,
      accessToken,
      onEvent: async (event) => {
        if (event.post_type === 'message') {
          await handleMessage(event);
        } else if (event.post_type === 'notice') {
          await handleNotice(event);
        }
      },
      onStateChange: () => {
        syncMeta();
        recordActivity({
          kind: 'system',
          summary: transport.connected
            ? `OneBot 已连接${transport.selfId ? ` (${transport.selfId})` : ''}`
            : 'OneBot 连接已断开',
        });
      },
    });

    const resolveMemberName = createMemberNameResolver(transport);

    // Public extension route: status summary only (no secrets, messages, or send actions).
    ctx.http.route((app) => {
      app.get('/status', (c) =>
        c.json({
          connected: transport.connected,
          mode,
          selfId: transport.selfId || null,
          nickname: transport.nickname || null,
          implementation: transport.implementation,
          optionalCapabilities: transport.getOptionalCapabilities(),
          handledMessages,
          activeSessions: ctx.agent.listSessions().length,
        }),
      );
    });

    // Private loopback-only console API for the sandboxed WebUI control panel.
    const safeConfig = {
      mode,
      wsUrl,
      personaId: personaId || '',
      workspacePath: workspacePath || '',
      triggerMode,
      commandPrefix,
      allowedGroups: Array.from(allowedGroups),
      allowedUsers: Array.from(allowedUsers),
      allowedTools,
      maxHistoryTurns,
      replyQuote,
      passiveGroupContext,
      processingFeedback,
      capturePokeEvents,
      captureGroupNotices,
      enablePlatformActions,
      enableAdminActions,
      enableRawApi,
      systemPromptExtra,
    };

    ctx.console.route((app) => {
      app.get('/overview', (c) =>
        c.json({
          connected: transport.connected,
          mode,
          wsUrl,
          selfId: transport.selfId || null,
          nickname: transport.nickname || null,
          implementation: transport.implementation,
          optionalCapabilities: transport.getOptionalCapabilities(),
          startedAt,
          handledMessages,
          activeSessions: ctx.agent.listSessions().length,
          recentErrors,
          paused,
          config: safeConfig,
        }),
      );

      app.post('/pause', async (c) => {
        const body = await c.req.json().catch(() => ({}));
        paused = Boolean(body?.paused);
        syncMeta();
        recordActivity({
          kind: 'system',
          summary: paused ? '已在控制台暂停自动回复' : '已在控制台恢复自动回复',
        });
        return c.json({ paused });
      });

      app.get('/targets', async (c) => {
        const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
        const data = await loadTargets(refresh);
        return c.json(data);
      });

      app.get('/sessions', (c) => {
        const summaries = ctx.agent.getSessionSummaries();
        const sessions = summaries.map((s) => {
          const parsed = parseSessionKey(s.sessionKey);
          const resolvedName =
            lookupTargetName(parsed.kind, parsed.targetId)
            || sessionLabels.get(s.sessionKey)
            || (parsed.kind === 'group' ? `群 ${parsed.targetId}` : parsed.kind === 'private' ? `QQ ${parsed.targetId}` : s.sessionKey);
          return {
            sessionKey: s.sessionKey,
            kind: parsed.kind,
            targetId: parsed.targetId,
            label: resolvedName,
            messageCount: s.messageCount,
            lastText: s.lastText,
            updatedAt: s.updatedAt,
          };
        });
        return c.json({ sessions });
      });

      app.get('/sessions/:key', (c) => {
        const sessionKey = decodeURIComponent(c.req.param('key'));
        const parsed = parseSessionKey(sessionKey);
        const label =
          lookupTargetName(parsed.kind, parsed.targetId)
          || sessionLabels.get(sessionKey)
          || sessionKey;
        return c.json({
          sessionKey,
          label,
          messages: ctx.agent.getSessionMessages(sessionKey),
        });
      });

      app.delete('/sessions/:key', (c) => {
        const sessionKey = decodeURIComponent(c.req.param('key'));
        ctx.agent.clearSession(sessionKey);
        syncMeta();
        recordActivity({
          kind: 'system',
          sessionKey,
          summary: `已清空会话上下文：${sessionLabels.get(sessionKey) || sessionKey}`,
        });
        return c.json({ ok: true });
      });

      app.delete('/sessions', (c) => {
        const keys = ctx.agent.listSessions();
        for (const key of keys) {
          ctx.agent.clearSession(key);
        }
        syncMeta();
        recordActivity({
          kind: 'system',
          summary: `已清空全部会话上下文（${keys.length} 个）`,
        });
        return c.json({ ok: true, cleared: keys.length });
      });

      app.post('/send', async (c) => {
        const body = await c.req.json().catch(() => null);
        const targetType = body?.targetType === 'private' ? 'private' : body?.targetType === 'group' ? 'group' : '';
        const targetId = oneBotStringId(body?.targetId);
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!targetType || !targetId || !text) {
          return c.json({ error: '请填写目标类型、目标群号/QQ 号和消息内容。' }, 400);
        }
        if (!transport.connected) {
          return c.json({ error: '当前未连接到 OneBot 协议端，无法发送消息。' }, 409);
        }
        const numericId = /^\d+$/.test(targetId) ? Number(targetId) : targetId;
        const sessionKey = targetType === 'group' ? `qq:group:${targetId}` : `qq:private:${targetId}`;
        try {
          await sendReply({
            isGroup: targetType === 'group',
            groupId: targetType === 'group' ? numericId : undefined,
            userId: targetType === 'private' ? numericId : undefined,
            messageId: undefined,
            text,
          });
          recordActivity({
            kind: 'message_out',
            sessionKey,
            targetType,
            targetId,
            summary: text.slice(0, 140),
            detail: text,
          });
          return c.json({ ok: true });
        } catch (err) {
          recentErrors += 1;
          syncMeta();
          const msg = err instanceof Error ? err.message : String(err);
          recordActivity({
            kind: 'error',
            sessionKey,
            targetType,
            targetId,
            summary: `主动发送失败：${msg.slice(0, 160)}`,
          });
          return c.json({ error: msg }, 502);
        }
      });

      app.get('/activity', (c) => {
        const kindFilter = String(c.req.query('kind') || '').trim();
        const limitRaw = Number.parseInt(String(c.req.query('limit') || '100'), 10);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(MAX_ACTIVITY, limitRaw)) : 100;
        let filtered = activity;
        if (kindFilter && kindFilter !== 'all') {
          filtered = activity.filter((item) => {
            if (kindFilter === 'message') {
              return item.kind === 'message_in' || item.kind === 'agent_reply' || item.kind === 'message_out';
            }
            if (kindFilter === 'passive') return item.kind === 'passive_context';
            if (kindFilter === 'notice') return item.kind === 'notice';
            if (kindFilter === 'tool') return item.kind === 'tool_call';
            if (kindFilter === 'memory') return item.kind === 'memory_route';
            if (kindFilter === 'error') return item.kind === 'error';
            return item.kind === kindFilter;
          });
        }
        return c.json({ activity: filtered.slice(-limit).reverse() });
      });
    });

    recordActivity({
      kind: 'system',
      summary: `OneBot v11 插件已初始化（模式：${mode}）`,
    });
    transport.start();
    syncMeta();

    ctx.onDispose(async () => {
      disposed = true;
      await transport.stop();
      syncMeta();
    });
  },
};
