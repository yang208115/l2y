import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import {
  MAX_UPLOAD_FILES_PER_REQUEST,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  type AgentKind,
  type AgentSlashCommand,
  type AgyCapabilities,
  type AgyUsageSnapshot,
  type ApprovalMode,
  type Artifact,
  type BtwState,
  type CodexCapabilities,
  type CustomAgent,
  type LiveSpeedReading,
  type Persona,
  type QueuedMessage,
  type ReasoningEffort,
  type Room,
  type Skill,
  type SlashCommandCategory,
  type UpdateAgyConfigInput,
} from '@l2y/shared';
import {
  ArrowUp,
  BookOpen,
  CodeXml,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Image as ImageIcon,
  Lightbulb,
  Paperclip,
  PenLine,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  TerminalSquare,
  Upload,
  X,
} from 'lucide-react';
import { folderName, formatBytes } from '../format.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';
import {
  detectActiveSlashInvocation,
  filterAndRankSlashCommands,
  formatCommandDisplay,
  formatCommandInsert,
  parseBtwSubmission,
  parseComposerAutocomplete,
  PERSONAL_BUILTIN_COMMANDS,
  skillToSlashCommand,
} from '../slashCommands.js';
import { AgentModelPicker } from './AgentModelPicker.js';
import { BrandMark } from './Avatar.js';
import { BtwCard } from './BtwCard.js';
import { ContextUsagePopover } from './ContextUsagePopover.js';
import type { LocalFilePreviewOutcome } from './MarkdownContent.js';
import { PersonaPicker } from './PersonaPicker.js';
import { QueuedMessagesPanel } from './QueuedMessagesPanel.js';
import { ReasoningSlider } from './ReasoningSlider.js';
import { SessionSpeedPopover } from './SessionSpeedPopover.js';

interface Props {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  skills?: Skill[];
  customAgents?: CustomAgent[];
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
  dark?: boolean;
  onChangeApprovalMode?: (next: ApprovalMode) => Promise<void> | void;
  btw?: BtwState | null;
  onAskBtw?: (question: string, targetAgent: AgentKind) => Promise<void>;
  onCancelBtw?: () => Promise<void>;
  onDismissBtw?: () => Promise<void>;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  empty: boolean;
  artifacts: Artifact[];
  onSettings: () => void;
  onOpenSessionSettings?: () => void;
  contextRefreshSeq?: number;
  statsRefreshSeq?: number;
  liveSpeed?: LiveSpeedReading | null;
  onOpenAgents?: () => void;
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
  onSelectCodexModel: (model: string | null) => Promise<void>;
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

interface PendingFile {
  id: string;
  file: File;
  previewUrl?: string;
}

const SAFE_PREVIEW_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function normalizePastedFile(file: File, index: number): File {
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

const chatStarters = [
  [PenLine, '撰写文案', '润色笔记、文档或清晰的消息。', '请帮我起草 '],
  [Lightbulb, '头脑风暴', '发散思路、权衡方案与梳理结构。', '请帮我头脑风暴一下：'],
  [BookOpen, '通俗讲解', '循序渐进拆解一个概念。', '请一步步给我讲清楚：'],
  [CodeXml, '编写代码', '快速实现一个代码片段或算法。', '请帮我写一段代码实现：'],
] as const;

const workspaceStarters = [
  [GitBranch, '查看变更', '总结当前 git 状态与未提交的代码改动。', '请查看当前工作区的 git 状态并总结未提交的改动。'],
  [CodeXml, '梳理架构', '梳理核心模块、入口文件与数据流。', '请探索当前工作区，梳理整体架构和核心入口。'],
  [TerminalSquare, '派给 @codex', '把具体的代码实现或 Bug 修复交给 @codex。', '@codex '],
  [Lightbulb, '派给 @agy', '把工作区分析或多步重构交给 @agy。', '@agy '],
] as const;

function artifactTypeIcon(type: Artifact['type'], mimeType?: string) {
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

function categoryBadgeLabel(category: SlashCommandCategory, source?: string): string {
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

export function MessageComposer({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  skills = [],
  customAgents = [],
  selectedAgent,
  onSelectAgent,
  onSelectPersona,
  agyCaps,
  agyLoading,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  codexCaps,
  codexLoading,
  approvalMode = 'manual',
  dark = false,
  onChangeApprovalMode,
  btw = null,
  onAskBtw,
  onCancelBtw,
  onDismissBtw,
  onPreviewLocalFile,
  empty,
  artifacts,
  onCancel,
  runningAgent,
  onSend,
  queuedMessages,
  onEnqueue,
  onSendQueuedNow,
  onEditQueued,
  onDeleteQueued,
  onSettings,
  onOpenSessionSettings,
  contextRefreshSeq = 0,
  statsRefreshSeq,
  liveSpeed = null,
  onOpenAgents,
  onOpenSkills,
  onOpenMcp,
  onOpenMemory,
  onOpenCollaborators,
  onBind,
  onChangeReasoningEffort,
  onLoadAgyModels,
  onUpdateAgyConfig,
  onLoadAgyUsage,
  onLoadCodexCapabilities,
  onSelectCodexModel,
  restoreDraft,
}: Props) {
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const acListRef = useRef<HTMLDivElement>(null);
  const acActiveRef = useRef<HTMLButtonElement | null>(null);
  const dragDepthRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const agyUsageWarmRef = useRef(false);
  const prevRunningAgentRef = useRef<AgentKind | undefined>(runningAgent);
  const inputId = useId();
  const [content, setContent] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [hint, setHint] = useState('');
  const [acDismissed, setAcDismissed] = useState(false);
  const [acIndex, setAcIndex] = useState(0);
  const [acBelowCount, setAcBelowCount] = useState(0);

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const bound = Boolean(workspacePath);
  const stashKey = 'l2y.draft.' + (room?.id ?? (workspacePath ? `ws:${workspacePath}` : 'new'));
  const enabledSkills = skills.filter((s) => s.enabled);
  const enabledCustomAgents = customAgents.filter((a) => a.enabled);
  const builtInMention = /^@(codex|agy|personal)\b/i.exec(content.trim())?.[1].toLowerCase() as
    | AgentKind
    | undefined;
  const customMentionMatch = !builtInMention ? /^@([a-z0-9][a-z0-9_-]*)\b/i.exec(content.trim()) : null;
  const activeCustomMention = customMentionMatch
    ? enabledCustomAgents.find((a) => a.slug.toLowerCase() === customMentionMatch[1].toLowerCase())
    : undefined;

  const activeAgent = builtInMention ?? (activeCustomMention ? 'personal' : bound ? selectedAgent : 'personal');
  const participants: AgentKind[] = room?.participants?.length ? room.participants : ['personal', 'codex', 'agy'];
  const starters = bound ? workspaceStarters : chatStarters;
  const activeAgyModelId = agyCaps?.selectedModel || agyCaps?.defaultModel;
  const activeAgyModel = agyCaps?.models.find((m) => m.value === activeAgyModelId);
  const agyEffortStops = activeAgyModel?.thoughtLevels.map((t) => ({ value: t.value, label: t.name }));

  const personalCommands: AgentSlashCommand[] = [
    ...PERSONAL_BUILTIN_COMMANDS,
    ...enabledSkills.map(skillToSlashCommand),
  ];
  const commandsByAgent: Record<AgentKind, readonly AgentSlashCommand[]> = {
    personal: personalCommands,
    agy: agyCaps?.commands ?? [],
    codex: codexCaps?.commands ?? [],
  };
  const btwSubmission = parseBtwSubmission(content, activeAgent, bound);
  const activeSlashInvocation = btwSubmission
    ? undefined
    : detectActiveSlashInvocation(content, activeAgent, bound, commandsByAgent);

  const acContext = !acDismissed && !busy
    ? parseComposerAutocomplete(content, activeAgent, bound)
    : null;

  interface AutocompleteItem {
    key: string;
    value: string;
    title: string;
    hint?: string;
    subtitle?: string;
    category?: SlashCommandCategory;
    source?: string;
  }

  const acItems: AutocompleteItem[] = [];
  let acTotalCount = 0;

  if (acContext?.kind === 'command') {
    const sourceCommands = commandsByAgent[acContext.agent] ?? [];
    const filtered = filterAndRankSlashCommands(sourceCommands, acContext.query, acContext.trigger);
    acTotalCount = !acContext.query
      ? filtered.length
      : acContext.trigger === '$'
        ? sourceCommands.filter((c) => c.trigger === '$').length
        : sourceCommands.length;
    for (const cmd of filtered) {
      const display = formatCommandDisplay(cmd);
      acItems.push({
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
      { slug: 'personal', label: persona?.name || '个人助手', desc: '当前个人助手' },
      ...(bound
        ? [
            { slug: 'codex', label: 'Codex', desc: '本地 Codex CLI 编码协作' },
            { slug: 'agy', label: 'Agy', desc: '本地 Agy ACP 编码协作' },
          ]
        : []),
    ];
    for (const b of builtIns) {
      if (!q || b.slug.includes(q) || b.label.toLowerCase().includes(q)) {
        acItems.push({ key: `agent-${b.slug}`, value: `@${b.slug} `, title: `@${b.slug}`, subtitle: b.desc });
      }
    }
    for (const ca of enabledCustomAgents) {
      if (!q || ca.slug.toLowerCase().includes(q) || ca.name.toLowerCase().includes(q)) {
        acItems.push({
          key: `agent-${ca.slug}`,
          value: `@${ca.slug} `,
          title: `@${ca.slug}`,
          subtitle: `${ca.name}${ca.description ? ` · ${ca.description}` : ''}`,
        });
      }
    }
    acTotalCount = builtIns.length + enabledCustomAgents.length;
  }

  const acCommandLoading =
    acContext?.kind === 'command'
    && ((acContext.agent === 'agy' && Boolean(agyLoading))
      || (acContext.agent === 'codex' && Boolean(codexLoading)));
  const acCommandError =
    acContext?.kind === 'command'
      ? (acContext.agent === 'agy'
          ? agyCaps?.error
          : acContext.agent === 'codex'
            ? codexCaps?.error
            : undefined)
      : undefined;
  const acOpen = acItems.length > 0 || (acContext?.kind === 'command' && (acCommandLoading || Boolean(acCommandError)));
  const safeAcIndex = acItems.length > 0 ? Math.min(acIndex, acItems.length - 1) : 0;

  function updateAcBelowCount() {
    const listEl = acListRef.current;
    if (!listEl || acItems.length === 0) {
      setAcBelowCount(0);
      return;
    }
    const bottom = listEl.scrollTop + listEl.clientHeight;
    let hiddenBelow = 0;
    const children = listEl.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as HTMLElement;
      if (child.offsetTop + child.offsetHeight > bottom + 2) {
        hiddenBelow++;
      }
    }
    setAcBelowCount(hiddenBelow);
  }

  function acceptAutocomplete(value: string) {
    setContent(value);
    setAcDismissed(true);
    setAcIndex(0);
    window.requestAnimationFrame(() => {
      const el = boxRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
  }

  useEffect(() => {
    const targetAgy = activeAgent === 'agy' || (acContext?.kind === 'command' && acContext.agent === 'agy');
    if (targetAgy && !agyCaps && !agyLoading && onLoadAgyModels) {
      void onLoadAgyModels();
    }
  }, [activeAgent, acContext, agyCaps, agyLoading, onLoadAgyModels]);

  useEffect(() => {
    const targetCodex = activeAgent === 'codex' || (acContext?.kind === 'command' && acContext.agent === 'codex');
    if (targetCodex && !codexCaps && !codexLoading && onLoadCodexCapabilities) {
      void onLoadCodexCapabilities();
    }
  }, [activeAgent, acContext, codexCaps, codexLoading, onLoadCodexCapabilities]);

  useEffect(() => {
    if (activeAgent !== 'agy' || !onLoadAgyUsage) return;
    if (agyUsageWarmRef.current || agyUsage?.available || agyUsageLoading) return;
    agyUsageWarmRef.current = true;
    void onLoadAgyUsage(false);
  }, [activeAgent, agyUsage, agyUsageLoading, onLoadAgyUsage]);

  useEffect(() => {
    const prev = prevRunningAgentRef.current;
    prevRunningAgentRef.current = runningAgent;
    if (prev === 'agy' && runningAgent !== 'agy' && onLoadAgyUsage) {
      void onLoadAgyUsage(true);
    }
  }, [runningAgent, onLoadAgyUsage]);

  useLayoutEffect(() => {
    if (!acOpen || acItems.length === 0) {
      setAcBelowCount(0);
      return;
    }
    acActiveRef.current?.scrollIntoView({ block: 'nearest' });
    updateAcBelowCount();
  });

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    if (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content')) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [content, empty]);

  useLayoutEffect(() => {
    if (!busy) boxRef.current?.focus();
  }, [busy]);

  useEffect(() => {
    if (!restoreDraft) return;
    setContent(restoreDraft.content);
    setIds(restoreDraft.artifactIds);
    setHint('');
    window.requestAnimationFrame(() => {
      const el = boxRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
  }, [restoreDraft]);

  function stash() {
    if (content.trim()) {
      localStorage.setItem(stashKey, content);
      setContent('');
      setHint('草稿已暂存，输入框为空时按 Ctrl+S 可恢复');
    } else {
      const draft = localStorage.getItem(stashKey);
      if (draft) {
        setContent(draft);
        localStorage.removeItem(stashKey);
        setHint('');
      } else {
        setHint('当前会话没有暂存的草稿');
      }
    }
  }

  function addFiles(incoming: File[]) {
    if (incoming.length === 0 || busy) return;
    setPendingFiles((prev) => {
      const next = [...prev];
      let currentTotal = prev.reduce((sum, item) => sum + item.file.size, 0);
      const warnings: string[] = [];

      for (let i = 0; i < incoming.length; i++) {
        const file = normalizePastedFile(incoming[i], i);
        if (next.length >= MAX_UPLOAD_FILES_PER_REQUEST) {
          warnings.push(`单次最多附加 ${MAX_UPLOAD_FILES_PER_REQUEST} 个文件`);
          break;
        }
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          warnings.push(`「${file.name}」超过 ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB 限制`);
          continue;
        }
        if (currentTotal + file.size > MAX_UPLOAD_TOTAL_BYTES) {
          warnings.push(`附件总大小超过 ${Math.round(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB 限制`);
          break;
        }
        currentTotal += file.size;
        const mime = file.type.toLowerCase();
        const previewUrl = SAFE_PREVIEW_IMAGE_MIMES.has(mime) ? URL.createObjectURL(file) : undefined;
        if (previewUrl) previewUrlsRef.current.add(previewUrl);
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          previewUrl,
        });
      }

      if (warnings.length > 0) {
        setHint(warnings[0]);
      } else {
        setHint('');
      }
      return next;
    });
  }

  function removePendingFile(id: string) {
    setPendingFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }

  function clearPendingFiles() {
    setPendingFiles((prev) => {
      for (const item of prev) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          previewUrlsRef.current.delete(item.previewUrl);
        }
      }
      return [];
    });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (busy) return;
    const directFiles = Array.from(event.clipboardData.files ?? []);
    const itemFiles =
      directFiles.length > 0
        ? directFiles
        : Array.from(event.clipboardData.items ?? [])
            .filter((item) => item.kind === 'file')
            .map((item) => item.getAsFile())
            .filter((f): f is File => f !== null);
    if (itemFiles.length === 0) return;
    event.preventDefault();
    addFiles(itemFiles);
  }

  function handleDragEnter(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current++;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) addFiles(dropped);
  }

  function toggleArtifact(id: string) {
    setIds((old) => (old.includes(id) ? old.filter((item) => item !== id) : [...old, id]));
  }

  const canSubmit = Boolean(content.trim() || pendingFiles.length > 0 || ids.length > 0);
  const isRunning = Boolean(onCancel);

  async function handleCancel() {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    try {
      await onCancel();
    } catch {
      // Session shows the error banner.
    } finally {
      setCancelling(false);
    }
  }

  async function submit() {
    if (busy) return;
    const text = content.trim();
    if (!text && pendingFiles.length === 0 && ids.length === 0) return;
    if (btwSubmission) {
      if (!btwSubmission.question) {
        setHint('请在 /btw 后输入想顺便问的问题，例如：/btw 这个接口在哪定义的？');
        return;
      }
      if (!room || !onAskBtw) {
        setHint('请先进入或创建一个会话，再使用 /btw 发起旁路提问');
        return;
      }
      setBusy(true);
      try {
        await onAskBtw(btwSubmission.question, btwSubmission.agent);
        setContent('');
        setHint('');
      } catch {
        // Session shows the error banner; preserve draft for retry.
      } finally {
        setBusy(false);
      }
      return;
    }
    const target = builtInMention ?? (activeCustomMention ? 'personal' : bound ? selectedAgent : 'personal');
    const files = pendingFiles.map((item) => item.file);
    setBusy(true);
    try {
      if (isRunning && onEnqueue) {
        await onEnqueue(text, target, ids, files);
      } else {
        if (isRunning) return;
        await onSend(text, target, ids, files);
      }
      setContent('');
      setIds([]);
      clearPendingFiles();
      setPicker(false);
      setHint('');
    } catch {
      // Session shows the error banner; preserve draft & attachments for retry.
    } finally {
      setBusy(false);
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit();
  }

  return (
    <div className={empty ? 'composer-wrap welcome' : 'composer-wrap'}>
      <div className="composer-inner">
        {empty && (
          <div className="welcome-hero">
            <BrandMark size={60} />
            <h1>{bound ? '工作区已就绪' : '今天想聊点什么？'}</h1>
            <div className="welcome-sub">
              {bound && workspacePath ? (
                <span className="inline-flex items-center gap-1.5 font-mono text-[12.5px] text-[var(--accent-ink)]">
                  <FolderOpen size={14} />
                  <span>{folderName(workspacePath)}</span>
                </span>
              ) : (
                <>
                  <span>正在与 {persona?.name || '个人助手'} 对话</span>
                  <button type="button" className="welcome-bind-btn" onClick={onBind}>
                    <FolderPlus size={13} />
                    <span>绑定本地目录</span>
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {btw && (
          <BtwCard
            btw={btw}
            dark={dark}
            workspacePath={workspacePath}
            onCancel={onCancelBtw}
            onDismiss={onDismissBtw}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        )}

        {queuedMessages && queuedMessages.length > 0 && onSendQueuedNow && onEditQueued && onDeleteQueued && (
          <QueuedMessagesPanel
            items={queuedMessages}
            isRunning={isRunning}
            runningAgent={runningAgent}
            artifacts={artifacts}
            customAgents={customAgents}
            onSendNow={onSendQueuedNow}
            onEdit={onEditQueued}
            onDelete={onDeleteQueued}
          />
        )}

        <form
          ref={formRef}
          className="composer-deck"
          data-dragging={dragging ? 'true' : undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onSubmit={handleFormSubmit}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="sr-only"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              const selected = Array.from(e.target.files ?? []);
              if (selected.length > 0) addFiles(selected);
              e.target.value = '';
            }}
          />

          {picker && artifacts.length > 0 && (
            <div className="artifact-picker" role="group" aria-label="附加产物">
              {artifacts.map((art) => {
                const Icon = artifactTypeIcon(art.type, art.mimeType);
                return (
                  <label key={art.id}>
                    <input
                      type="checkbox"
                      checked={ids.includes(art.id)}
                      onChange={() => toggleArtifact(art.id)}
                    />
                    <Icon size={13} className="shrink-0 text-[var(--ink-muted)]" />
                    <span className="min-w-0 flex-1 truncate">{art.title}</span>
                    <span className="agent-tag shrink-0" data-agent={art.producer}>
                      {art.producer}
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          {(pendingFiles.length > 0 || ids.length > 0) && (
            <div className="attached-pills">
              {pendingFiles.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className="attached-pill pending-file-pill"
                  onClick={() => removePendingFile(item.id)}
                  title={`移除「${item.file.name}」(${formatBytes(item.file.size)})`}
                >
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt="" className="pending-file-thumb" />
                  ) : (
                    <FileText size={12} className="shrink-0" />
                  )}
                  <span className="max-w-[160px] truncate">{item.file.name}</span>
                  <span className="text-[10.5px] opacity-75">{formatBytes(item.file.size)}</span>
                  <X size={12} className="shrink-0" />
                </button>
              ))}
              {ids.map((id) => (
                <button
                  type="button"
                  key={id}
                  className="attached-pill"
                  onClick={() => toggleArtifact(id)}
                  title="移除附件"
                >
                  <span className="max-w-[160px] truncate">
                    {artifacts.find((a) => a.id === id)?.title ?? id}
                  </span>
                  <X size={12} />
                </button>
              ))}
            </div>
          )}

          {acOpen && (
            <div className="composer-autocomplete" aria-label="快捷指令补全">
              <div className="composer-autocomplete-header">
                <span className="truncate font-medium text-[var(--ink-secondary)]">
                  {acContext?.kind === 'agent'
                    ? '提及智能体'
                    : acContext?.agent === 'personal'
                      ? '@personal 技能'
                      : acContext?.trigger === '$'
                        ? '@codex 技能 ($)'
                        : `@${acContext?.agent} ${acContext?.query ? '斜杠命令与技能' : '斜杠命令'}`}
                </span>
                <div className="flex items-center gap-2">
                  {acTotalCount > 0 && (
                    <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                      {acItems.length === acTotalCount ? `${acTotalCount} 项` : `${acItems.length} / ${acTotalCount}`}
                    </span>
                  )}
                  {acContext?.kind === 'command' && acContext.agent === 'agy' && onLoadAgyModels && (
                    <button
                      type="button"
                      className="icon-btn !h-5 !w-5"
                      title="刷新 @agy 命令列表"
                      aria-label="刷新 @agy 命令列表"
                      disabled={Boolean(agyLoading)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void onLoadAgyModels(true)}
                    >
                      <RefreshCw size={11} className={agyLoading ? 'animate-spin' : ''} />
                    </button>
                  )}
                  {acContext?.kind === 'command' && acContext.agent === 'codex' && onLoadCodexCapabilities && (
                    <button
                      type="button"
                      className="icon-btn !h-5 !w-5"
                      title="刷新 @codex 命令与技能列表"
                      aria-label="刷新 @codex 命令与技能列表"
                      disabled={Boolean(codexLoading)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void onLoadCodexCapabilities(true)}
                    >
                      <RefreshCw size={11} className={codexLoading ? 'animate-spin' : ''} />
                    </button>
                  )}
                </div>
              </div>

              {acItems.length > 0 ? (
                <div
                  ref={acListRef}
                  className="composer-autocomplete-list"
                  role="listbox"
                  aria-label="可用命令列表"
                  onScroll={updateAcBelowCount}
                >
                  {acItems.map((item, idx) => {
                    const active = idx === safeAcIndex;
                    return (
                      <button
                        key={item.key}
                        ref={active ? (el) => { acActiveRef.current = el; } : undefined}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className="composer-autocomplete-item"
                        data-active={active ? 'true' : undefined}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          acceptAutocomplete(item.value);
                        }}
                      >
                        <span className="composer-autocomplete-cmd-col">
                          <span className="composer-autocomplete-caret" aria-hidden="true">
                            {active ? '>' : ''}
                          </span>
                          <code className="truncate font-semibold text-[var(--accent-ink)]">
                            {item.title}
                          </code>
                          {item.hint && (
                            <span className="truncate font-mono text-[11px] text-[var(--ink-muted)] opacity-75">
                              {item.hint}
                            </span>
                          )}
                          {item.category && item.category !== 'skill' && (
                            <span className="composer-autocomplete-badge" data-category={item.category}>
                              {categoryBadgeLabel(item.category, item.source)}
                            </span>
                          )}
                          {item.category === 'skill' && item.source?.startsWith('plugin') && (
                            <span className="composer-autocomplete-badge" data-category="skill">
                              插件
                            </span>
                          )}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-muted)]"
                          title={item.subtitle}
                        >
                          {item.subtitle || ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="composer-autocomplete-empty">
                  {acCommandLoading ? (
                    <span className="text-[12px] text-[var(--ink-muted)]">
                      正在读取 @{acContext?.kind === 'command' ? acContext.agent : ''} 可用指令与技能...
                    </span>
                  ) : acCommandError ? (
                    <span className="text-[12px] text-[var(--danger)]">{acCommandError}</span>
                  ) : (
                    <span className="text-[12px] text-[var(--ink-muted)]">暂无匹配的指令</span>
                  )}
                </div>
              )}

              <div className="composer-autocomplete-footer">
                <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                  {acBelowCount > 0 ? `↓ 还有 ${acBelowCount} 项` : `共 ${acItems.length} 项`}
                </span>
                <span className="text-[11px] text-[var(--ink-muted)]">
                  ↑↓ 选择 · Tab / Enter 补全 · Esc 关闭
                </span>
              </div>
            </div>
          )}

          <label htmlFor={inputId} className="sr-only">
            消息
          </label>
          <textarea
            id={inputId}
            ref={boxRef}
            className="composer-textarea"
            rows={2}
            value={content}
            readOnly={busy}
            placeholder={
              isRunning && onEnqueue
                ? 'Agent 正在处理中，输入消息将在当前任务完成后自动发送...'
                : bound
                  ? activeAgent === 'codex'
                    ? '给 @codex 发消息（支持 /指令、$技能 或 @智能体 快捷补全）...'
                    : `给 @${activeAgent} 发消息（支持 /指令 或 @智能体 快捷补全）...`
                  : '随便问点什么，输入 / 调用技能、@ 召唤自定义 Agent，支持 Ctrl+V 粘贴文件...'
            }
            onPaste={handlePaste}
            onChange={(e) => {
              setContent(e.target.value);
              setAcDismissed(false);
              setAcIndex(0);
              setHint('');
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (acOpen) {
                if (e.key === 'ArrowDown' && acItems.length > 0) {
                  e.preventDefault();
                  setAcIndex((prev) => (prev + 1) % acItems.length);
                  return;
                }
                if (e.key === 'ArrowUp' && acItems.length > 0) {
                  e.preventDefault();
                  setAcIndex((prev) => (prev - 1 + acItems.length) % acItems.length);
                  return;
                }
                if (e.key === 'PageDown' && acItems.length > 0) {
                  e.preventDefault();
                  setAcIndex((prev) => Math.min(acItems.length - 1, prev + 6));
                  return;
                }
                if (e.key === 'PageUp' && acItems.length > 0) {
                  e.preventDefault();
                  setAcIndex((prev) => Math.max(0, prev - 6));
                  return;
                }
                if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && acItems.length > 0) {
                  e.preventDefault();
                  acceptAutocomplete(acItems[safeAcIndex].value);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setAcDismissed(true);
                  return;
                }
              }
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                if (!busy) stash();
              } else if (e.key === 'Enter' && !e.shiftKey && (!isRunning || onEnqueue || Boolean(btwSubmission))) {
                e.preventDefault();
                formRef.current?.requestSubmit();
              }
            }}
          />

          <div className="composer-toolbar">
            {bound ? (
              <div className="agent-switcher" role="group" aria-label="目标智能体">
                {participants.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    className="agent-option"
                    data-agent={kind}
                    aria-pressed={activeAgent === kind}
                    onClick={() => onSelectAgent(kind)}
                  >
                    @{kind}
                  </button>
                ))}
              </div>
            ) : (
              <span className="agent-tag" data-agent="personal">
                @personal
              </span>
            )}

            <div className="composer-right">
              {activeAgent === 'personal' && (
                <>
                  {persona && onChangeReasoningEffort && (
                    <ReasoningSlider
                      effort={persona.reasoningEffort}
                      modelName={persona.model || 'Configure model'}
                      onChange={(val) => onChangeReasoningEffort(val as ReasoningEffort | '')}
                      onOpenModelSettings={onSettings}
                    />
                  )}
                  <PersonaPicker
                    personas={personas}
                    activePersona={persona}
                    defaultId={defaultPersonaId}
                    onSelectPersona={onSelectPersona}
                    onOpenPersonas={onSettings}
                    onOpenAgents={onOpenAgents}
                    onOpenSkills={onOpenSkills}
                    onOpenMcp={onOpenMcp}
                    onOpenMemory={onOpenMemory}
                  />
                </>
              )}

              {activeAgent === 'agy' && (
                <>
                  {agyEffortStops && agyEffortStops.length > 0 && onUpdateAgyConfig && (
                    <ReasoningSlider
                      effort={agyCaps?.selectedThoughtLevel || agyCaps?.defaultThoughtLevel}
                      stops={agyEffortStops}
                      modelName={activeAgyModel?.name || 'AGY'}
                      onChange={(thoughtLevel) => onUpdateAgyConfig({ thoughtLevel })}
                      onOpenModelSettings={onOpenCollaborators}
                    />
                  )}
                  <AgentModelPicker
                    agent="agy"
                    capabilities={agyCaps}
                    loading={agyLoading}
                    usage={agyUsage}
                    usageLoading={agyUsageLoading}
                    usageError={agyUsageError}
                    onLoadUsage={onLoadAgyUsage}
                    onSelect={(model) =>
                      onUpdateAgyConfig ? onUpdateAgyConfig({ model }) : Promise.resolve()
                    }
                    onRefresh={() =>
                      onLoadAgyModels ? onLoadAgyModels(true) : Promise.resolve()
                    }
                  />
                </>
              )}

              {activeAgent === 'codex' && (
                <AgentModelPicker
                  agent="codex"
                  capabilities={codexCaps}
                  loading={codexLoading}
                  onSelect={(model) => onSelectCodexModel(model || null)}
                  onRefresh={() => onLoadCodexCapabilities?.(true) ?? Promise.resolve()}
                />
              )}

              <ContextUsagePopover
                roomId={room?.id}
                workspacePath={workspacePath}
                personaId={persona?.id ?? room?.defaultPersonaId ?? defaultPersonaId}
                activeAgent={activeAgent}
                participants={participants}
                refreshSeq={contextRefreshSeq}
                onOpenSessionStats={onOpenSessionSettings}
              />

              <SessionSpeedPopover
                roomId={room?.id}
                activeAgent={activeAgent}
                runningAgent={runningAgent}
                participants={participants}
                refreshSeq={statsRefreshSeq ?? contextRefreshSeq}
                liveSpeed={liveSpeed}
                onOpenMoreStats={onOpenSessionSettings}
              />

              <button
                type="button"
                className="attach-btn"
                title="添加本地文件（支持 Ctrl+V 粘贴或拖拽）"
                aria-label="添加本地文件"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                {pendingFiles.length > 0 && <span>{pendingFiles.length}</span>}
              </button>

              {artifacts.length > 0 && (
                <button
                  type="button"
                  className="attach-btn"
                  title="引用会话产物"
                  aria-expanded={picker}
                  onClick={() => setPicker((prev) => !prev)}
                >
                  <Paperclip size={14} />
                  {ids.length > 0 && <span>{ids.length}</span>}
                </button>
              )}

              {onCancel && (
                <button
                  type="button"
                  className="send-btn stop"
                  title="停止任务"
                  aria-label="停止任务"
                  disabled={cancelling}
                  onClick={() => void handleCancel()}
                >
                  <Square size={14} fill="currentColor" />
                </button>
              )}
              {(!onCancel || onEnqueue || Boolean(btwSubmission)) && (
                <button
                  type="submit"
                  className="send-btn"
                  title={
                    btwSubmission
                      ? '发送 /btw 旁路提问（不打断当前任务）'
                      : isRunning
                        ? '加入排队（当前任务完成后自动发送）'
                        : '发送消息'
                  }
                  aria-label={
                    btwSubmission
                      ? '发送旁路提问'
                      : isRunning
                        ? '加入排队发送'
                        : '发送消息'
                  }
                  disabled={busy || !canSubmit}
                >
                  <ArrowUp size={17} strokeWidth={2.4} />
                </button>
              )}
            </div>
          </div>
        </form>

        <div className="composer-hint">
          <span>
            {hint ||
              (isRunning && onEnqueue
                ? 'Enter 加入排队（当前任务完成后自动发送），Shift+Enter 换行，输入 / 选技能、@ 选智能体'
                : 'Enter 发送，Shift+Enter 换行，输入 / 选技能、@ 选智能体，Ctrl+V 粘贴文件')}
          </span>
          <div className="composer-hint-right">
            {btwSubmission && (
              <span>
                将作为 @{btwSubmission.agent} 旁路提问发送（不打断主任务）
              </span>
            )}
            {activeSlashInvocation && (
              <span>
                {activeSlashInvocation.agent === 'personal'
                  ? `将激活技能 /${activeSlashInvocation.command.name}`
                  : activeSlashInvocation.command.category === 'skill'
                    ? `将激活 @${activeSlashInvocation.agent} 技能 ${formatCommandDisplay(activeSlashInvocation.command)}`
                    : `将执行 @${activeSlashInvocation.agent} 指令 ${formatCommandDisplay(activeSlashInvocation.command)}`}
              </span>
            )}
            {builtInMention && <span>将直接发送给 @{builtInMention}</span>}
            {activeCustomMention && <span>将由自定义 Agent「{activeCustomMention.name}」执行</span>}
            {bound && approvalMode !== 'manual' && onChangeApprovalMode && (
              <button
                type="button"
                className="composer-auto-approve-badge"
                data-mode={approvalMode}
                title="点击切回手动审批"
                onClick={() => void onChangeApprovalMode('manual')}
              >
                {approvalMode === 'ai_guard' ? <ShieldAlert size={12} /> : <ShieldCheck size={12} />}
                <span>
                  {approvalMode === 'ai_guard' ? 'AI 安全风控中 · 切回手动' : '自动批准已开启 · 切回手动'}
                </span>
              </button>
            )}
          </div>
        </div>

        {empty && (
          <div className="suggestions-pills">
            {starters.map(([Icon, title, desc, prompt]) => (
              <button
                key={title}
                type="button"
                className="suggestion-pill"
                title={desc}
                onClick={() => {
                  setContent((old) => prompt + old);
                  boxRef.current?.focus();
                }}
              >
                <Icon size={14} />
                <span>{title}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
