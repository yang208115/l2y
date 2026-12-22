import { useState } from 'react';
import type { TeamworkMessage } from '@l2y/shared';
import { CheckCheck, ChevronRight, Loader2, Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getTeamworkMessageFull } from '../../../api/client.js';
import { formatClockTime } from '../../../format.js';
import type { ParsedLocalFileUrl } from '../../../localFileUrl.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../../MarkdownContent.js';

function MessageCard({
  roomId,
  msg,
  dark,
  knownAgentIds,
  workspacePath,
  onSelectAgent,
  onPreviewLocalFile,
}: {
  roomId: string;
  msg: TeamworkMessage;
  dark: boolean;
  knownAgentIds: ReadonlySet<string>;
  workspacePath?: string;
  onSelectAgent?: (convId: string) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}) {
  const [expandedText, setExpandedText] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const displayBody = expandedText ?? msg.preview;
  const isBg = msg.kind === 'background_task';
  const isSys = msg.kind === 'system_notice';

  const senderClickable =
    Boolean(onSelectAgent) && knownAgentIds.has(msg.sender.id.toLowerCase());
  const recipientClickable =
    Boolean(onSelectAgent) && knownAgentIds.has(msg.recipient.id.toLowerCase());

  async function handleExpand() {
    if (expandedText !== null) {
      setExpandedText(null);
      return;
    }
    setLoadingFull(true);
    try {
      const full = await getTeamworkMessageFull(roomId, msg.id);
      setExpandedText(full.content);
    } catch {
      // Keep preview visible on failure.
    } finally {
      setLoadingFull(false);
    }
  }

  const pillClass = (isRoot: boolean, clickable: boolean) =>
    cn(
      'rounded-full border-0 px-2 py-0.5 text-[11px] font-medium leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
      isRoot
        ? 'bg-[var(--wb-elevated)] text-[var(--wb-ink)]'
        : 'bg-agy-soft text-agy',
      clickable && 'cursor-pointer hover:brightness-95 dark:hover:brightness-110',
    );

  return (
    <article
      className={cn(
        'flex flex-col gap-2 rounded-xl border border-[var(--wb-border)] px-3.5 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.025)]',
        isBg || isSys ? 'bg-[var(--wb-surface)]/65' : 'bg-[var(--wb-surface)]',
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          {senderClickable ? (
            <button
              type="button"
              className={pillClass(Boolean(msg.sender.isRoot), true)}
              title={`筛选并查看 ${msg.sender.label}`}
              onClick={() => onSelectAgent?.(msg.sender.id)}
            >
              {msg.sender.label}
            </button>
          ) : (
            <span className={pillClass(Boolean(msg.sender.isRoot), false)}>{msg.sender.label}</span>
          )}
          <span className="text-[11px] text-[var(--wb-muted)]" aria-hidden="true">→</span>
          {recipientClickable ? (
            <button
              type="button"
              className={pillClass(Boolean(msg.recipient.isRoot), true)}
              title={`筛选并查看 ${msg.recipient.label}`}
              onClick={() => onSelectAgent?.(msg.recipient.id)}
            >
              {msg.recipient.label}
            </button>
          ) : (
            <span className={pillClass(Boolean(msg.recipient.isRoot), false)}>{msg.recipient.label}</span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--wb-muted)]">
          {isBg && (
            <span className="rounded-[4px] bg-[var(--wb-elevated)] px-1.5 py-px text-[10.5px]">
              后台任务
            </span>
          )}
          {isSys && (
            <span className="rounded-[4px] bg-[var(--wb-elevated)] px-1.5 py-px text-[10.5px]">
              系统
            </span>
          )}
          {!msg.delivered && (
            <span className="rounded-[4px] bg-warn-soft px-1.5 py-px text-[10.5px] font-medium text-warn">
              待送达
            </span>
          )}
          {msg.readByRecipient && msg.kind === 'agent_message' && (
            <CheckCheck size={12} className="text-good" aria-label="对方已读" />
          )}
          <span className="tabular-nums">{formatClockTime(msg.timestampMs)}</span>
        </span>
      </header>

      {msg.title && (
        <div className="text-[12px] font-semibold text-[var(--wb-ink)]">{msg.title}</div>
      )}

      <div className="text-[12.5px] leading-[1.6] wrap-anywhere">
        {isBg || isSys ? (
          <pre className="m-0 whitespace-pre-wrap break-words rounded-[7px] bg-[var(--wb-bg)]/80 px-2.5 py-2 font-mono text-[11px] leading-[1.5] text-[var(--wb-ink-secondary)]">
            {displayBody}
          </pre>
        ) : (
          <MarkdownContent
            content={displayBody}
            dark={dark}
            workspacePath={workspacePath}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        )}
      </div>

      {msg.truncated && (
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-1 self-start rounded-[5px] border-0 bg-transparent px-0 py-0.5 text-[11.5px] font-medium text-brand-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
          disabled={loadingFull}
          onClick={() => void handleExpand()}
        >
          {loadingFull ? (
            <Loader2 size={12} className="spin" aria-hidden="true" />
          ) : (
            <ChevronRight
              size={12}
              className={cn(
                'motion-safe:transition-transform motion-safe:duration-150',
                expandedText !== null && 'rotate-90',
              )}
              aria-hidden="true"
            />
          )}
          <span>
            {expandedText !== null
              ? '收起全文'
              : `查看全文（${msg.fullLength.toLocaleString()} 字符）`}
          </span>
        </button>
      )}
    </article>
  );
}

interface MessageFeedProps {
  roomId: string;
  messages: TeamworkMessage[];
  dark: boolean;
  knownAgentIds: ReadonlySet<string>;
  workspacePath?: string;
  showAgentMsgs: boolean;
  showBgTasks: boolean;
  showSystemNotices: boolean;
  query: string;
  onToggleAgentMsgs: () => void;
  onToggleBgTasks: () => void;
  onToggleSystemNotices: () => void;
  onQueryChange: (next: string) => void;
  onSelectAgent: (convId: string) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

export function MessageFeed({
  roomId,
  messages,
  dark,
  knownAgentIds,
  workspacePath,
  showAgentMsgs,
  showBgTasks,
  showSystemNotices,
  query,
  onToggleAgentMsgs,
  onToggleBgTasks,
  onToggleSystemNotices,
  onQueryChange,
  onSelectAgent,
  onPreviewLocalFile,
}: MessageFeedProps) {
  const filterPillClass = (active: boolean) =>
    cn(
      'cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
      active
        ? 'border-[color-mix(in_srgb,var(--accent)_40%,transparent)] bg-brand-soft text-brand-ink'
        : 'border-[var(--wb-border)] bg-transparent text-[var(--wb-muted)] hover:bg-[var(--wb-hover)]/60 hover:text-[var(--wb-ink)]',
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[var(--wb-bg)] px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="消息类型筛选">
          <button
            type="button"
            className={filterPillClass(showAgentMsgs)}
            aria-pressed={showAgentMsgs}
            onClick={onToggleAgentMsgs}
          >
            核心交流
          </button>
          <button
            type="button"
            className={filterPillClass(showBgTasks)}
            aria-pressed={showBgTasks}
            onClick={onToggleBgTasks}
          >
            后台任务
          </button>
          <button
            type="button"
            className={filterPillClass(showSystemNotices)}
            aria-pressed={showSystemNotices}
            onClick={onToggleSystemNotices}
          >
            系统通知
          </button>
        </div>

        <label className="flex h-7 min-w-[160px] flex-1 items-center gap-1.5 rounded-[7px] border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 @[520px]/workbench:max-w-[260px] focus-within:border-[var(--wb-border-strong)] focus-within:ring-2 focus-within:ring-ring/30">
          <Search size={12.5} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
          <input
            type="search"
            className="min-w-0 flex-1 border-0 bg-transparent text-[12px] text-[var(--wb-ink)] placeholder:text-[var(--wb-muted)] focus:outline-none"
            value={query}
            placeholder="搜索角色或内容..."
            onChange={(e) => onQueryChange(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[var(--wb-muted)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
              aria-label="清空搜索"
              onClick={() => onQueryChange('')}
            >
              <X size={11} />
            </button>
          )}
        </label>
      </div>

      <div className="flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        {messages.length === 0 ? (
          <div className="flex items-center justify-center gap-1.5 px-4 py-10 text-[12px] text-[var(--wb-muted)]">
            当前筛选条件下暂无消息记录。
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[820px] flex-col gap-2.5 px-4 py-3.5">
            {messages.map((msg) => (
              <MessageCard
                key={msg.id}
                roomId={roomId}
                msg={msg}
                dark={dark}
                knownAgentIds={knownAgentIds}
                workspacePath={workspacePath}
                onSelectAgent={onSelectAgent}
                onPreviewLocalFile={onPreviewLocalFile}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
