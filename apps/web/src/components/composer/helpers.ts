import type {
  AgentKind,
  AgentSlashCommand,
  AgyCapabilities,
  AgyUsageSnapshot,
  ApprovalMode,
  Artifact,
  CodexCapabilities,
  LiveSpeedReading,
  Persona,
  PluginAgent,
  QueuedMessage,
  ReasoningEffort,
  Room,
  Skill,
  SlashCommandCategory,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
} from '@l2y/shared';
import {
  BookOpen,
  CodeXml,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Lightbulb,
  PenLine,
  TerminalSquare,
} from 'lucide-react';
import {
  filterAndRankSlashCommands,
  formatCommandDisplay,
  formatCommandInsert,
  type ComposerAutocompleteContext,
} from '../../slashCommands.js';

export interface MessageComposerProps {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  skills?: Skill[];
  pluginAgents?: PluginAgent[];
  selectedAgent: AgentKind;
  onSelectAgent: (agent: AgentKind) => void;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  agyCaps?: AgyCapabilities;
  agyLoading?: boolean;
  agyUsage?: AgyUsageSnapshot | null;
  agyUsageLoading?: boolean;
  agyUsageError?: string;
  codexCaps?: CodexCapabilities;
  codexLoading?: boolean;
  approvalMode?: ApprovalMode;
  onChangeApprovalMode?: (next: ApprovalMode) => Promise<void> | void;
  onAskBtw?: (question: string, targetAgent: AgentKind) => Promise<void>;
  empty: boolean;
  artifacts: Artifact[];
  onSettings: () => void;
  onOpenSessionSettings?: () => void;
  onOpenGlobalStats?: () => void;
  contextRefreshSeq?: number;
  statsRefreshSeq?: number;
  liveSpeed?: LiveSpeedReading | null;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  onOpenMemory: () => void;
  onOpenCollaborators: () => void;
  onBind: () => void;
  onChangeReasoningEffort?: (effort: ReasoningEffort | '') => Promise<void>;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onUpdateAgyConfig?: (input: UpdateAgyConfigInput) => Promise<void>;
  onLoadAgyUsage?: (refresh?: boolean) => Promise<void>;
  onLoadCodexCapabilities?: (refresh?: boolean) => Promise<void>;
  onUpdateCodexConfig: (input: UpdateCodexConfigInput) => Promise<void>;
  onCancel?: () => Promise<void>;
  runningAgent?: AgentKind;
  queuedMessages?: QueuedMessage[];
  onEnqueue?: (
    content: string,
    targetAgent: AgentKind | undefined,
    artifactIds: string[],
    files: File[],
  ) => Promise<void>;
  onSendQueuedNow?: (queuedId: string) => Promise<void>;
  onEditQueued?: (queuedId: string, content: string) => Promise<void>;
  onDeleteQueued?: (queuedId: string) => Promise<void>;
  restoreDraft?: { id: number; content: string; artifactIds: string[] };
  onSend: (
    content: string,
    targetAgent: AgentKind | undefined,
    artifactIds: string[],
    files: File[],
  ) => Promise<void>;
}

export interface PendingFile {
  id: string;
  file: File;
  previewUrl?: string;
}

export interface AutocompleteItem {
  key: string;
  value: string;
  title: string;
  hint?: string;
  subtitle?: string;
  category?: SlashCommandCategory;
  source?: string;
}

export const SAFE_PREVIEW_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function normalizePastedFile(file: File, index: number): File {
  const name = file.name.trim();
  const isGenericImage = !name || /^image\.(png|jpe?g|webp|gif)$/i.test(name);
  if (!isGenericImage) return file;
  const now = new Date();
  const stamp = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  const extMatch = /\.([a-z0-9]+)$/i.exec(name) || /image\/(png|jpeg|webp|gif)/i.exec(file.type);
  const ext = extMatch ? extMatch[1].replace('jpeg', 'jpg') : 'bin';
  const nextName = file.type.startsWith('image/')
    ? `pasted-image-${stamp}-${index + 1}.${ext}`
    : `pasted-file-${stamp}-${index + 1}.${ext}`;
  return new File([file], nextName, { type: file.type, lastModified: file.lastModified });
}

export const chatStarters = [
  [PenLine, '撰写文案', '润色笔记、文档或清晰的消息。', '请帮我起草 '],
  [Lightbulb, '头脑风暴', '发散思路、权衡方案与梳理结构。', '请帮我头脑风暴一下：'],
  [BookOpen, '通俗讲解', '循序渐进拆解一个概念。', '请一步步给我讲清楚：'],
  [CodeXml, '编写代码', '快速实现一个代码片段或算法。', '请帮我写一段代码实现：'],
] as const;

export const workspaceStarters = [
  [GitBranch, '查看变更', '总结当前 git 状态与未提交的代码改动。', '请查看当前工作区的 git 状态并总结未提交的改动。'],
  [CodeXml, '梳理架构', '梳理核心模块、入口文件与数据流。', '请探索当前工作区，梳理整体架构和核心入口。'],
  [TerminalSquare, '派给 @codex', '把具体的代码实现或 Bug 修复交给 @codex。', '@codex '],
  [Lightbulb, '派给 @agy', '把工作区分析或多步重构交给 @agy。', '@agy '],
] as const;

export function artifactTypeIcon(type: Artifact['type'], mimeType?: string) {
  switch (type) {
    case 'git_diff':
      return FileDiff;
    case 'command_log':
      return TerminalSquare;
    case 'structured_json':
      return FileJson;
    case 'file_snapshot':
      return FileCode2;
    case 'uploaded_file':
      return mimeType?.startsWith('image/') ? ImageIcon : FileText;
    default:
      return FileText;
  }
}

export function categoryBadgeLabel(category: SlashCommandCategory, source?: string): string {
  if (source === 'codex-plugin') return 'Plugin';
  switch (category) {
    case 'builtin':
      return '内置';
    case 'prompt':
      return 'Prompt';
    case 'workflow':
      return '工作流';
    case 'skill':
      return '技能';
  }
}

export function buildAutocompleteItems(params: {
  acContext: ComposerAutocompleteContext | null;
  commandsByAgent: Record<AgentKind, readonly AgentSlashCommand[]>;
  personaName?: string;
  bound: boolean;
  enabledPluginAgents: PluginAgent[];
}): { items: AutocompleteItem[]; totalCount: number } {
  const { acContext, commandsByAgent, personaName, bound, enabledPluginAgents } = params;
  const items: AutocompleteItem[] = [];
  let totalCount = 0;

  if (acContext?.kind === 'command') {
    const sourceCommands = commandsByAgent[acContext.agent] ?? [];
    const filtered = filterAndRankSlashCommands(sourceCommands, acContext.query, acContext.trigger);
    totalCount = !acContext.query
      ? filtered.length
      : acContext.trigger === '$'
        ? sourceCommands.filter((c) => c.trigger === '$').length
        : sourceCommands.length;
    for (const cmd of filtered) {
      const display = formatCommandDisplay(cmd);
      items.push({
        key: `${acContext.agent}:${cmd.trigger}:${cmd.name}`,
        value: `${acContext.prefix}${formatCommandInsert(cmd)}`,
        title: display,
        hint: cmd.inputHint,
        subtitle: cmd.description,
        category: cmd.category,
        source: cmd.source,
      });
    }
  } else if (acContext?.kind === 'agent') {
    const q = acContext.query.toLowerCase();
    const builtIns: Array<{ slug: string; label: string; desc: string }> = [
      { slug: 'personal', label: personaName || '个人助手', desc: '当前个人助手' },
      ...(bound
        ? [
            { slug: 'codex', label: 'Codex', desc: '本地 Codex CLI 编码协作' },
            { slug: 'agy', label: 'Agy', desc: '本地 Agy ACP 编码协作' },
          ]
        : []),
    ];
    for (const b of builtIns) {
      if (!q || b.slug.includes(q) || b.label.toLowerCase().includes(q)) {
        items.push({ key: `agent-${b.slug}`, value: `@${b.slug} `, title: `@${b.slug}`, subtitle: b.desc });
      }
    }
    for (const pa of enabledPluginAgents) {
      if (!q || pa.slug.toLowerCase().includes(q) || pa.name.toLowerCase().includes(q)) {
        items.push({
          key: `agent-${pa.slug}`,
          value: `@${pa.slug} `,
          title: `@${pa.slug}`,
          subtitle: `${pa.name}${pa.description ? ` · ${pa.description}` : ''}`,
        });
      }
    }
    totalCount = builtIns.length + enabledPluginAgents.length;
  }

  return { items, totalCount };
}
