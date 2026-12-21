import type { LucideIcon } from 'lucide-react';
import {
  Bot,
  Brain,
  KeyRound,
  Languages,
  Package,
  Plug,
  SlidersHorizontal,
  Sparkles,
  Users,
  Wand2,
} from 'lucide-react';

export const SETTINGS_TABS = [
  'General',
  'API & Models',
  'Utility AI',
  'Personas',
  'Agents',
  'Collaborators',
  'Skills',
  'Plugins',
  'MCP',
  'Memory',
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export type ProviderChannelId = 'chatgpt-oauth' | 'openai' | 'anthropic' | 'google';

export interface SettingsSubView {
  title: string;
  onBack: () => void;
}

export interface SettingsNavigateOptions {
  providerChannel?: ProviderChannelId;
  personaId?: string;
}

export interface SettingsNavItem {
  id: SettingsTab;
  label: string;
  description: string;
  Icon: LucideIcon;
}

export interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    id: 'common',
    label: '常用',
    items: [
      {
        id: 'General',
        label: '通用',
        description: '外观主题、通知音效、网页像素伙伴、新对话默认人设与审批模式',
        Icon: SlidersHorizontal,
      },
      {
        id: 'API & Models',
        label: '接口与模型',
        description: 'ChatGPT OAuth 订阅授权、API 密钥与连接测试',
        Icon: KeyRound,
      },
      {
        id: 'Utility AI',
        label: '辅助 AI',
        description: '专用翻译模型、思考/计划自动翻译与计划后自动生成会话标题',
        Icon: Languages,
      },
    ],
  },
  {
    id: 'agents',
    label: '智能体',
    items: [
      {
        id: 'Personas',
        label: '人设',
        description: '个人助手身份、模型配置与能力边界',
        Icon: Sparkles,
      },
      {
        id: 'Agents',
        label: '自定义 Agent',
        description: '配置可被主助手委派或 @ 召唤的子智能体',
        Icon: Bot,
      },
      {
        id: 'Collaborators',
        label: '协作者',
        description: '本地 Codex / AGY 状态、自动接力上限与 Hook',
        Icon: Users,
      },
    ],
  },
  {
    id: 'extensions',
    label: '扩展与记忆',
    items: [
      {
        id: 'Skills',
        label: '技能',
        description: '管理全局、工作区与本地 SKILL.md 技能目录',
        Icon: Wand2,
      },
      {
        id: 'Plugins',
        label: '插件',
        description: '从本地目录安装声明式插件并按工作区启停',
        Icon: Package,
      },
      {
        id: 'MCP',
        label: 'MCP',
        description: '连接外部 stdio / HTTP / SSE 工具服务',
        Icon: Plug,
      },
      {
        id: 'Memory',
        label: '长期记忆',
        description: '查看、置顶与管理跨会话偏好与项目约定',
        Icon: Brain,
      },
    ],
  },
];

export const SETTINGS_TAB_META: Record<SettingsTab, SettingsNavItem> = SETTINGS_NAV_GROUPS.reduce(
  (acc, group) => {
    for (const item of group.items) {
      acc[item.id] = item;
    }
    return acc;
  },
  {} as Record<SettingsTab, SettingsNavItem>,
);
