import type { FormEvent } from 'react';
import type { AgentKind, ApprovalMode, Persona, Room } from '@l2y/shared';
import {
  FolderOpen,
  FolderPlus,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { CopyButton } from '../CopyButton.js';
import { AGENT_LABELS, ALL_AGENTS } from './helpers.js';

export function RoomConfigSection({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  approvalMode,
  titleInputId,
  personaSelectId,
  roomIdDom,
  titleDraft,
  onChangeTitleDraft,
  savingTitle,
  onSaveTitle,
  onClose,
  onBind,
  onSelectPersona,
  activeParticipants,
  savingParticipants,
  onToggleParticipant,
  togglingAuto,
  onSelectApprovalMode,
  configError,
}: {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  approvalMode: ApprovalMode;
  titleInputId: string;
  personaSelectId: string;
  roomIdDom: string;
  titleDraft: string;
  onChangeTitleDraft: (next: string) => void;
  savingTitle: boolean;
  onSaveTitle: (event: FormEvent) => void;
  onClose: () => void;
  onBind: () => void;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  activeParticipants: AgentKind[];
  savingParticipants: boolean;
  onToggleParticipant: (agent: AgentKind) => void;
  togglingAuto: boolean;
  onSelectApprovalMode: (mode: ApprovalMode) => void;
  configError: string;
}) {
  return (
    <section className="settings-row">
      <div className="settings-row-head">
        <div>
          <h2 className="settings-row-title">会话配置</h2>
          <p className="settings-row-desc">
            调整当前会话的标题、绑定工作区、默认人设、参与协作者和工具审批策略。
          </p>
        </div>
      </div>

      {configError && (
        <p role="alert" className="m-0 text-[12.5px]">
          {configError}
        </p>
      )}

      <div className="overflow-hidden rounded-[10px] border border-border bg-canvas">
        <form
          className="flex items-center gap-[14px] px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]"
          onSubmit={onSaveTitle}
        >
          <label
            htmlFor={titleInputId}
            className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto"
          >
            会话标题
          </label>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <input
              id={titleInputId}
              className="settings-text-input"
              maxLength={120}
              disabled={!room || savingTitle}
              placeholder={room ? '输入会话标题' : '发送首条消息后自动命名'}
              value={titleDraft}
              onChange={(e) => onChangeTitleDraft(e.target.value)}
            />
            {room && (
              <button
                type="submit"
                className="btn-secondary shrink-0"
                disabled={savingTitle || !titleDraft.trim() || titleDraft.trim() === room.title}
              >
                {savingTitle ? '保存中...' : '保存'}
              </button>
            )}
          </div>
        </form>

        <div className="flex items-center gap-[14px] border-t border-border px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]">
          <span className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto">
            工作区目录
          </span>
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span
              className="min-w-0 truncate font-mono text-[12.5px] text-ink-secondary"
              title={workspacePath || '未绑定'}
            >
              {workspacePath || '未绑定（纯对话模式）'}
            </span>
            <button
              type="button"
              className="btn-secondary shrink-0"
              onClick={() => {
                onClose();
                onBind();
              }}
            >
              {workspacePath ? <FolderOpen size={14} /> : <FolderPlus size={14} />}
              <span>{workspacePath ? '切换目录' : '绑定工作区'}</span>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-[14px] border-t border-border px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]">
          <label
            htmlFor={personaSelectId}
            className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto"
          >
            默认人设
          </label>
          <div className="min-w-0 flex-1">
            <select
              id={personaSelectId}
              className="settings-inline-select"
              value={room?.defaultPersonaId ?? persona?.id ?? defaultPersonaId}
              onChange={(e) => void onSelectPersona(e.target.value)}
            >
              {personas.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.provider} · {item.model})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-[14px] border-t border-border px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]">
          <span className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto">
            启用协作者
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              {ALL_AGENTS.map((agent) => {
                const enabled = activeParticipants.includes(agent);
                const isLast = enabled && activeParticipants.length <= 1;
                return (
                  <button
                    key={agent}
                    type="button"
                    className="h-[30px] gap-[6px] rounded-[8px] border border-border bg-surface px-[10px] text-[12px] font-[550] text-ink-muted hover:not-disabled:border-border-strong hover:not-disabled:text-ink-primary aria-pressed:border-[color-mix(in_srgb,var(--accent)_42%,var(--border-subtle))] aria-pressed:bg-brand-soft aria-pressed:text-brand-ink"
                    aria-pressed={enabled}
                    disabled={!room || savingParticipants || isLast}
                    title={
                      !room
                        ? '发送首条消息创建会话后可调整'
                        : isLast
                          ? '至少保留一位协作者'
                          : enabled
                            ? `点击停用 @${agent}`
                            : `点击启用 @${agent}`
                    }
                    onClick={() => onToggleParticipant(agent)}
                  >
                    <span
                      className="size-[7px] rounded-full data-[agent=agy]:bg-agy data-[agent=codex]:bg-codex data-[agent=personal]:bg-brand"
                      data-agent={agent}
                      aria-hidden="true"
                    />
                    <span>{AGENT_LABELS[agent]}</span>
                  </button>
                );
              })}
            </div>
            {!room && (
              <span className="text-[11.5px] text-ink-muted">
                发送首条消息创建会话后可自定义启用哪些协作者。
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-[14px] border-t border-border px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]">
          <span className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto">
            工具审批策略
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="text-[12.5px] text-ink-muted">
              {workspacePath
                ? approvalMode === 'auto'
                  ? '自动批准：当前会话的所有工具调用将直接放行'
                  : approvalMode === 'ai_guard'
                    ? 'AI 安全风控：先经千问决策模型评估（复用辅助 AI 密钥），低危放行、高危拦截、可疑转人工'
                    : '手动审批：写文件或执行命令前会请求你的确认'
                : '绑定工作区后可配置当前会话的工具审批策略'}
            </span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="工具审批策略">
              {(
                [
                  { value: 'manual', label: '手动审批', Icon: Shield },
                  { value: 'ai_guard', label: 'AI 安全风控', Icon: ShieldAlert },
                  { value: 'auto', label: '自动批准', Icon: ShieldCheck },
                ] as const
              ).map(({ value, label, Icon }) => {
                const active = approvalMode === value;
                return (
                  <button
                    key={value}
                    type="button"
                    className="h-[30px] shrink-0 gap-[6px] rounded-[8px] border border-transparent bg-subtle px-[10px] text-[12px] font-[550] whitespace-nowrap text-ink-secondary hover:not-disabled:bg-hover hover:not-disabled:text-ink-primary aria-[pressed=false]:border-transparent aria-[pressed=false]:bg-subtle aria-[pressed=false]:text-ink-secondary aria-[pressed=false]:hover:not-disabled:bg-hover aria-[pressed=false]:hover:not-disabled:text-ink-primary aria-pressed:data-[mode=ai_guard]:border-[color-mix(in_srgb,var(--accent)_32%,transparent)] aria-pressed:data-[mode=ai_guard]:bg-brand-soft aria-pressed:data-[mode=ai_guard]:text-brand-ink aria-pressed:data-[mode=ai_guard]:hover:not-disabled:bg-[color-mix(in_srgb,var(--accent)_16%,var(--accent-soft))] aria-pressed:data-[mode=auto]:border-warn-border aria-pressed:data-[mode=auto]:bg-warn-soft aria-pressed:data-[mode=auto]:text-warn aria-pressed:data-[mode=auto]:hover:not-disabled:bg-[color-mix(in_srgb,var(--warn)_18%,var(--warn-soft))] aria-pressed:data-[mode=manual]:border-transparent aria-pressed:data-[mode=manual]:bg-subtle aria-pressed:data-[mode=manual]:text-ink-secondary aria-pressed:data-[mode=manual]:hover:not-disabled:bg-hover aria-pressed:data-[mode=manual]:hover:not-disabled:text-ink-primary"
                    data-mode={value}
                    aria-pressed={active}
                    disabled={!workspacePath || togglingAuto}
                    onClick={() => onSelectApprovalMode(value)}
                  >
                    <Icon size={14} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {room && (
          <div className="flex items-center gap-[14px] border-t border-border px-[14px] py-[11px] max-[639px]:flex-col max-[639px]:items-stretch max-[639px]:gap-[7px]">
            <span className="w-24 shrink-0 text-[12.5px] font-[550] text-ink-secondary max-[639px]:w-auto">
              内部房间 ID
            </span>
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <code
                id={roomIdDom}
                className="text-[12px] text-ink-primary select-all [overflow-wrap:anywhere]"
              >
                {room.id}
              </code>
              <CopyButton targetId={roomIdDom} ariaLabel="复制内部房间 ID" />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
