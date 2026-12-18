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
  type AgyCapabilities,
  type ApprovalMode,
  type Artifact,
  type CustomAgent,
  type Persona,
  type QueuedMessage,
  type ReasoningEffort,
  type Room,
  type Skill,
  type UpdateAgyConfigInput,
} from '@l2y/shared';
import {
  ArrowUp,
  BookOpen,
  ChevronDown,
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
  ShieldAlert,
  ShieldCheck,
  Square,
  TerminalSquare,
  Upload,
  X,
} from 'lucide-react';
import { folderName, formatBytes } from '../format.js';
import { AgyModelPicker } from './AgyModelPicker.js';
import { BrandMark } from './Avatar.js';
import { ContextUsagePopover } from './ContextUsagePopover.js';
import { PersonaPicker } from './PersonaPicker.js';
import { QueuedMessagesPanel } from './QueuedMessagesPanel.js';
import { ReasoningSlider } from './ReasoningSlider.js';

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
  approvalMode?: ApprovalMode;
  onChangeApprovalMode?: (next: ApprovalMode) => Promise<void> | void;
  empty: boolean;
  artifacts: Artifact[];
  onSettings: () => void;
  onOpenSessionSettings?: () => void;
  contextRefreshSeq?: number;
  onOpenAgents?: () => void;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  onOpenMemory: () => void;
  onOpenCollaborators: () => void;
  onBind: () => void;
  onChangeReasoningEffort?: (effort: ReasoningEffort | '') => Promise<void>;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onUpdateAgyConfig?: (input: UpdateAgyConfigInput) => Promise<void>;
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
  approvalMode = 'manual',
  onChangeApprovalMode,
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
  onOpenAgents,
  onOpenSkills,
  onOpenMcp,
  onOpenMemory,
  onOpenCollaborators,
  onBind,
  onChangeReasoningEffort,
  onLoadAgyModels,
  onUpdateAgyConfig,
  restoreDraft,
}: Props) {
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());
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
  const slashSkillMatch = /^\/([a-z0-9][a-z0-9_-]*)\b/i.exec(content.trim());
  const activeSlashSkill = slashSkillMatch
    ? enabledSkills.find((s) => s.slug.toLowerCase() === slashSkillMatch[1].toLowerCase())
    : undefined;

  const activeAgent = builtInMention ?? (activeCustomMention ? 'personal' : bound ? selectedAgent : 'personal');
  const participants: AgentKind[] = room?.participants?.length ? room.participants : ['personal', 'codex', 'agy'];
  const starters = bound ? workspaceStarters : chatStarters;
  const activeAgyModelId = agyCaps?.selectedModel || agyCaps?.defaultModel;
  const activeAgyModel = agyCaps?.models.find((m) => m.value === activeAgyModelId);
  const agyEffortStops = activeAgyModel?.thoughtLevels.map((t) => ({ value: t.value, label: t.name }));

  const slashPrefixMatch = /^\/([a-z0-9_-]*)$/i.exec(content);
  const atPrefixMatch = /^@([a-z0-9_-]*)$/i.exec(content);
  const acItems: Array<{ kind: 'skill' | 'agent'; value: string; title: string; subtitle?: string }> = [];
  if (!acDismissed && !busy) {
    if (slashPrefixMatch) {
      const q = slashPrefixMatch[1].toLowerCase();
      for (const skill of enabledSkills) {
        if (!q || skill.slug.toLowerCase().includes(q) || skill.name.toLowerCase().includes(q)) {
          acItems.push({
            kind: 'skill',
            value: `/${skill.slug} `,
            title: `/${skill.slug}`,
            subtitle: skill.name + (skill.description ? ` · ${skill.description}` : ''),
          });
        }
        if (acItems.length >= 8) break;
      }
    } else if (atPrefixMatch) {
      const q = atPrefixMatch[1].toLowerCase();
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
          acItems.push({ kind: 'agent', value: `@${b.slug} `, title: `@${b.slug}`, subtitle: b.desc });
        }
      }
      for (const ca of enabledCustomAgents) {
        if (!q || ca.slug.toLowerCase().includes(q) || ca.name.toLowerCase().includes(q)) {
          acItems.push({
            kind: 'agent',
            value: `@${ca.slug} `,
            title: `@${ca.slug}`,
            subtitle: `${ca.name}${ca.description ? ` · ${ca.description}` : ''}`,
          });
        }
        if (acItems.length >= 10) break;
      }
    }
  }
  const acOpen = acItems.length > 0;
  const safeAcIndex = acOpen ? Math.min(acIndex, acItems.length - 1) : 0;

  function acceptAutocomplete(value: string) {
    setContent(value);
    setAcDismissed(true);
    setAcIndex(0);
    boxRef.current?.focus();
  }

  useEffect(() => {
    if (activeAgent === 'agy' && !agyCaps && !agyLoading && onLoadAgyModels) {
      void onLoadAgyModels();
    }
  }, [activeAgent, agyCaps, agyLoading, onLoadAgyModels]);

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
            <div className="composer-autocomplete" role="listbox" aria-label="快捷指令补全">
              {acItems.map((item, idx) => (
                <button
                  key={`${item.kind}-${item.title}`}
                  type="button"
                  role="option"
                  aria-selected={idx === safeAcIndex}
                  className="composer-autocomplete-item"
                  data-active={idx === safeAcIndex ? 'true' : undefined}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    acceptAutocomplete(item.value);
                  }}
                >
                  <code className="shrink-0 font-semibold text-[var(--accent-ink)]">{item.title}</code>
                  {item.subtitle && (
                    <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-muted)]">
                      {item.subtitle}
                    </span>
                  )}
                </button>
              ))}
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
                  ? `给 @${activeAgent} 发消息（支持 /技能 或 @智能体 快捷补全）...`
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
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setAcIndex((prev) => (prev + 1) % acItems.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setAcIndex((prev) => (prev - 1 + acItems.length) % acItems.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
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
              } else if (e.key === 'Enter' && !e.shiftKey && (!isRunning || onEnqueue)) {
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
                  <AgyModelPicker
                    capabilities={agyCaps}
                    loading={agyLoading}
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
                <button
                  type="button"
                  className="model-chip"
                  onClick={onOpenCollaborators}
                  title="查看 @codex 协作者状态"
                >
                  <span className="truncate">Codex CLI</span>
                  <ChevronDown size={13} />
                </button>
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
              {(!onCancel || onEnqueue) && (
                <button
                  type="submit"
                  className="send-btn"
                  title={isRunning ? '加入排队（当前任务完成后自动发送）' : '发送消息'}
                  aria-label={isRunning ? '加入排队发送' : '发送消息'}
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
            {activeSlashSkill && <span>将激活技能 /{activeSlashSkill.slug}</span>}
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
