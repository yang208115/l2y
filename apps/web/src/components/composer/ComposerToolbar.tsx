import type { RefObject } from 'react';
import type {
  AgentKind,
  AgyCapabilities,
  AgyUsageSnapshot,
  Artifact,
  CodexCapabilities,
  LiveSpeedReading,
  Persona,
  ReasoningEffort,
  Room,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
} from '@l2y/shared';
import { ArrowUp, Paperclip, Square, Upload } from 'lucide-react';
import { cn } from '@/lib/utils';
import { reasoningEffortLabel } from '../../reasoning.js';
import { AgentModelPicker } from '../AgentModelPicker.js';
import { ContextUsagePopover } from '../ContextUsagePopover.js';
import { PersonaPicker } from '../PersonaPicker.js';
import { ReasoningSlider } from '../ReasoningSlider.js';
import { SessionSpeedPopover } from '../SessionSpeedPopover.js';

interface ComposerToolbarProps {
  bound: boolean;
  participants: AgentKind[];
  activeAgent: AgentKind;
  onSelectAgent: (agent: AgentKind) => void;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  onChangeReasoningEffort?: (effort: ReasoningEffort | '') => Promise<void>;
  onSettings: () => void;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  onOpenMemory: () => void;
  onOpenCollaborators: () => void;
  agyEffortStops?: Array<{ value: string; label: string }>;
  agyCaps?: AgyCapabilities;
  agyLoading?: boolean;
  agyUsage?: AgyUsageSnapshot | null;
  agyUsageLoading?: boolean;
  agyUsageError?: string;
  activeAgyModelName?: string;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onUpdateAgyConfig?: (input: UpdateAgyConfigInput) => Promise<void>;
  onLoadAgyUsage?: (refresh?: boolean) => Promise<void>;
  codexCaps?: CodexCapabilities;
  codexLoading?: boolean;
  onUpdateCodexConfig: (input: UpdateCodexConfigInput) => Promise<void>;
  onLoadCodexCapabilities?: (refresh?: boolean) => Promise<void>;
  room?: Room;
  workspacePath: string;
  contextRefreshSeq: number;
  statsRefreshSeq?: number;
  runningAgent?: AgentKind;
  liveSpeed: LiveSpeedReading | null;
  onOpenSessionSettings?: () => void;
  onOpenGlobalStats?: () => void;
  busy: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  pendingFilesCount: number;
  artifacts: Artifact[];
  picker: boolean;
  onTogglePicker: () => void;
  attachedArtifactCount: number;
  onCancel?: () => Promise<void>;
  cancelling: boolean;
  onHandleCancel: () => void;
  hasEnqueue: boolean;
  hasBtwSubmission: boolean;
  isRunning: boolean;
  canSubmit: boolean;
}

const MOBILE_AGENT_SHORT: Record<AgentKind, string> = {
  personal: 'P',
  codex: 'C',
  agy: 'A',
};

const AGENT_TITLES: Record<AgentKind, string> = {
  personal: '个人助手 (@personal)',
  codex: 'Codex (@codex)',
  agy: 'Antigravity (@agy)',
};

export function ComposerToolbar({
  bound,
  participants,
  activeAgent,
  onSelectAgent,
  persona,
  personas,
  defaultPersonaId,
  onSelectPersona,
  onChangeReasoningEffort,
  onSettings,
  onOpenSkills,
  onOpenMcp,
  onOpenMemory,
  onOpenCollaborators,
  agyEffortStops,
  agyCaps,
  agyLoading,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  activeAgyModelName,
  onLoadAgyModels,
  onUpdateAgyConfig,
  onLoadAgyUsage,
  codexCaps,
  codexLoading,
  onUpdateCodexConfig,
  onLoadCodexCapabilities,
  room,
  workspacePath,
  contextRefreshSeq,
  statsRefreshSeq,
  runningAgent,
  liveSpeed,
  onOpenSessionSettings,
  onOpenGlobalStats,
  busy,
  fileInputRef,
  pendingFilesCount,
  artifacts,
  picker,
  onTogglePicker,
  attachedArtifactCount,
  onCancel,
  cancelling,
  onHandleCancel,
  hasEnqueue,
  hasBtwSubmission,
  isRunning,
  canSubmit,
}: ComposerToolbarProps) {
  const codexModelId = codexCaps?.selectedModel ?? codexCaps?.model;
  const codexModel = codexCaps?.models.find((model) => model.value === codexModelId);
  const codexEfforts = codexModel?.supportedReasoningEfforts ?? [];
  return (
    <div className="mt-2.5 flex items-center justify-between gap-2.5 pt-1.5 max-[640px]:mt-1 max-[640px]:gap-1.5 max-[640px]:pt-0.5 @max-[600px]/chatcol:mt-1 @max-[600px]/chatcol:gap-1.5 @max-[600px]/chatcol:pt-0.5">
      {bound ? (
        <div
          className="inline-flex shrink-0 items-center gap-0.5 rounded-[9px] bg-subtle p-0.5"
          role="group"
          aria-label="目标智能体"
        >
          {participants.map((kind) => (
            <button
              key={kind}
              type="button"
              className={cn(
                'h-[26px] rounded-[7px] px-[9px] text-[12px] font-semibold text-ink-muted hover:not-disabled:text-ink-primary aria-pressed:bg-surface aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.06)] @max-[600px]/chatcol:h-6 @max-[600px]/chatcol:min-w-6 @max-[600px]/chatcol:px-1.5 @max-[600px]/chatcol:text-[11.5px] max-[780px]:h-6 max-[780px]:min-w-6 max-[780px]:px-1.5 max-[780px]:text-[11.5px]',
                kind === 'personal' && 'aria-pressed:text-brand-ink',
                kind === 'codex' && 'aria-pressed:text-codex',
                kind === 'agy' && 'aria-pressed:text-agy',
              )}
              data-agent={kind}
              title={AGENT_TITLES[kind]}
              aria-label={AGENT_TITLES[kind]}
              aria-pressed={activeAgent === kind}
              onClick={() => onSelectAgent(kind)}
            >
              <span className="@max-[600px]/chatcol:hidden max-[780px]:hidden">@{kind}</span>
              <span className="hidden @max-[600px]/chatcol:inline max-[780px]:inline">
                {MOBILE_AGENT_SHORT[kind]}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <span
          className="agent-tag shrink-0"
          data-agent="personal"
          title={AGENT_TITLES.personal}
        >
          <span className="@max-[600px]/chatcol:hidden max-[780px]:hidden">@personal</span>
          <span className="hidden @max-[600px]/chatcol:inline max-[780px]:inline">P</span>
        </span>
      )}

      <div className="ml-auto inline-flex min-w-0 items-center gap-1.5 @max-[600px]/chatcol:ml-0 @max-[600px]/chatcol:flex-1 @max-[600px]/chatcol:gap-1 max-[640px]:ml-0 max-[640px]:flex-1 max-[640px]:gap-1">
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
                modelName={activeAgyModelName || 'AGY'}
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
          <>
            {(codexEfforts.length > 0 || codexCaps?.selectedReasoningEffort) && (
              <ReasoningSlider
                key={`${workspacePath}:${codexModelId}`}
                effort={codexCaps?.selectedReasoningEffort}
                defaultEffort={codexCaps?.reasoningEffort}
                stops={codexEfforts.map((value) => ({ value, label: reasoningEffortLabel(value) }))}
                modelName={codexModel?.name ?? codexModelId ?? 'Codex'}
                disabled={codexLoading || !workspacePath}
                onChange={(value) => onUpdateCodexConfig({ reasoningEffort: value || null })}
                onOpenModelSettings={onOpenCollaborators}
              />
            )}
            <AgentModelPicker
              agent="codex"
              capabilities={codexCaps}
              loading={codexLoading}
              onSelect={(model) => onUpdateCodexConfig({ model: model || null })}
              onRefresh={() => onLoadCodexCapabilities?.(true) ?? Promise.resolve()}
            />
          </>
        )}

        <div className="inline-flex shrink-0 items-center gap-1.5 @max-[640px]/chatcol:hidden max-[780px]:hidden">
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
            onOpenGlobalStats={onOpenGlobalStats}
          />
        </div>
      </div>

      <div className="inline-flex shrink-0 items-center gap-1.5 max-[640px]:gap-1 @max-[600px]/chatcol:gap-1">
        <button
          type="button"
          className="h-7 rounded-[7px] px-2 text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary aria-expanded:bg-subtle aria-expanded:text-ink-primary max-[640px]:px-1.5"
          title="添加本地文件（支持 Ctrl+V 粘贴或拖拽）"
          aria-label="添加本地文件"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={14} />
          {pendingFilesCount > 0 && <span>{pendingFilesCount}</span>}
        </button>

        {artifacts.length > 0 && (
          <button
            type="button"
            className="h-7 rounded-[7px] px-2 text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary aria-expanded:bg-subtle aria-expanded:text-ink-primary max-[640px]:px-1.5"
            title="引用会话产物"
            aria-expanded={picker}
            onClick={onTogglePicker}
          >
            <Paperclip size={14} />
            {attachedArtifactCount > 0 && <span>{attachedArtifactCount}</span>}
          </button>
        )}

        {onCancel && (
          <button
            type="button"
            className="size-[34px] shrink-0 rounded-full bg-danger text-on-brand hover:not-disabled:bg-[color-mix(in_srgb,var(--danger)_85%,#000)] max-[640px]:size-[30px]"
            title="停止任务"
            aria-label="停止任务"
            disabled={cancelling}
            onClick={onHandleCancel}
          >
            <Square size={13} fill="currentColor" />
          </button>
        )}
        {(!onCancel || hasEnqueue || hasBtwSubmission) && (
          <button
            type="submit"
            className="size-[34px] shrink-0 rounded-full bg-brand text-on-brand hover:not-disabled:bg-brand-strong max-[640px]:size-[30px]"
            title={
              hasBtwSubmission
                ? '发送 /btw 旁路提问（不打断当前任务）'
                : isRunning
                  ? '加入排队（当前任务完成后自动发送）'
                  : '发送消息'
            }
            aria-label={
              hasBtwSubmission
                ? '发送旁路提问'
                : isRunning
                  ? '加入排队发送'
                  : '发送消息'
            }
            disabled={busy || !canSubmit}
          >
            <ArrowUp size={16} strokeWidth={2.4} />
          </button>
        )}
      </div>
    </div>
  );
}
