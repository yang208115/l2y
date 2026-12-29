import type { SettingsNavigateOptions, SettingsTab } from './types.js';

export type SearchResultKind =
  | 'theme'
  | 'sound'
  | 'pets'
  | 'default_persona'
  | 'default_approval_mode'
  | 'openai_key'
  | 'openai_base_url'
  | 'anthropic_key'
  | 'google_key'
  | 'agy_quota_circuit_breaker'
  | 'max_handoffs'
  | 'jump';

export interface SettingsSearchEntry {
  id: string;
  tab: SettingsTab;
  categoryLabel: string;
  title: string;
  description: string;
  keywords: string[];
  kind: SearchResultKind;
  navigateOptions?: SettingsNavigateOptions;
}

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = [
  {
    id: 'general-theme',
    tab: 'General',
    categoryLabel: '通用',
    title: '外观主题',
    description: '切换暖米白（浅色）与深咖（深色）配色，即时生效并与侧栏同步',
    keywords: ['主题', '外观', '深色', '浅色', '暗黑', '暖米白', '深咖', 'theme', 'dark', 'light'],
    kind: 'theme',
  },
  {
    id: 'general-sound',
    tab: 'General',
    categoryLabel: '通用',
    title: '通知音效',
    description: '控制工具审批、提问及任务完成时的提示音开关并支持试听',
    keywords: ['提示音', '音效', '声音', '静音', '通知', '试听', 'sound', 'audio', 'notification'],
    kind: 'sound',
  },
  {
    id: 'general-pets',
    tab: 'General',
    categoryLabel: '通用',
    title: '网页像素伙伴',
    description: '开关全屏漫步的 Codex 风格像素宠物、暂停动作或召唤更多小伙伴',
    keywords: [
      '宠物',
      '小宠物',
      '桌宠',
      '像素',
      '智能伙伴',
      '伙伴',
      '芙宁娜',
      '茜特菈莉',
      '奶奶',
      '艾玛',
      '雪莉',
      '芙提雅',
      '娜娜莉',
      '安魂曲',
      '咲希',
      'pet',
      'pets',
      'companion',
    ],
    kind: 'pets',
  },
  {
    id: 'general-default-persona',
    tab: 'General',
    categoryLabel: '通用',
    title: '新对话默认人设',
    description: '设置新建会话时默认启用的个人助手人设与模型',
    keywords: ['默认人设', '人设', '默认', '新对话', '助手', 'default', 'persona'],
    kind: 'default_persona',
  },
  {
    id: 'general-default-approval-mode',
    tab: 'General',
    categoryLabel: '通用',
    title: '新对话默认审批模式',
    description: '设置新建会话默认使用的工具审批策略（手动审批 / AI 安全风控 / 自动批准）',
    keywords: [
      '审批',
      '默认审批',
      '审批模式',
      '手动审批',
      '风控',
      '安全风控',
      'ai风控',
      '自动批准',
      '新对话',
      'approval',
      'ai_guard',
      'safety',
      'auto',
      'manual',
    ],
    kind: 'default_approval_mode',
  },
  {
    id: 'general-remote-access',
    tab: 'General',
    categoryLabel: '通用',
    title: '私有网直连（Tailscale / Headscale）',
    description: '在网页中配置并即时启停 Tailscale / Headscale 私有网卡监听与受信任来源白名单，存入本地数据库',
    keywords: [
      '远程',
      '直连',
      '内网',
      '私有网',
      '组网',
      'tailscale',
      'headscale',
      '白名单',
      'trusted',
      'remote',
      'origins',
      '100.64',
    ],
    kind: 'jump',
  },
  {
    id: 'general-share-proxy',
    tab: 'General',
    categoryLabel: '通用',
    title: '外部 AI 分享与反代',
    description: '配置公网反代域名，让 Gemini 任务模式或外部访客通过 /s/* 上传文件并 @ 本地 Agent',
    keywords: ['分享', '外部', 'gemini', '反代', '域名', 'nginx', 'caddy', 'tunnel', 'share', 'upload', 'glb'],
    kind: 'jump',
  },
  {
    id: 'provider-siwc',
    tab: 'API & Models',
    categoryLabel: '接口与模型',
    title: 'ChatGPT OAuth (订阅授权与用量)',
    description: '登录 ChatGPT Plus / Pro 订阅，查看实时额度、重置时间，并启用订阅联网搜索与图片生成',
    keywords: [
      'chatgpt',
      'oauth',
      'siwc',
      'codex',
      '订阅',
      '登录',
      '授权',
      'plus',
      'pro',
      '模型',
      '用量',
      '额度',
      '查用量',
      'quota',
      'usage',
      '联网搜索',
      '网页读取',
      'web_search',
      '图片生成',
      '生图',
      '画图',
      'image',
    ],
    kind: 'jump',
    navigateOptions: { providerChannel: 'chatgpt-oauth' },
  },
  {
    id: 'provider-openai-key',
    tab: 'API & Models',
    categoryLabel: '接口与模型',
    title: 'OpenAI / 兼容接口密钥 (OPENAI_API_KEY)',
    description: '本地 SQLite 覆盖密钥或回退服务端环境变量，支持连通性测试',
    keywords: ['openai', 'api', 'key', '密钥', '接口', '兼容', 'token', 'sk'],
    kind: 'openai_key',
    navigateOptions: { providerChannel: 'openai' },
  },
  {
    id: 'provider-openai-base-url',
    tab: 'API & Models',
    categoryLabel: '接口与模型',
    title: 'OpenAI 接口地址 (OPENAI_BASE_URL)',
    description: '配置第三方代理、Ollama 或自定义 OpenAI 兼容服务端点',
    keywords: ['base', 'url', 'baseurl', 'openai_base_url', '代理', '地址', '兼容', 'endpoint', 'ollama'],
    kind: 'openai_base_url',
    navigateOptions: { providerChannel: 'openai' },
  },
  {
    id: 'provider-anthropic-key',
    tab: 'API & Models',
    categoryLabel: '接口与模型',
    title: 'Anthropic 密钥 (ANTHROPIC_API_KEY)',
    description: '配置 Claude 系列模型 API Key 或回退环境变量',
    keywords: ['anthropic', 'claude', 'api', 'key', '密钥', '接口'],
    kind: 'anthropic_key',
    navigateOptions: { providerChannel: 'anthropic' },
  },
  {
    id: 'provider-google-key',
    tab: 'API & Models',
    categoryLabel: '接口与模型',
    title: 'Google Gemini 密钥 (GOOGLE_GENERATIVE_AI_API_KEY)',
    description: '配置 Gemini 系列模型 API Key 或回退环境变量',
    keywords: ['google', 'gemini', 'api', 'key', '密钥', '接口'],
    kind: 'google_key',
    navigateOptions: { providerChannel: 'google' },
  },
  {
    id: 'utility-ai',
    tab: 'Utility AI',
    categoryLabel: '辅助 AI',
    title: '专业辅助 AI（翻译、标题与风控复审）',
    description: '配置专用模型自动翻译 AI 思考过程、Agy 输出计划、生成会话标题，并在 AI 安全风控转人工时结合上下文二次复审',
    keywords: [
      '辅助',
      '专业ai',
      '翻译',
      '思考',
      '计划',
      '标题',
      '会话标题',
      '自动标题',
      '风控',
      '复审',
      '安全风控',
      '审批',
      'ai_guard',
      'safety',
      'agy',
      'codex',
      'personal',
      'plan',
      'reasoning',
      'translate',
      'title',
      'utility',
    ],
    kind: 'jump',
  },
  {
    id: 'personas-manage',
    tab: 'Personas',
    categoryLabel: '人设',
    title: '人设编辑与工具权限',
    description: '配置头像、系统提示词、服务商/模型、采样参数及分组工具权限',
    keywords: ['人设', '提示词', 'prompt', '模型', 'temperature', '工具', '权限', 'persona'],
    kind: 'jump',
  },
  {
    id: 'collab-agy-quota-breaker',
    tab: 'Collaborators',
    categoryLabel: '协作者',
    title: 'Antigravity 5 小时额度熔断',
    description: '当 @agy 对应模型分组的 5 小时剩余额度低于阈值时自动掐断当前任务（默认 5%）',
    keywords: [
      'agy',
      'antigravity',
      '熔断',
      '额度',
      '5h',
      '5小时',
      '掐断',
      '自动停止',
      '限额',
      'quota',
      'circuit',
      'breaker',
    ],
    kind: 'agy_quota_circuit_breaker',
  },
  {
    id: 'collab-handoffs',
    tab: 'Collaborators',
    categoryLabel: '协作者',
    title: '协作者自动接力上限',
    description: '控制聊天室内 @personal / @codex / @agy 连续自动互叫接力次数',
    keywords: ['接力', '协作者', 'handoff', 'maxhandoffs', '连续', '次数', 'codex', 'agy'],
    kind: 'max_handoffs',
  },
  {
    id: 'collab-status',
    tab: 'Collaborators',
    categoryLabel: '协作者',
    title: '本地智能体状态 (@personal / @codex / @agy)',
    description: '查看各协作者适配器连接状态与版本信息',
    keywords: ['codex', 'agy', 'personal', '状态', '健康', '协作者', '智能体'],
    kind: 'jump',
  },
  {
    id: 'collab-agy-usage',
    tab: 'Collaborators',
    categoryLabel: '协作者',
    title: 'Antigravity 额度预览 (@agy)',
    description: '查看 Gemini 与 Claude / GPT 分组的周限额、5 小时限额剩余百分比与重置倒计时',
    keywords: ['agy', 'antigravity', '额度', '用量', '配额', '限额', 'quota', 'usage', 'weekly', '5h'],
    kind: 'jump',
  },
  {
    id: 'collab-codex-hook',
    tab: 'Collaborators',
    categoryLabel: '协作者',
    title: 'Codex Hook 配置',
    description: '只读查看并复制将 Codex 权限审批接入当前聊天室的 Hook JSON',
    keywords: ['codex', 'hook', '审批', 'json', '协作者'],
    kind: 'jump',
  },
  {
    id: 'skills-manage',
    tab: 'Skills',
    categoryLabel: '技能',
    title: '技能管理 (SKILL.md)',
    description: '管理全局、工作区及本地发现的渐进式技能指令，支持 /slug 激活',
    keywords: ['技能', 'skill', 'skills', 'markdown', '导入', '扫描', '斜杠'],
    kind: 'jump',
  },
  {
    id: 'mcp-manage',
    tab: 'MCP',
    categoryLabel: 'MCP',
    title: 'MCP 工具服务',
    description: '配置并测试 stdio / Streamable HTTP / SSE 协议外部工具服务',
    keywords: ['mcp', 'stdio', 'http', 'sse', '工具', 'json', '导入', '测试'],
    kind: 'jump',
  },
  {
    id: 'extensions-plugins',
    tab: 'Plugins',
    categoryLabel: '插件',
    title: '本地声明式插件',
    description: '从本地目录预览、安装、按工作区启停或卸载声明式技能插件',
    keywords: ['插件', 'plugin', 'plugins', '扩展', '安装', '工作区', '冲突'],
    kind: 'jump',
  },
  {
    id: 'memory-manage',
    tab: 'Memory',
    categoryLabel: '长期记忆',
    title: '长期记忆与三层个人记忆包 (L0/L1/L2)',
    description: '配置可迁移记忆包目录与导入、浏览 L1 胶囊与待合并 inbox 提案，或检索、置顶、编辑工作区记忆',
    keywords: [
      '记忆',
      '长期记忆',
      'memory',
      '置顶',
      '偏好',
      '约定',
      '记忆包',
      '画像',
      '胶囊',
      '归档',
      '提案',
      'inbox',
      'capsule',
      'archive',
      'l0',
      'l1',
      'l2',
    ],
    kind: 'jump',
  },
];

export const SEARCH_SUGGESTION_CHIPS: ReadonlyArray<string> = [
  '主题',
  '提示音',
  '宠物',
  '风控',
  '翻译',
  '密钥',
  '接力',
  'Codex',
  'MCP',
  '记忆',
  '默认人设',
];

export function matchSettingsSearch(
  entries: ReadonlyArray<SettingsSearchEntry>,
  rawQuery: string,
): SettingsSearchEntry[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ entry: SettingsSearchEntry; score: number }> = [];

  for (const entry of entries) {
    const titleLower = entry.title.toLowerCase();
    const catLower = entry.categoryLabel.toLowerCase();
    const descLower = entry.description.toLowerCase();
    const kwLower = entry.keywords.map((k) => k.toLowerCase());
    const combined = `${titleLower} ${catLower} ${descLower} ${kwLower.join(' ')}`;

    if (!tokens.every((token) => combined.includes(token))) {
      continue;
    }

    let score = 0;
    for (const token of tokens) {
      if (titleLower.includes(token)) score += 10;
      if (kwLower.some((kw) => kw === token)) score += 9;
      else if (kwLower.some((kw) => kw.includes(token))) score += 6;
      if (catLower.includes(token)) score += 4;
      if (descLower.includes(token)) score += 2;
    }
    scored.push({ entry, score });
  }

  return scored.sort((a, b) => b.score - a.score).map((item) => item.entry);
}
