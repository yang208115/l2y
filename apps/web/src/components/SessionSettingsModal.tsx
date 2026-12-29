import { useEffect, useId, useRef, useState } from 'react';
import type {
  AgentKind,
  ApprovalMode,
  RoomContextAnalysis,
  RoomSessionStats,
} from '@l2y/shared';
import { RefreshCw } from 'lucide-react';
import { getRoomContext, getRoomStats } from '../api/client.js';
import { folderName } from '../format.js';
import { Modal } from './Modal.js';
import { ExternalSessionsSection } from './session-settings/ExternalSessionsSection.js';
import {
  ALL_AGENTS,
  type SessionSettingsModalProps,
} from './session-settings/helpers.js';
import { RoomConfigSection } from './session-settings/RoomConfigSection.js';
import { StatsAndContextSection } from './session-settings/StatsAndContextSection.js';

export function SessionSettingsModal({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  approvalMode,
  refreshKey = 0,
  initialSection,
  onClose,
  onOpenGlobalStats,
  onBind,
  onRename,
  onSelectPersona,
  onUpdateParticipants,
  onChangeApprovalMode,
}: SessionSettingsModalProps) {
  const baseId = useId();
  const codexIdDom = `${baseId}-codex-sid`;
  const agyIdDom = `${baseId}-agy-sid`;
  const roomIdDom = `${baseId}-room-id`;
  const titleInputId = `${baseId}-title`;
  const personaSelectId = `${baseId}-persona`;
  const tableCaptionId = `${baseId}-token-table`;
  const statsSectionRef = useRef<HTMLElement>(null);

  const [stats, setStats] = useState<RoomSessionStats | null>(null);
  const [contextData, setContextData] = useState<RoomContextAnalysis | null>(null);
  const [contextAgent, setContextAgent] = useState<AgentKind>('personal');
  const [loading, setLoading] = useState(Boolean(room?.id));
  const [error, setError] = useState('');
  const [manualTick, setManualTick] = useState(0);

  const [titleDraft, setTitleDraft] = useState(room?.title ?? '');
  const [savingTitle, setSavingTitle] = useState(false);
  const [savingParticipants, setSavingParticipants] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [configError, setConfigError] = useState('');

  useEffect(() => {
    setTitleDraft(room?.title ?? '');
  }, [room?.id, room?.title]);

  useEffect(() => {
    if (initialSection !== 'stats') return;
    const frame = window.requestAnimationFrame(() => {
      statsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialSection]);

  useEffect(() => {
    if (!room?.id) {
      setStats(null);
      setContextData(null);
      setLoading(false);
      setError('');
      return;
    }

    let disposed = false;
    setLoading(true);
    setError('');
    void Promise.allSettled([getRoomStats(room.id), getRoomContext(room.id)])
      .then(([statsRes, ctxRes]) => {
        if (disposed) return;
        if (statsRes.status === 'fulfilled') {
          setStats(statsRes.value);
        } else {
          setError(
            statsRes.reason instanceof Error
              ? statsRes.reason.message
              : '加载会话统计失败',
          );
        }
        if (ctxRes.status === 'fulfilled') {
          const nextCtx = ctxRes.value;
          setContextData(nextCtx);
          setContextAgent((curr) => {
            if (nextCtx.agents[curr]?.hasData) return curr;
            const firstWithData = (['agy', 'codex', 'personal'] as const).find(
              (kind) => nextCtx.agents[kind].hasData,
            );
            return firstWithData ?? curr;
          });
        }
      })
      .finally(() => {
        if (!disposed) {
          setLoading(false);
        }
      });

    return () => {
      disposed = true;
    };
  }, [room?.id, refreshKey, manualTick]);

  const activeParticipants: AgentKind[] = room?.participants?.length
    ? room.participants
    : ['personal', 'codex', 'agy'];

  const activeCodexKey = stats?.externalSessions.codex
    ? `codex:${stats.externalSessions.codex.sessionId}`
    : '';
  const activeAgyKey = stats?.externalSessions.agy
    ? `agy:${stats.externalSessions.agy.sessionId}`
    : '';
  const extraHistory = (stats?.externalSessionHistory ?? []).filter((item) => {
    const key = `${item.agent}:${item.sessionId}`;
    return key !== activeCodexKey && key !== activeAgyKey;
  });

  async function handleSaveTitle(event: React.FormEvent) {
    event.preventDefault();
    if (!room || savingTitle) return;
    const next = titleDraft.trim();
    if (!next || next === room.title) return;
    setSavingTitle(true);
    setConfigError('');
    try {
      await onRename(next);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : '重命名失败');
    } finally {
      setSavingTitle(false);
    }
  }

  async function handleToggleParticipant(agent: AgentKind) {
    if (!room || savingParticipants) return;
    const exists = activeParticipants.includes(agent);
    if (exists && activeParticipants.length <= 1) return;
    const nextSet = new Set(activeParticipants);
    if (exists) {
      nextSet.delete(agent);
    } else {
      nextSet.add(agent);
    }
    const next = ALL_AGENTS.filter((item) => nextSet.has(item));
    setSavingParticipants(true);
    setConfigError('');
    try {
      await onUpdateParticipants(next);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : '更新协作者失败');
    } finally {
      setSavingParticipants(false);
    }
  }

  function handleSelectApprovalMode(value: ApprovalMode) {
    if (togglingAuto || approvalMode === value) return;
    setTogglingAuto(true);
    void Promise.resolve(onChangeApprovalMode(value)).finally(() => {
      setTogglingAuto(false);
    });
  }

  return (
    <Modal
      title="会话设置"
      subtitle={room ? room.title : workspacePath ? `新会话 · ${folderName(workspacePath)}` : '新对话草稿'}
      className="session-settings-modal"
      onClose={onClose}
      headerExtra={
        room ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => setManualTick((n) => n + 1)}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        ) : undefined
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-1 pr-1 pb-6 pl-0">
        <div className="flex flex-col">
          <ExternalSessionsSection
            room={room}
            stats={stats}
            loading={loading}
            error={error}
            workspacePath={workspacePath}
            baseId={baseId}
            codexIdDom={codexIdDom}
            agyIdDom={agyIdDom}
            extraHistory={extraHistory}
          />

          <StatsAndContextSection
            statsSectionRef={statsSectionRef}
            room={room}
            stats={stats}
            contextData={contextData}
            contextAgent={contextAgent}
            onSelectContextAgent={setContextAgent}
            activeParticipants={activeParticipants}
            loading={loading}
            error={error}
            tableCaptionId={tableCaptionId}
            onOpenGlobalStats={
              onOpenGlobalStats
                ? () => {
                    onClose();
                    onOpenGlobalStats();
                  }
                : undefined
            }
          />

          <RoomConfigSection
            room={room}
            workspacePath={workspacePath}
            persona={persona}
            personas={personas}
            defaultPersonaId={defaultPersonaId}
            approvalMode={approvalMode}
            titleInputId={titleInputId}
            personaSelectId={personaSelectId}
            roomIdDom={roomIdDom}
            titleDraft={titleDraft}
            onChangeTitleDraft={setTitleDraft}
            savingTitle={savingTitle}
            onSaveTitle={(e) => void handleSaveTitle(e)}
            onClose={onClose}
            onBind={onBind}
            onSelectPersona={onSelectPersona}
            activeParticipants={activeParticipants}
            savingParticipants={savingParticipants}
            onToggleParticipant={(agent) => void handleToggleParticipant(agent)}
            togglingAuto={togglingAuto}
            onSelectApprovalMode={handleSelectApprovalMode}
            configError={configError}
          />
        </div>
      </div>
    </Modal>
  );
}
