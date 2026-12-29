import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovalMode, Room, TeamworkSnapshot } from '@l2y/shared';
import {
  ArrowUp,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitBranch,
  Home,
  Loader2,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Plus,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import { listDirectories, pickDirectory, type DirectoryListing } from '../api/client.js';
import { folderName } from '../format.js';
import { cn } from '@/lib/utils';
import { ApprovalModeMenu } from './ApprovalModeMenu.js';
import { Modal } from './Modal.js';

interface Props {
  room?: Room;
  workspacePath: string;
  approvalMode: ApprovalMode;
  safetyGuardReady?: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onBind: () => void;
  onRename: (title: string) => Promise<void>;
  utilityAiConfigured?: boolean;
  generatingTitle?: boolean;
  onGenerateTitle?: () => Promise<void>;
  onChangeApprovalMode: (next: ApprovalMode) => Promise<void> | void;
  onOpenUtilityAiSettings?: () => void;
  onOpenCollaborators: () => void;
  onOpenSessionSettings: () => void;
  onNewChat?: () => void;
  onOpenShare?: () => void;
  hasActiveShare?: boolean;
  teamwork?: TeamworkSnapshot | null;
  onOpenTeamwork?: () => void;
  workbenchOpen?: boolean;
  onToggleWorkbench?: () => void;
}

export function WorkspaceBar({
  room,
  workspacePath,
  approvalMode,
  safetyGuardReady = false,
  collapsed,
  onExpand,
  onBind,
  onRename,
  utilityAiConfigured = false,
  generatingTitle = false,
  onGenerateTitle,
  onChangeApprovalMode,
  onOpenUtilityAiSettings,
  onOpenCollaborators,
  onOpenSessionSettings,
  onNewChat,
  onOpenShare,
  hasActiveShare = false,
  teamwork = null,
  onOpenTeamwork,
  workbenchOpen = false,
  onToggleWorkbench,
}: Props) {
  const path = workspacePath;
  const participants = room?.participants?.length ? room.participants : (['personal', 'codex', 'agy'] as const);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [manualGeneratingTitle, setManualGeneratingTitle] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setEditing(false);
  }, [room?.id]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  async function commitRename() {
    if (!room || saving) return;
    const next = draft.trim();
    setEditing(false);
    if (!next || next === room.title) return;
    setSaving(true);
    try {
      await onRename(next);
    } finally {
      setSaving(false);
    }
  }

  return (
    <header className="flex min-h-[58px] min-w-0 shrink-0 items-center gap-[10px] overflow-clip bg-canvas/92 px-6 pt-[env(safe-area-inset-top)] backdrop-blur-[8px] @max-[960px]/chatcol:gap-1.5 @max-[960px]/chatcol:px-[14px] max-[780px]:min-h-[48px] max-[780px]:gap-1 max-[780px]:px-2.5 max-[640px]:min-h-[44px]">
      {collapsed && (
        <button
          type="button"
          className="icon-btn"
          title="展开侧边栏"
          aria-label="展开侧边栏"
          onClick={onExpand}
        >
          <PanelLeftOpen size={17} />
        </button>
      )}

      {editing && room ? (
        <input
          ref={inputRef}
          className="h-8 w-[min(320px,44vw)] rounded-[8px] border border-brand bg-surface px-[10px] text-[14px] font-semibold text-ink-primary outline-none max-[780px]:min-w-0 max-[780px]:flex-1 max-[780px]:text-[16px]"
          aria-label="会话标题"
          maxLength={120}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitRename();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
            }
          }}
        />
      ) : (
        <div className="flex min-w-12 max-w-[360px] flex-[0_1_auto] items-center gap-0.5 @max-[640px]/chatcol:flex-1 max-[780px]:max-w-none max-[780px]:flex-1">
          <button
            type="button"
            className="group/title h-8 min-w-0 max-w-full justify-start rounded-[8px] px-[9px] text-[14px] font-semibold whitespace-nowrap text-ink-primary hover:not-disabled:bg-subtle @max-[540px]/chatcol:px-1.5"
            disabled={!room || saving}
            title={room ? '重命名会话' : path ? '新会话' : '新对话'}
            onClick={() => {
              if (!room) return;
              setDraft(room.title);
              setEditing(true);
            }}
          >
            <span className="truncate">{room?.title ?? (path ? '新会话' : '新对话')}</span>
            {room && (
              <Pencil
                size={12}
                className="text-ink-muted opacity-0 transition-opacity duration-[140ms] ease-out group-hover/title:opacity-100 group-focus-visible/title:opacity-100 @max-[640px]/chatcol:hidden [@media(hover:none)]:hidden"
              />
            )}
          </button>
          {room && onGenerateTitle && (utilityAiConfigured || generatingTitle || manualGeneratingTitle) && (
            <button
              type="button"
              className={cn(
                'inline-flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-ink-muted transition-[background-color,color] duration-[140ms] ease-out hover:not-disabled:bg-subtle hover:not-disabled:text-brand-ink disabled:cursor-wait disabled:opacity-70',
                !(generatingTitle || manualGeneratingTitle) && '@max-[560px]/chatcol:hidden max-[640px]:hidden',
              )}
              disabled={generatingTitle || manualGeneratingTitle}
              title={generatingTitle || manualGeneratingTitle ? '正在结合上下文生成会话标题...' : '使用辅助 AI 结合上下文生成会话标题'}
              aria-label="生成会话标题"
              onClick={() => {
                if (generatingTitle || manualGeneratingTitle) return;
                setManualGeneratingTitle(true);
                void Promise.resolve(onGenerateTitle()).finally(() => {
                  setManualGeneratingTitle(false);
                });
              }}
            >
              {generatingTitle || manualGeneratingTitle ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Sparkles size={13} />
              )}
            </button>
          )}
        </div>
      )}

      <button
        type="button"
        className={cn(
          'h-[30px] min-w-8 max-w-[280px] flex-[0_1_auto] rounded-[8px] border px-[11px] text-[12.5px] font-[550] whitespace-nowrap @max-[960px]/chatcol:max-w-[150px] @max-[680px]/chatcol:max-w-[112px] @max-[540px]/chatcol:px-2',
          room && '@max-[480px]/chatcol:hidden',
          path
            ? 'border-[color-mix(in_srgb,var(--accent)_22%,transparent)] bg-brand-soft font-mono text-brand-ink hover:bg-[color-mix(in_srgb,var(--accent)_16%,var(--bg-surface))]'
            : 'border-transparent bg-subtle text-ink-secondary hover:border-border-strong hover:bg-brand-soft hover:text-brand-ink',
        )}
        onClick={onBind}
        title={path || '绑定本地工作区文件夹'}
      >
        {path ? (
          <>
            <FolderOpen size={14} />
            <span className="truncate @max-[540px]/chatcol:hidden">{folderName(path)}</span>
          </>
        ) : (
          <>
            <FolderPlus size={14} />
            <span className="@max-[540px]/chatcol:hidden">绑定工作区</span>
          </>
        )}
      </button>

      {path && (
        <button
          type="button"
          className="h-[30px] shrink-0 gap-[6px] rounded-[8px] bg-subtle px-[10px] text-[12px] whitespace-nowrap text-ink-secondary hover:bg-hover hover:text-ink-primary @max-[480px]/chatcol:hidden"
          title="查看协作者状态"
          onClick={onOpenCollaborators}
        >
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            {participants.map((kind) => (
              <span
                key={kind}
                className="size-[7px] rounded-full data-[agent=agy]:bg-agy data-[agent=codex]:bg-codex data-[agent=personal]:bg-brand"
                data-agent={kind}
              />
            ))}
          </span>
          <span className="@max-[960px]/chatcol:hidden max-[780px]:hidden">
            {participants.length} 位协作者
          </span>
        </button>
      )}

      {onNewChat && (
        <button
          type="button"
          className="hidden size-8 shrink-0 rounded-[8px] border border-border bg-surface p-0 text-ink-secondary hover:border-border-strong hover:text-ink-primary max-[780px]:inline-flex"
          title={path ? '在当前工作区新建会话' : '新建对话'}
          aria-label="新建会话"
          onClick={onNewChat}
        >
          <Plus size={16} />
        </button>
      )}

      {path && (
        <ApprovalModeMenu
          mode={approvalMode}
          safetyGuardReady={safetyGuardReady}
          onChange={onChangeApprovalMode}
          onOpenUtilityAiSettings={onOpenUtilityAiSettings}
        />
      )}

      <div className="ml-auto flex shrink-0 items-center gap-2 @max-[640px]/chatcol:gap-1 max-[780px]:ml-0 max-[780px]:gap-1">
        {onOpenTeamwork && teamwork && (teamwork.hasTeamwork || teamwork.keepAlive.state === 'background_teamwork') && (
          <button
            type="button"
            className="inline-flex h-7 cursor-pointer items-center gap-[5px] rounded-full border border-[color-mix(in_srgb,var(--accent)_30%,var(--border-subtle))] bg-brand/10 px-[9px] text-[12px] font-[550] whitespace-nowrap text-brand-ink hover:bg-brand/16 @max-[560px]/chatcol:px-2"
            title="打开 Teamwork 子智能体交流与拓扑面板"
            onClick={onOpenTeamwork}
          >
            <span
              className="size-[6px] rounded-full bg-ink-muted data-[live=true]:bg-[#16a34a] data-[live=true]:shadow-[0_0_0_3px_color-mix(in_srgb,#16a34a_24%,transparent)]"
              data-live={
                teamwork.aliveSubagentCount > 0 || teamwork.keepAlive.state === 'background_teamwork'
                  ? 'true'
                  : undefined
              }
              aria-hidden="true"
            />
            <Users size={13.5} aria-hidden="true" />
            <span>
              <span className="@max-[560px]/chatcol:hidden">Teamwork </span>
              {teamwork.aliveSubagentCount}/{Math.max(0, teamwork.agents.length - 1)}
            </span>
          </button>
        )}

        {onOpenShare && (
          <button
            type="button"
            className={cn(
              'h-8 shrink-0 rounded-[8px] border bg-surface px-[11px] text-[12.5px] font-[550] whitespace-nowrap hover:border-border-strong hover:text-ink-primary @max-[960px]/chatcol:size-8 @max-[960px]/chatcol:px-0 max-[780px]:hidden',
              hasActiveShare
                ? 'border-[color-mix(in_srgb,var(--accent)_30%,var(--border-subtle))] text-brand-ink'
                : 'border-border text-ink-secondary',
            )}
            title={hasActiveShare ? '管理外部 AI 协作分享（进行中）' : '分享给外部 AI / 访客上传文件'}
            aria-label="分享"
            onClick={onOpenShare}
          >
            <Share2 size={15} />
            <span className="@max-[960px]/chatcol:hidden">{hasActiveShare ? '分享中' : '分享'}</span>
          </button>
        )}

        <button
          type="button"
          className="h-8 shrink-0 rounded-[8px] border border-border bg-surface px-[11px] text-[12.5px] font-[550] whitespace-nowrap text-ink-secondary hover:border-border-strong hover:text-ink-primary @max-[960px]/chatcol:size-8 @max-[960px]/chatcol:px-0"
          title="会话设置（外部会话 ID 与 Token 统计）"
          aria-label="会话设置"
          onClick={onOpenSessionSettings}
        >
          <SlidersHorizontal size={15} />
          <span className="@max-[960px]/chatcol:hidden">会话设置</span>
        </button>

        {onToggleWorkbench && (
          <button
            type="button"
            className="size-8 shrink-0 rounded-[8px] border border-border bg-surface p-0 text-ink-secondary hover:border-border-strong hover:text-ink-primary aria-pressed:border-[color-mix(in_srgb,var(--accent)_32%,var(--border-subtle))] aria-pressed:bg-brand-soft aria-pressed:text-brand-ink"
            aria-pressed={workbenchOpen}
            title={workbenchOpen ? '收起右侧工作台 (Ctrl/Cmd+J)' : '打开右侧工作台 (Ctrl/Cmd+J)'}
            aria-label={workbenchOpen ? '收起右侧工作台' : '打开右侧工作台'}
            onClick={onToggleWorkbench}
          >
            <PanelRight size={15} />
          </button>
        )}
      </div>
    </header>
  );
}

export function WorkspaceModal({
  mode,
  workspacePath,
  recentWorkspaces = [],
  onSave,
  onClose,
}: {
  mode: 'workspace' | 'bind';
  workspacePath: string;
  recentWorkspaces?: string[];
  onSave: (path: string) => Promise<void>;
  onClose: () => void;
}) {
  const isAddMode = mode === 'workspace';
  const bound = !isAddMode ? workspacePath : '';
  const [path, setPath] = useState(bound || '');
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [loadingDirs, setLoadingDirs] = useState(false);
  const [picking, setPicking] = useState(false);
  const [browseError, setBrowseError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const browseTo = useCallback(async (targetPath?: string, hidden = showHidden, syncInput = false) => {
    setLoadingDirs(true);
    setBrowseError('');
    try {
      const next = await listDirectories(targetPath, hidden);
      setListing(next);
      if (syncInput) {
        setPath(next.current);
      }
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : '无法读取本地目录');
    } finally {
      setLoadingDirs(false);
    }
  }, [showHidden]);

  useEffect(() => {
    void browseTo(bound || undefined, false, false);
    // Load initial directory listing only on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handlePickNative() {
    if (picking || busy) return;
    setPicking(true);
    setError('');
    setBrowseError('');
    try {
      const res = await pickDirectory(path.trim() || listing?.current);
      if (!res.cancelled && res.path) {
        setPath(res.path);
        void browseTo(res.path, showHidden, false);
      }
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : '打开系统目录选择器失败');
    } finally {
      setPicking(false);
    }
  }

  async function save(value: string) {
    setBusy(true);
    setError('');
    try {
      await onSave(value);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={isAddMode ? '添加工作区' : bound ? '切换工作区目录' : '绑定工作区目录'}
      subtitle={
        isAddMode
          ? '添加本地项目目录到侧边栏工作区，可随时在该目录下发起多个协同会话。'
          : '绑定本地目录后即可使用文件工具，并与 @codex、@agy 协同工作。'
      }
      onClose={onClose}
    >
      <form
        className="fields"
        onSubmit={(e) => {
          e.preventDefault();
          void save(path.trim());
        }}
      >
        <div className="fields">
          <label htmlFor="workspace-path-input">本地目录路径</label>
          <div className="flex items-center gap-2">
            <input
              id="workspace-path-input"
              className="mt-0! flex-1"
              autoFocus
              required
              placeholder={listing ? `${listing.home}/...` : '/home/me/project'}
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            {listing?.canPickNative && (
              <button
                type="button"
                className="btn-secondary shrink-0"
                disabled={busy || picking}
                onClick={() => void handlePickNative()}
              >
                <FolderSearch size={14} />
                <span>{picking ? '选择中...' : '选择文件夹'}</span>
              </button>
            )}
          </div>
        </div>

        {recentWorkspaces.length > 0 && (
          <div className="flex flex-wrap items-center gap-[6px]" role="group" aria-label="最近使用的工作区">
            <span className="text-[11.5px] text-ink-muted">最近：</span>
            {recentWorkspaces.map((ws) => (
              <button
                key={ws}
                type="button"
                className="h-[26px] max-w-[170px] rounded-full border border-border bg-canvas px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary data-[active=true]:border-[color-mix(in_srgb,var(--accent)_45%,transparent)] data-[active=true]:bg-brand-soft data-[active=true]:text-brand-ink"
                data-active={path.trim() === ws}
                title={ws}
                onClick={() => {
                  setPath(ws);
                  void browseTo(ws, showHidden, false);
                }}
              >
                <FolderOpen size={12} />
                <span className="truncate">{folderName(ws)}</span>
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-col overflow-hidden rounded-[12px] border border-border bg-canvas" aria-label="浏览本地目录">
          <div className="flex items-center gap-1 border-b border-border bg-subtle px-2 py-[6px]">
            <button
              type="button"
              className="icon-btn"
              title="回到主目录"
              aria-label="回到主目录"
              disabled={loadingDirs || !listing}
              onClick={() => void browseTo(listing?.home, showHidden, true)}
            >
              <Home size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="上一级目录"
              aria-label="上一级目录"
              disabled={loadingDirs || !listing?.parent}
              onClick={() => listing?.parent && void browseTo(listing.parent, showHidden, true)}
            >
              <ArrowUp size={14} />
            </button>
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-secondary" title={listing?.current}>
              {listing?.current || '正在加载目录...'}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={showHidden ? '隐藏点目录' : '显示隐藏目录'}
              aria-label={showHidden ? '隐藏点目录' : '显示隐藏目录'}
              aria-pressed={showHidden}
              disabled={loadingDirs}
              onClick={() => {
                const next = !showHidden;
                setShowHidden(next);
                void browseTo(listing?.current, next, false);
              }}
            >
              {showHidden ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          </div>

          {browseError && (
            <p role="alert" className="px-3 py-2 text-[12px]">
              {browseError}
            </p>
          )}

          <div className="flex max-h-[196px] flex-col gap-0.5 overflow-y-auto p-1">
            {listing && listing.directories.length === 0 ? (
              <div className="px-3 py-4 text-center text-[12px] text-ink-muted">
                此目录下没有子文件夹，可直接绑定当前目录
              </div>
            ) : (
              listing?.directories.map((dir) => (
                <button
                  key={dir.path}
                  type="button"
                  className="w-full justify-start rounded-[8px] px-2 py-[6px] text-left text-[12.5px] text-ink-primary hover:bg-subtle data-[selected=true]:bg-brand-soft data-[selected=true]:text-brand-ink [@media(pointer:coarse)]:py-2"
                  data-selected={path.trim() === dir.path}
                  disabled={loadingDirs}
                  onClick={() => void browseTo(dir.path, showHidden, true)}
                >
                  <Folder size={14} className="shrink-0 text-brand-ink" />
                  <span className="min-w-0 flex-1 truncate">{dir.name}</span>
                  {dir.isGit && (
                    <span className="inline-flex items-center gap-[3px] rounded-full bg-subtle px-[6px] py-[1px] text-[11px] font-medium text-ink-muted" title="Git 仓库">
                      <GitBranch size={11} />
                      <span>git</span>
                    </span>
                  )}
                  <ChevronRight size={13} className="shrink-0 text-ink-muted" />
                </button>
              ))
            )}
          </div>
        </div>

        <p className="text-[12.5px] leading-relaxed text-ink-muted">
          该目录下的只读操作会自动执行；写入文件和执行终端命令需要经过你的明确批准。
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          {bound && (
            <button
              className="btn-danger-ghost mr-auto"
              type="button"
              disabled={busy}
              onClick={() => void save('')}
            >
              解除绑定
            </button>
          )}
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-primary" disabled={busy || !path.trim()}>
            {isAddMode ? '添加工作区' : bound ? '保存路径' : '绑定目录'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
