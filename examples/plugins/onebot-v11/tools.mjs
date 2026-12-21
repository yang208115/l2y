import { OneBotActionError, oneBotStringId } from './transport.mjs';

const RAW_API_BLACKLIST = new Set([
  'set_restart',
  'clean_cache',
  'set_login_info',
  'set_self_profile',
  'set_self_nickname',
  'set_self_remark',
]);

function safeStringify(value) {
  if (value === undefined || value === null) return 'OK';
  if (typeof value === 'string') return value || 'OK';
  try {
    return JSON.stringify(value).slice(0, 2000);
  } catch {
    return 'OK';
  }
}

function wrapAction(fn) {
  return async (input) => {
    try {
      return await fn(input && typeof input === 'object' ? input : {});
    } catch (err) {
      if (err instanceof OneBotActionError) {
        return `ERROR (${err.kind}): ${err.message}`;
      }
      return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
}

/**
 * Builds OneBot v11 platform tools (pure JSON Schema, zero external deps) scoped to the
 * active QQ group or private session.
 */
export function buildOneBotTools(options) {
  const {
    transport,
    isGroup,
    groupId,
    userId,
    selfId,
    enablePlatformActions,
    enableAdminActions,
    enableRawApi,
    onSelfRecall,
  } = options;

  const tools = {};
  const targetUser = (input) => oneBotStringId(input.user_id) ?? oneBotStringId(userId);

  if (enablePlatformActions) {
    tools.qq_poke = {
      description: '在当前 QQ 会话中戳一戳指定成员（不填 user_id 则默认戳当前发送者）。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: '目标 QQ 号' },
        },
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = targetUser(input);
        if (!uid) return 'ERROR: 缺少目标 user_id。';
        await transport.callOptional('send_poke', {
          user_id: uid,
          ...(isGroup && groupId ? { group_id: groupId } : {}),
        });
        return `已戳一戳 QQ:${uid}。`;
      }),
    };

    tools.qq_like = {
      description: '为指定 QQ 用户的资料卡点赞（1~10 次）。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: '目标 QQ 号' },
          times: { type: 'integer', minimum: 1, maximum: 10, description: '点赞次数（1~10）' },
        },
        required: ['times'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = targetUser(input);
        const times = Math.floor(Number(input.times));
        if (!uid) return 'ERROR: 缺少目标 user_id。';
        if (!Number.isFinite(times) || times < 1 || times > 10) {
          return 'ERROR: times 必须是 1~10 的整数。';
        }
        await transport.callOptional('send_like', {
          user_id: uid,
          times,
          ...(isGroup && groupId ? { group_id: groupId } : {}),
        });
        return `已为 QQ:${uid} 点赞 ${times} 次。`;
      }),
    };

    if (isGroup && groupId) {
      tools.qq_react = {
        description: '使用 QQ 表情编号对群聊消息添加或移除表情回应。',
        inputSchema: {
          type: 'object',
          properties: {
            message_id: { type: 'string', description: '消息 ID' },
            emoji_id: { type: 'string', description: 'QQ 表情数字编号' },
            remove: { type: 'boolean', description: '是否取消回应' },
          },
          required: ['message_id', 'emoji_id'],
          additionalProperties: false,
        },
        execute: wrapAction(async (input) => {
          const messageId = oneBotStringId(input.message_id);
          const emojiId = oneBotStringId(input.emoji_id);
          if (!messageId || !emojiId || !/^\d{1,8}$/u.test(emojiId)) {
            return 'ERROR: message_id 无效或 emoji_id 不是数字编号。';
          }
          await transport.callOptional('set_msg_emoji_like', {
            message_id: messageId,
            emoji_id: emojiId,
            set: input.remove !== true,
          });
          return `已${input.remove === true ? '移除' : '添加'}表情回应(${emojiId})。`;
        }),
      };

      tools.qq_group_sign_in = {
        description: '在当前 QQ 群执行群打卡（自动兼容 set_group_sign / send_group_sign）。',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        execute: wrapAction(async () => {
          try {
            await transport.callOptional('set_group_sign', { group_id: groupId });
          } catch (err) {
            if (!(err instanceof OneBotActionError) || err.kind !== 'unsupported') throw err;
            await transport.callOptional('send_group_sign', { group_id: groupId });
          }
          return '已完成群打卡。';
        }),
      };

      tools.qq_get_group_members = {
        description: '获取当前 QQ 群成员列表摘要（群名片/昵称、QQ 号、角色）。',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回人数，默认 30' },
          },
          additionalProperties: false,
        },
        execute: wrapAction(async (input) => {
          const limit = Math.min(100, Math.max(1, Math.floor(Number(input.limit ?? 30))));
          const list = await transport.call('get_group_member_list', { group_id: groupId });
          if (!Array.isArray(list)) return '未获取到群成员列表。';
          const lines = list.slice(0, limit).map((m) => {
            const name = (m?.card && String(m.card).trim()) || (m?.nickname && String(m.nickname).trim()) || '群成员';
            const role = m?.role ? ` [${m.role}]` : '';
            return `- ${name} (${m?.user_id})${role}`;
          });
          return `共 ${list.length} 名成员（展示前 ${lines.length} 名）：\n${lines.join('\n')}`;
        }),
      };
    }

    tools.qq_send_forward = {
      description: '把多段文字打包成一条合并转发消息发到当前 QQ 会话（1~50 段）。',
      inputSchema: {
        type: 'object',
        properties: {
          nodes: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '节点署名（可选）' },
                text: { type: 'string', description: '节点文本内容' },
              },
              required: ['text'],
              additionalProperties: false,
            },
          },
        },
        required: ['nodes'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const rawNodes = Array.isArray(input.nodes) ? input.nodes : [];
        const nodes = rawNodes
          .filter((n) => n && typeof n.text === 'string' && n.text.trim())
          .slice(0, 50);
        if (nodes.length === 0) return 'ERROR: nodes 至少需要 1 段非空文本。';
        const uin = selfId || '10000';
        const messages = nodes.map((node) => ({
          type: 'node',
          data: {
            name: (typeof node.name === 'string' && node.name.trim()) || '消息',
            uin,
            content: [{ type: 'text', data: { text: node.text } }],
          },
        }));
        const res = await transport.callOptional(
          isGroup ? 'send_group_forward_msg' : 'send_private_forward_msg',
          {
            ...(isGroup && groupId ? { group_id: groupId } : { user_id: userId }),
            messages,
          },
        );
        return `已发送合并转发（${nodes.length} 段）：${safeStringify(res)}`;
      }),
    };

    tools.qq_recall_message = {
      description: '撤回指定 message_id 的消息（通常仅限机器人自己发出的消息或有权限的群消息）。',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: '要撤回的消息 ID' },
        },
        required: ['message_id'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const messageId = oneBotStringId(input.message_id);
        if (!messageId) return 'ERROR: 缺少有效 message_id。';
        onSelfRecall?.(messageId);
        await transport.call('delete_msg', { message_id: messageId });
        return `已撤回消息 #${messageId}。`;
      }),
    };
  }

  if (enableAdminActions && isGroup && groupId) {
    tools.qq_mute_member = {
      description: '禁言当前群成员（seconds=0 表示解除禁言，上限 30 天）。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          seconds: { type: 'integer', minimum: 0, maximum: 2_592_000 },
        },
        required: ['user_id', 'seconds'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = oneBotStringId(input.user_id);
        const seconds = Math.floor(Number(input.seconds));
        if (!uid || !Number.isFinite(seconds) || seconds < 0 || seconds > 2_592_000) {
          return 'ERROR: 参数无效。';
        }
        await transport.callOptional('set_group_ban', {
          group_id: groupId,
          user_id: uid,
          duration: seconds,
        });
        return seconds === 0 ? `已解除 QQ:${uid} 的禁言。` : `已禁言 QQ:${uid} ${seconds} 秒。`;
      }),
    };

    tools.qq_kick_member = {
      description: '将成员移出当前群。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          reject_rejoin: { type: 'boolean' },
        },
        required: ['user_id'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = oneBotStringId(input.user_id);
        if (!uid) return 'ERROR: 缺少 user_id。';
        await transport.callOptional('set_group_kick', {
          group_id: groupId,
          user_id: uid,
          reject_add_request: input.reject_rejoin === true,
        });
        return `已将 QQ:${uid} 移出群聊。`;
      }),
    };

    tools.qq_set_member_card = {
      description: '修改当前群成员的群名片。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          card: { type: 'string' },
        },
        required: ['user_id', 'card'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = oneBotStringId(input.user_id);
        if (!uid || typeof input.card !== 'string') return 'ERROR: 参数无效。';
        await transport.callOptional('set_group_card', {
          group_id: groupId,
          user_id: uid,
          card: input.card,
        });
        return `已将 QQ:${uid} 的群名片设置为「${input.card}」。`;
      }),
    };

    tools.qq_set_essence = {
      description: '将群消息设为精华或取消精华。',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          remove: { type: 'boolean' },
        },
        required: ['message_id'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const messageId = oneBotStringId(input.message_id);
        if (!messageId) return 'ERROR: 缺少 message_id。';
        await transport.callOptional(
          input.remove === true ? 'delete_essence_msg' : 'set_essence_msg',
          { message_id: messageId },
        );
        return `已${input.remove === true ? '取消' : '设为'}精华消息 #${messageId}。`;
      }),
    };

    tools.qq_send_group_notice = {
      description: '在当前群发布一条群公告。',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        if (typeof input.content !== 'string' || !input.content.trim()) {
          return 'ERROR: 公告内容不能为空。';
        }
        await transport.callOptional('_send_group_notice', {
          group_id: groupId,
          content: input.content,
        });
        return '已发布群公告。';
      }),
    };

    tools.qq_mute_all = {
      description: '开启或关闭当前群的全员禁言。',
      inputSchema: {
        type: 'object',
        properties: {
          enable: { type: 'boolean' },
        },
        required: ['enable'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        await transport.callOptional('set_group_whole_ban', {
          group_id: groupId,
          enable: input.enable === true,
        });
        return `已${input.enable === true ? '开启' : '关闭'}全员禁言。`;
      }),
    };

    tools.qq_set_group_name = {
      description: '修改当前群名称。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        if (typeof input.name !== 'string' || !input.name.trim()) {
          return 'ERROR: 群名不能为空。';
        }
        await transport.callOptional('set_group_name', {
          group_id: groupId,
          group_name: input.name.trim(),
        });
        return `已将群名修改为「${input.name.trim()}」。`;
      }),
    };

    tools.qq_set_member_title = {
      description: '设置成员专属头衔（需机器人是群主；title 为空表示取消）。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['user_id', 'title'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = oneBotStringId(input.user_id);
        if (!uid || typeof input.title !== 'string') return 'ERROR: 参数无效。';
        await transport.callOptional('set_group_special_title', {
          group_id: groupId,
          user_id: uid,
          special_title: input.title,
          duration: -1,
        });
        return `已设置 QQ:${uid} 的群头衔。`;
      }),
    };

    tools.qq_set_member_admin = {
      description: '设置或取消群管理员身份（需机器人是群主）。',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          enable: { type: 'boolean' },
        },
        required: ['user_id', 'enable'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const uid = oneBotStringId(input.user_id);
        if (!uid || typeof input.enable !== 'boolean') return 'ERROR: 参数无效。';
        await transport.callOptional('set_group_admin', {
          group_id: groupId,
          user_id: uid,
          enable: input.enable,
        });
        return `已${input.enable ? '设为' : '取消'} QQ:${uid} 的管理员身份。`;
      }),
    };
  }

  if (enableRawApi) {
    tools.qq_raw_api = {
      description: '直接调用受控 OneBot 11 API（禁止重启、清缓存、修改账号资料等危险接口）。',
      inputSchema: {
        type: 'object',
        properties: {
          api: { type: 'string', description: 'OneBot 11 action 名称' },
          params: { type: 'object', description: 'action 参数对象', additionalProperties: true },
        },
        required: ['api'],
        additionalProperties: false,
      },
      execute: wrapAction(async (input) => {
        const api = typeof input.api === 'string' ? input.api.trim() : '';
        if (!api) return 'ERROR: api 不能为空。';
        if (RAW_API_BLACKLIST.has(api)) {
          return `ERROR: 禁止调用会修改连接或账号状态的 API：${api}`;
        }
        const params =
          input.params && typeof input.params === 'object' && !Array.isArray(input.params)
            ? { ...input.params }
            : {};
        if (isGroup && groupId && !('group_id' in params)) {
          params.group_id = groupId;
        }
        const res = await transport.callOptional(api, params);
        return safeStringify(res);
      }),
    };
  }

  return tools;
}
