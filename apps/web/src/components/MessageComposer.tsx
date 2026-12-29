import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { AgentKind, AgentSlashCommand } from '@l2y/shared';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { clearStashedDraft, getStashedDraft, setStashedDraft } from '../app/storage.js';
import {
  detectActiveSlashInvocation,
  formatCommandDisplay,
  parseBtwSubmission,
  parseComposerAutocomplete,
  PERSONAL_BUILTIN_COMMANDS,
  skillToSlashCommand,
} from '../slashCommands.js';
import { QueuedMessagesPanel } from './QueuedMessagesPanel.js';
import { AutocompletePopover } from './composer/AutocompletePopover.js';
import { ComposerAttachmentTray, ComposerWelcomeHero } from './composer/ComposerAttachments.js';
import { ComposerToolbar } from './composer/ComposerToolbar.js';
import {
  buildAutocompleteItems,
  chatStarters,
  workspaceStarters,
  type MessageComposerProps,
} from './composer/helpers.js';
import { useComposerFiles } from './composer/useComposerFiles.js';

export function MessageComposer({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  skills = [],
  pluginAgents = [],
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
  onChangeApprovalMode,
  onAskBtw,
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
  onOpenGlobalStats,
  contextRefreshSeq = 0,
  statsRefreshSeq,
  liveSpeed = null,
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
  onUpdateCodexConfig,
  restoreDraft,
}: MessageComposerProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const acListRef = useRef<HTMLDivElement>(null);
  const acActiveRef = useRef<HTMLButtonElement | null>(null);
  const agyUsageWarmRef = useRef(false);
  const prevRunningAgentRef = useRef<AgentKind | undefined>(runningAgent);
  const inputId = useId();
  const [content, setContent] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [hint, setHint] = useState('');
  const [acDismissed, setAcDismissed] = useState(false);
  const [acIndex, setAcIndex] = useState(0);
  const [acBelowCount, setAcBelowCount] = useState(0);
  const [compactMobile, setCompactMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches,
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)');
    const onChange = () => setCompactMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const {
    fileInputRef,
    pendingFiles,
    dragging,
    addFiles,
    removePendingFile,
    clearPendingFiles,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  } = useComposerFiles(busy, setHint);

  const bound = Boolean(workspacePath);
  const stashId = room?.id ?? (workspacePath ? `ws:${workspacePath}` : 'new');
  const enabledSkills = skills.filter((s) => s.enabled);
  const enabledPluginAgents = pluginAgents.filter((a) => a.enabled);
  const builtInMention = /^@(codex|agy|personal)\b/i.exec(content.trim())?.[1].toLowerCase() as
    | AgentKind
    | undefined;
  const pluginMentionMatch = !builtInMention ? /^@([a-z0-9][a-z0-9_-]*)\b/i.exec(content.trim()) : null;
  const activePluginMention = pluginMentionMatch
    ? enabledPluginAgents.find((a) => a.slug.toLowerCase() === pluginMentionMatch[1].toLowerCase())
    : undefined;

  const activeAgent = builtInMention ?? (activePluginMention ? 'personal' : bound ? selectedAgent : 'personal');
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

  const { items: acItems, totalCount: acTotalCount } = buildAutocompleteItems({
    acContext,
    commandsByAgent,
    personaName: persona?.name,
    bound,
    enabledPluginAgents,
  });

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
  }, [content, empty, compactMobile]);

  useLayoutEffect(() => {
    if (!busy && !window.matchMedia('(pointer: coarse)').matches) {
      boxRef.current?.focus();
    }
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
      setStashedDraft(stashId, content);
      setContent('');
      setHint('草稿已暂存，输入框为空时按 Ctrl+S 可恢复');
    } else {
      const draft = getStashedDraft(stashId);
      if (draft) {
        setContent(draft);
        clearStashedDraft(stashId);
        setHint('');
      } else {
        setHint('当前会话没有暂存的草稿');
      }
    }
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
      if (!onAskBtw) {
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
    const target = builtInMention ?? (activePluginMention ? 'personal' : bound ? selectedAgent : 'personal');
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
    <div
      className={cn(
        'shrink-0 px-7 pb-[18px] pt-2.5 max-[780px]:px-2.5 max-[780px]:pb-[max(env(safe-area-inset-bottom),8px)] max-[780px]:pt-1 max-[640px]:px-2 max-[640px]:pb-[max(env(safe-area-inset-bottom),6px)] @max-[680px]/chatcol:px-3 @max-[680px]/chatcol:pb-2.5 @max-[680px]/chatcol:pt-1.5',
        empty &&
          'flex min-h-0 flex-1 overflow-y-auto pb-[8vh] pt-6 max-[780px]:pb-[max(env(safe-area-inset-bottom),16px)] max-[780px]:pt-3',
      )}
    >
      <div className={cn('mx-auto w-full max-w-[780px]', empty && 'my-auto')}>
        {empty && (
          <ComposerWelcomeHero
            bound={bound}
            workspacePath={workspacePath}
            persona={persona}
            onBind={onBind}
          />
        )}

        {queuedMessages && queuedMessages.length > 0 && onSendQueuedNow && onEditQueued && onDeleteQueued && (
          <QueuedMessagesPanel
            items={queuedMessages}
            isRunning={isRunning}
            runningAgent={runningAgent}
            artifacts={artifacts}
            pluginAgents={pluginAgents}
            onSendNow={onSendQueuedNow}
            onEdit={onEditQueued}
            onDelete={onDeleteQueued}
          />
        )}

        <form
          ref={formRef}
          className="relative z-[2] rounded-[20px] border border-border bg-surface px-[17px] pb-3 pt-[15px] shadow-l2y-composer transition-[border-color,box-shadow] duration-[140ms] ease-[ease] focus-within:border-border-strong data-[dragging=true]:border-brand data-[dragging=true]:bg-[color-mix(in_srgb,var(--accent-soft)_45%,var(--bg-surface))] data-[dragging=true]:shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_18%,transparent)] max-[640px]:rounded-[16px] max-[640px]:px-2.5 max-[640px]:pb-1.5 max-[640px]:pt-2"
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

          <ComposerAttachmentTray
            picker={picker}
            artifacts={artifacts}
            ids={ids}
            pendingFiles={pendingFiles}
            onToggleArtifact={toggleArtifact}
            onRemovePendingFile={removePendingFile}
          />

          {acOpen && (
            <AutocompletePopover
              acContext={acContext}
              acItems={acItems}
              acTotalCount={acTotalCount}
              safeAcIndex={safeAcIndex}
              acBelowCount={acBelowCount}
              acCommandLoading={acCommandLoading}
              acCommandError={acCommandError}
              agyLoading={agyLoading}
              codexLoading={codexLoading}
              onLoadAgyModels={onLoadAgyModels}
              onLoadCodexCapabilities={onLoadCodexCapabilities}
              acListRef={acListRef}
              acActiveRef={acActiveRef}
              onScrollList={updateAcBelowCount}
              onSelect={acceptAutocomplete}
            />
          )}

          <label htmlFor={inputId} className="sr-only">
            消息
          </label>
          <textarea
            id={inputId}
            ref={boxRef}
            className={cn(
              'block h-auto w-full resize-none border-0 bg-transparent text-[14.5px] leading-[1.58] text-ink-primary outline-none placeholder:text-ink-muted [field-sizing:content] [max-block-size:11lh] max-[780px]:text-[16px] max-[640px]:leading-[1.45] max-[640px]:[max-block-size:7lh]',
              empty
                ? '[min-block-size:3.4lh] max-[640px]:[min-block-size:2.2lh]'
                : '[min-block-size:2.6lh] max-[640px]:[min-block-size:1.45lh]',
            )}
            rows={compactMobile && !empty ? 1 : 2}
            value={content}
            readOnly={busy}
            placeholder={
              compactMobile
                ? isRunning && onEnqueue
                  ? '输入消息排队发送...'
                  : bound
                    ? `发消息给 @${activeAgent}（/ 指令）`
                    : '发消息（输入 / 调用技能）'
                : isRunning && onEnqueue
                  ? 'Agent 正在处理中，输入消息将在当前任务完成后自动发送...'
                  : bound
                    ? activeAgent === 'codex'
                      ? '给 @codex 发消息（支持 /指令、$技能 或 @智能体 快捷补全）...'
                      : `给 @${activeAgent} 发消息（支持 /指令 或 @智能体 快捷补全）...`
                    : enabledPluginAgents.length > 0
                      ? '随便问点什么，输入 / 调用技能、@ 召唤插件智能体，支持 Ctrl+V 粘贴文件...'
                      : '随便问点什么，输入 / 调用技能，支持 Ctrl+V 粘贴文件...'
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
              } else if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                (!window.matchMedia('(pointer: coarse)').matches || e.ctrlKey || e.metaKey) &&
                (!isRunning || onEnqueue || Boolean(btwSubmission))
              ) {
                e.preventDefault();
                formRef.current?.requestSubmit();
              }
            }}
          />

          <ComposerToolbar
            bound={bound}
            participants={participants}
            activeAgent={activeAgent}
            onSelectAgent={onSelectAgent}
            persona={persona}
            personas={personas}
            defaultPersonaId={defaultPersonaId}
            onSelectPersona={onSelectPersona}
            onChangeReasoningEffort={onChangeReasoningEffort}
            onSettings={onSettings}
            onOpenSkills={onOpenSkills}
            onOpenMcp={onOpenMcp}
            onOpenMemory={onOpenMemory}
            onOpenCollaborators={onOpenCollaborators}
            agyEffortStops={agyEffortStops}
            agyCaps={agyCaps}
            agyLoading={agyLoading}
            agyUsage={agyUsage}
            agyUsageLoading={agyUsageLoading}
            agyUsageError={agyUsageError}
            activeAgyModelName={activeAgyModel?.name}
            onLoadAgyModels={onLoadAgyModels}
            onUpdateAgyConfig={onUpdateAgyConfig}
            onLoadAgyUsage={onLoadAgyUsage}
            codexCaps={codexCaps}
            codexLoading={codexLoading}
            onUpdateCodexConfig={onUpdateCodexConfig}
            onLoadCodexCapabilities={onLoadCodexCapabilities}
            room={room}
            workspacePath={workspacePath}
            contextRefreshSeq={contextRefreshSeq}
            statsRefreshSeq={statsRefreshSeq}
            runningAgent={runningAgent}
            liveSpeed={liveSpeed}
            onOpenSessionSettings={onOpenSessionSettings}
            onOpenGlobalStats={onOpenGlobalStats}
            busy={busy}
            fileInputRef={fileInputRef}
            pendingFilesCount={pendingFiles.length}
            artifacts={artifacts}
            picker={picker}
            onTogglePicker={() => setPicker((prev) => !prev)}
            attachedArtifactCount={ids.length}
            onCancel={onCancel}
            cancelling={cancelling}
            onHandleCancel={() => void handleCancel()}
            hasEnqueue={Boolean(onEnqueue)}
            hasBtwSubmission={Boolean(btwSubmission)}
            isRunning={isRunning}
            canSubmit={canSubmit}
          />
        </form>

        <div
          className={cn(
            'mt-[7px] flex flex-wrap items-center justify-between gap-2 px-1 text-[11.5px] text-ink-muted max-[640px]:mt-1',
            !hint &&
              !btwSubmission &&
              !activeSlashInvocation &&
              !builtInMention &&
              !activePluginMention &&
              'max-[640px]:hidden',
          )}
        >
          <span className={cn(!hint && 'max-[640px]:hidden')}>
            {hint ||
              (isRunning && onEnqueue
                ? 'Enter 加入排队（当前任务完成后自动发送），Shift+Enter 换行，输入 / 选技能、@ 选智能体'
                : 'Enter 发送，Shift+Enter 换行，输入 / 选技能、@ 选智能体，Ctrl+V 粘贴文件')}
          </span>
          <div className="ml-auto inline-flex items-center gap-2">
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
            {activePluginMention && <span>将由插件智能体「{activePluginMention.name}」执行</span>}
            {bound && approvalMode !== 'manual' && onChangeApprovalMode && (
              <button
                type="button"
                className={cn(
                  'h-[22px] gap-1 rounded-[6px] border px-2 text-[11.5px] font-[550] max-[640px]:hidden',
                  approvalMode === 'ai_guard'
                    ? 'border-[color-mix(in_srgb,var(--accent)_32%,transparent)] bg-brand-soft text-brand-ink hover:not-disabled:bg-[color-mix(in_srgb,var(--accent)_16%,var(--accent-soft))]'
                    : 'border-warn-border bg-warn-soft text-warn hover:not-disabled:bg-[color-mix(in_srgb,var(--warn)_18%,var(--warn-soft))]',
                )}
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
          <div className="mt-[18px] flex flex-wrap justify-center gap-2">
            {starters.map(([Icon, title, desc, prompt]) => (
              <button
                key={title}
                type="button"
                className="h-[34px] gap-[7px] rounded-full border border-transparent bg-rail px-3.5 text-[13px] font-medium text-ink-secondary hover:border-border-strong hover:bg-surface hover:text-ink-primary [&_svg]:text-brand"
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
