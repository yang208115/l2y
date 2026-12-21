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
  Share2,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import { listDirectories, pickDirectory, type DirectoryListing } from '../api/client.js';
import { folderName } from '../format.js';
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
    <header className="topbar">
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
          className="session-title-input"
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
        <div className="session-title-group">
          <button
            type="button"
            className="session-title-btn"
            disabled={!room || saving}
            title={room ? '重命名会话' : path ? '新会话' : '新对话'}
            onClick={() => {
              if (!room) return;
              setDraft(room.title);
              setEditing(true);
            }}
          >
            <span className="truncate">{room?.title ?? (path ? '新会话' : '新对话')}</span>
            {room && <Pencil size={12} className="edit-hint" />}
          </button>
          {room && onGenerateTitle && (utilityAiConfigured || generatingTitle || manualGeneratingTitle) && (
            <button
              type="button"
              className="session-title-ai-btn"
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
        className={path ? 'workspace-chip bound' : 'workspace-chip unbound'}
        onClick={onBind}
        title={path || '绑定本地工作区文件夹'}
      >
        {path ? (
          <>
            <FolderOpen size={14} />
            <span className="truncate">{folderName(path)}</span>
          </>
        ) : (
          <>
            <FolderPlus size={14} />
            <span>绑定工作区</span>
          </>
        )}
      </button>

      {path && (
        <button
          type="button"
          className="collab-cluster"
          title="查看协作者状态"
          onClick={onOpenCollaborators}
        >
          <span className="collab-dots" aria-hidden="true">
            {participants.map((kind) => (
              <span key={kind} className="collab-dot" data-agent={kind} />
            ))}
          </span>
          <span className="collab-label">{participants.length} 位协作者</span>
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

      <div className="topbar-actions">
        {onOpenTeamwork && teamwork && (teamwork.hasTeamwork || teamwork.keepAlive.state === 'background_teamwork') && (
          <button
            type="button"
            className="topbar-teamwork-chip"
            title="打开 Teamwork 子智能体交流与拓扑面板"
            onClick={onOpenTeamwork}
          >
            <span
              className="topbar-teamwork-dot"
              data-live={
                teamwork.aliveSubagentCount > 0 || teamwork.keepAlive.state === 'background_teamwork'
                  ? 'true'
                  : undefined
              }
              aria-hidden="true"
            />
            <Users size={13.5} aria-hidden="true" />
            <span>
              Teamwork {teamwork.aliveSubagentCount}/{Math.max(0, teamwork.agents.length - 1)}
            </span>
          </button>
        )}

        {onOpenShare && (
          <button
            type="button"
            className={hasActiveShare ? 'artifacts-btn has-items' : 'artifacts-btn'}
            title={hasActiveShare ? '管理外部 AI 协作分享（进行中）' : '分享给外部 AI / 访客上传文件'}
            aria-label="分享"
            onClick={onOpenShare}
          >
            <Share2 size={15} />
            <span className="topbar-btn-label">{hasActiveShare ? '分享中' : '分享'}</span>
          </button>
        )}

        <button
          type="button"
          className="session-settings-btn"
          title="会话设置（外部会话 ID 与 Token 统计）"
          aria-label="会话设置"
          onClick={onOpenSessionSettings}
        >
          <SlidersHorizontal size={15} />
          <span className="topbar-btn-label">会话设置</span>
        </button>

        {onToggleWorkbench && (
          <button
            type="button"
            className="workbench-toggle-btn"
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
              className="!mt-0 flex-1"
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
          <div className="recent-ws-list" role="group" aria-label="最近使用的工作区">
            <span className="text-[11.5px] text-[var(--ink-muted)]">最近：</span>
            {recentWorkspaces.map((ws) => (
              <button
                key={ws}
                type="button"
                className="recent-ws-chip"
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

        <div className="dir-browser" aria-label="浏览本地目录">
          <div className="dir-browser-bar">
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
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--ink-secondary)]" title={listing?.current}>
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

          <div className="dir-list">
            {listing && listing.directories.length === 0 ? (
              <div className="px-3 py-4 text-center text-[12px] text-[var(--ink-muted)]">
                此目录下没有子文件夹，可直接绑定当前目录
              </div>
            ) : (
              listing?.directories.map((dir) => (
                <button
                  key={dir.path}
                  type="button"
                  className="dir-row"
                  data-selected={path.trim() === dir.path}
                  disabled={loadingDirs}
                  onClick={() => void browseTo(dir.path, showHidden, true)}
                >
                  <Folder size={14} className="shrink-0 text-[var(--accent-ink)]" />
                  <span className="min-w-0 flex-1 truncate">{dir.name}</span>
                  {dir.isGit && (
                    <span className="dir-git-badge" title="Git 仓库">
                      <GitBranch size={11} />
                      <span>git</span>
                    </span>
                  )}
                  <ChevronRight size={13} className="shrink-0 text-[var(--ink-muted)]" />
                </button>
              ))
            )}
          </div>
        </div>

        <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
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
