import { useCallback, useEffect, useId, useState } from 'react';
import type {
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  ProfileMemoryStatus,
} from '@l2y/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  FolderInput,
  FolderOpen,
  Layers,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  applyProfileMemoryPatch,
  compileProfileSyncPrompt,
  deleteProfileMemoryProposal,
  getProfileMemoryStatus,
  importProfileMemory,
  pickDirectory,
  updateProfileMemoryConfig,
} from '../api/client.js';
import { CopyButton } from './CopyButton.js';

const DIR_SOURCE_LABELS: Record<ProfileMemoryStatus['dirSource'], string> = {
  settings: '自定义设置',
  env: '环境变量',
  default: '默认托管',
};

const ARCHIVE_SOURCE_LABELS: Record<ProfileMemoryStatus['archiveDbSource'], string> = {
  settings: '独立路径',
  env: '环境变量',
  bundle: '包内自带',
};

export function ProfileMemoryPanel() {
  const [status, setStatus] = useState<ProfileMemoryStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [dirInput, setDirInput] = useState('');
  const [archiveDbInput, setArchiveDbInput] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  const [importSourceDir, setImportSourceDir] = useState('');
  const [importMode, setImportMode] = useState<'copy' | 'bind'>('copy');
  const [importing, setImporting] = useState(false);

  const [showCapsules, setShowCapsules] = useState(false);
  const [expandedCapsuleId, setExpandedCapsuleId] = useState<string | null>(null);
  const [showInbox, setShowInbox] = useState(true);

  const promptTextareaId = useId();
  const [compiledPrompt, setCompiledPrompt] = useState('');
  const [compilingPrompt, setCompilingPrompt] = useState(false);

  const [showPatchBox, setShowPatchBox] = useState(false);
  const [patchJsonText, setPatchJsonText] = useState('');
  const [allowDelete, setAllowDelete] = useState(false);
  const [patchResult, setPatchResult] = useState<ApplyProfileMemoryPatchResult | null>(null);
  const [runningPatch, setRunningPatch] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await getProfileMemoryStatus();
      setStatus(next);
      setDirInput(next.dirSource === 'settings' ? next.dir : '');
      setArchiveDbInput(next.archiveDbSource === 'settings' ? next.archiveDbPath : '');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载三层记忆包状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  async function handleSaveConfig() {
    if (savingConfig) return;
    setSavingConfig(true);
    setError('');
    setNotice('');
    try {
      const next = await updateProfileMemoryConfig({
        profileMemoryDir: dirInput.trim(),
        profileArchiveDbPath: archiveDbInput.trim(),
      });
      setStatus(next);
      setNotice('记忆包路径配置已更新并立即生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新路径配置失败');
    } finally {
      setSavingConfig(false);
    }
  }

  async function handlePickDir(target: 'config' | 'import') {
    setError('');
    try {
      const picked = await pickDirectory(
        target === 'config' ? (dirInput.trim() || status?.dir) : importSourceDir.trim() || undefined,
      );
      if (picked.cancelled || !picked.path) return;
      if (target === 'config') {
        setDirInput(picked.path);
      } else {
        setImportSourceDir(picked.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开目录选择器失败');
    }
  }

  async function handleImport() {
    if (!importSourceDir.trim() || importing) return;
    setImporting(true);
    setError('');
    setNotice('');
    try {
      const res = await importProfileMemory({
        sourceDir: importSourceDir.trim(),
        mode: importMode,
        overwrite: true,
      });
      setStatus(res.status);
      setDirInput(res.status.dirSource === 'settings' ? res.status.dir : '');
      setNotice(
        res.mode === 'copy'
          ? `已导入 ${res.importedFiles.length} 个文件至托管目录${res.snapshotDir ? '（已自动备份旧文件）' : ''}`
          : `已直接绑定外部记忆包目录（共发现 ${res.importedFiles.length} 个记忆文件）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入记忆包失败');
    } finally {
      setImporting(false);
    }
  }

  async function handleDeleteProposal(proposalId: string) {
    setError('');
    setNotice('');
    try {
      await deleteProfileMemoryProposal(proposalId);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除提案失败');
    }
  }

  async function handleCompilePrompt() {
    if (compilingPrompt) return;
    setCompilingPrompt(true);
    setError('');
    try {
      const res = await compileProfileSyncPrompt();
      setCompiledPrompt(res.prompt);
    } catch (err) {
      setError(err instanceof Error ? err.message : '编译同步提示词失败');
    } finally {
      setCompilingPrompt(false);
    }
  }

  async function handleRunPatch(dryRun: boolean) {
    if (!patchJsonText.trim() || runningPatch) return;
    setRunningPatch(true);
    setError('');
    setNotice('');
    try {
      const parsed: unknown = JSON.parse(patchJsonText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('补丁内容必须为 JSON 对象');
      }
      const patchPayload = parsed as NonNullable<ApplyProfileMemoryPatchInput['patch']>;
      const res = await applyProfileMemoryPatch({
        dryRun,
        allowDelete,
        patch: patchPayload,
      });
      setPatchResult(res);
      if (res.applied) {
        setNotice(
          `补丁已原子落盘${res.archivedCount > 0 ? `，并归档 ${res.archivedCount} 条提案` : ''}`,
        );
        await loadStatus();
      } else if (!res.ok) {
        setError(res.error || '门禁校验未通过');
      } else if (dryRun) {
        setNotice('干跑预演校验通过，请核对下方 Diff 后确认应用');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '补丁解析或执行失败');
    } finally {
      setRunningPatch(false);
    }
  }

  return (
    <section className="settings-card gap-3" aria-label="三层个人记忆包管理">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Layers size={15} className="text-[var(--accent-ink)]" />
            <h3 className="m-0 text-[13.5px] font-semibold text-[var(--ink-primary)]">
              三层个人记忆包 (L0 / L1 / L2)
            </h3>
            {status && (
              <span className={`status-pill ${status.enabled ? 'good' : ''}`}>
                {status.enabled ? '已挂载' : '未启用'}
              </span>
            )}
            {status?.enabled && (
              <span className={`status-pill ${status.validation.ok ? 'good' : ''}`}>
                {status.validation.ok ? (
                  <>
                    <CheckCircle2 size={11} />
                    <span>门禁通过</span>
                  </>
                ) : (
                  <>
                    <ShieldAlert size={11} className="text-[var(--danger)]" />
                    <span>{status.validation.errors.length} 项门禁异常</span>
                  </>
                )}
              </span>
            )}
          </div>
          <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--ink-muted)]">
            L0 静态画像进系统提示词（日期级前缀防破缓存），L1 胶囊极速前置路由注入当轮消息，L2 冷归档自动脱敏只读检索，对话新增记忆仅写暂存队列。
          </p>
        </div>

        <button
          type="button"
          className="icon-btn"
          title="刷新记忆包状态"
          aria-label="刷新记忆包状态"
          disabled={loading}
          onClick={() => void loadStatus()}
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {status && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
          <span className="status-pill">
            L0 画像: {status.coreProfileChars} 字
          </span>
          <span className="status-pill">
            L1 胶囊: {status.capsules.length} 颗
          </span>
          <span className="status-pill">
            原子底座: {status.atomCounts.total} 条
          </span>
          <span className={`status-pill ${status.archiveAvailable ? 'good' : ''}`}>
            <Database size={11} />
            <span>
              L2 归档:{' '}
              {status.archiveAvailable
                ? `${status.archiveEntryCount ?? '就绪'} 条 (${ARCHIVE_SOURCE_LABELS[status.archiveDbSource]})`
                : '未检测到'}
            </span>
          </span>
          <span className="status-pill">
            待合并提案: {status.inbox.length} 条
          </span>
        </div>
      )}

      {error && (
        <p role="alert" className="m-0 text-[12px] text-[var(--danger)]">
          {error}
        </p>
      )}
      {notice && (
        <p className="m-0 text-[12px] text-[var(--good)]">
          {notice}
        </p>
      )}

      {status && status.validation.errors.length > 0 && (
        <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] p-2.5 text-[12px]">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--danger)]">
            <AlertTriangle size={13} />
            <span>门禁校验未通过</span>
          </div>
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-[var(--ink-primary)]">
            {status.validation.errors.map((issue, idx) => (
              <li key={`${issue.code}-${idx}`}>
                <code className="text-[11px]">{issue.field}</code>: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Directory configuration & import */}
      <div className="grid gap-2.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-muted)]">
          <span className="truncate" title={status?.dir}>
            当前目录 ({status ? DIR_SOURCE_LABELS[status.dirSource] : '-'}):{' '}
            <code className="text-[var(--ink-primary)]">{status?.dir || '...'}</code>
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="text-[11.5px]">
            自定义记忆包目录（留空则使用环境变量或默认托管）
            <div className="mt-1 flex gap-1.5">
              <input
                value={dirInput}
                onChange={(e) => setDirInput(e.target.value)}
                placeholder={status?.defaultDir || '~/.l2y/profile-memory'}
                className="min-w-0 flex-1"
              />
              <button
                type="button"
                className="btn-secondary shrink-0 px-2.5"
                title="选择记忆包目录"
                onClick={() => void handlePickDir('config')}
              >
                <FolderOpen size={13} />
              </button>
            </div>
          </label>
          <label className="text-[11.5px]">
            独立 L2 archive.db 路径（可选）
            <input
              value={archiveDbInput}
              onChange={(e) => setArchiveDbInput(e.target.value)}
              placeholder={status ? `${status.dir}/archive.db` : 'archive.db'}
              className="mt-1 w-full"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            className="btn-secondary text-[12px]"
            disabled={savingConfig}
            onClick={() => {
              setDirInput('');
              setArchiveDbInput('');
              void updateProfileMemoryConfig({ profileMemoryDir: '', profileArchiveDbPath: '' })
                .then((next) => {
                  setStatus(next);
                  setNotice('已恢复默认记忆包寻址路径');
                })
                .catch((err) => setError(err instanceof Error ? err.message : '恢复默认路径失败'));
            }}
          >
            恢复默认路径
          </button>
          <button
            type="button"
            className="btn-primary text-[12px]"
            disabled={savingConfig}
            onClick={() => void handleSaveConfig()}
          >
            {savingConfig ? '应用中...' : '应用路径设置'}
          </button>
        </div>

        <div className="border-t border-[var(--border-subtle)] pt-2">
          <div className="mb-1 text-[11.5px] font-medium text-[var(--ink-secondary)]">
            一键导入外部记忆包文件夹
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              value={importSourceDir}
              onChange={(e) => setImportSourceDir(e.target.value)}
              placeholder="输入或选择包含 core_profile.md / capsules.json 的源文件夹..."
              className="min-w-[200px] flex-1"
            />
            <button
              type="button"
              className="btn-secondary px-2.5"
              title="选择源记忆包目录"
              onClick={() => void handlePickDir('import')}
            >
              <FolderOpen size={13} />
            </button>
            <select
              aria-label="导入模式"
              value={importMode}
              onChange={(e) => setImportMode(e.target.value as 'copy' | 'bind')}
              className="w-auto text-[12px]"
            >
              <option value="copy">复制到托管目录</option>
              <option value="bind">直接引用外部目录</option>
            </select>
            <button
              type="button"
              className="btn-primary text-[12px]"
              disabled={importing || !importSourceDir.trim()}
              onClick={() => void handleImport()}
            >
              <FolderInput size={13} />
              <span>{importing ? '导入中...' : '导入'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* L1 Capsules drawer */}
      {status && status.capsules.length > 0 && (
        <div className="rounded-[10px] border border-[var(--border-subtle)] p-2.5">
          <button
            type="button"
            className="flex w-full items-center justify-between text-left text-[12.5px] font-medium text-[var(--ink-primary)]"
            onClick={() => setShowCapsules((prev) => !prev)}
          >
            <span className="flex items-center gap-1.5">
              {showCapsules ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>L1 记忆胶囊 ({status.capsules.length} 颗)</span>
            </span>
            <span className="text-[11px] text-[var(--ink-muted)]">仅按触发词前置路由注入当轮消息</span>
          </button>

          {showCapsules && (
            <div className="mt-2 grid max-h-[280px] gap-1.5 overflow-y-auto pr-1">
              {status.capsules.map((cap) => {
                const expanded = expandedCapsuleId === cap.id;
                return (
                  <div
                    key={cap.id}
                    className="rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px]"
                  >
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 text-left"
                      onClick={() => setExpandedCapsuleId(expanded ? null : cap.id)}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <code className="truncate font-semibold text-[var(--ink-primary)]">
                          {cap.id}
                        </code>
                        <span className="status-pill text-[10.5px]">{cap.category}</span>
                      </div>
                      <span className="shrink-0 text-[11px] text-[var(--ink-muted)]">
                        {Array.from(cap.content.trim()).length} 字
                      </span>
                    </button>
                    <div className="mt-1 truncate text-[11px] text-[var(--ink-muted)]" title={cap.trigger}>
                      触发：{cap.trigger}
                    </div>
                    {expanded && (
                      <p className="mt-1.5 mb-0 whitespace-pre-wrap border-t border-[var(--border-subtle)] pt-1.5 text-[12px] leading-relaxed text-[var(--ink-primary)]">
                        {cap.content}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Pending Inbox Proposals & Sync */}
      {status && status.enabled && (
        <div className="rounded-[10px] border border-[var(--border-subtle)] p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="flex items-center gap-1.5 text-left text-[12.5px] font-medium text-[var(--ink-primary)]"
              onClick={() => setShowInbox((prev) => !prev)}
            >
              {showInbox ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>增量暂存提案队列 ({status.inbox.length})</span>
            </button>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                disabled={compilingPrompt}
                onClick={() => void handleCompilePrompt()}
              >
                <Sparkles size={12} />
                <span>{compilingPrompt ? '编译中...' : '编译同步提示词'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                onClick={() => setShowPatchBox((prev) => !prev)}
              >
                <span>{showPatchBox ? '收起补丁应用' : '应用 JSON 补丁'}</span>
              </button>
            </div>
          </div>

          {showInbox && (
            <div className="mt-2 grid gap-1.5">
              {status.inbox.length === 0 ? (
                <div className="text-[11.5px] text-[var(--ink-muted)]">
                  暂无待合并提案。对话中触发偏好或项目变更时，助手会安全写入 inbox.jsonl 暂存区。
                </div>
              ) : (
                status.inbox.map((item) => (
                  <div
                    key={item.proposal_id}
                    className="flex items-start justify-between gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="status-pill text-[10.5px]">{item.category}</span>
                        <span className="font-medium text-[var(--ink-primary)]">{item.topic}</span>
                        {item.target_capsule_id && (
                          <code className="text-[10.5px] text-[var(--ink-muted)]">
                            -&gt; {item.target_capsule_id}
                          </code>
                        )}
                        <span className="text-[10.5px] text-[var(--ink-muted)]">{item.month}</span>
                      </div>
                      <p className="mt-1 mb-0 whitespace-pre-wrap text-[12px] text-[var(--ink-primary)]">
                        {item.statement}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="icon-btn shrink-0 text-[var(--danger)]"
                      title="删除此提案"
                      aria-label={`删除提案 ${item.proposal_id}`}
                      onClick={() => void handleDeleteProposal(item.proposal_id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {compiledPrompt && (
            <div className="mt-2.5 grid gap-1.5 border-t border-[var(--border-subtle)] pt-2">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="font-medium text-[var(--ink-secondary)]">
                  标准化增量合并提示词（可复制交给 @codex / @agy 生成 JSON Patch）
                </span>
                <CopyButton targetId={promptTextareaId} ariaLabel="复制增量合并提示词" />
              </div>
              <textarea
                id={promptTextareaId}
                readOnly
                rows={6}
                value={compiledPrompt}
                className="font-mono text-[11px]"
              />
            </div>
          )}

          {showPatchBox && (
            <div className="mt-2.5 grid gap-2 border-t border-[var(--border-subtle)] pt-2">
              <textarea
                rows={5}
                value={patchJsonText}
                onChange={(e) => setPatchJsonText(e.target.value)}
                placeholder='粘贴 JSON Patch（含 atoms_upsert / capsules_upsert / core_profile_markdown / consumed_proposal_ids）...'
                className="font-mono text-[11.5px]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="check text-[11.5px]">
                  <input
                    type="checkbox"
                    checked={allowDelete}
                    onChange={(e) => setAllowDelete(e.target.checked)}
                  />
                  <span>允许执行删除操作 (allowDelete)</span>
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="btn-secondary text-[12px]"
                    disabled={runningPatch || !patchJsonText.trim()}
                    onClick={() => void handleRunPatch(true)}
                  >
                    预演 Diff (Dry-Run)
                  </button>
                  <button
                    type="button"
                    className="btn-primary text-[12px]"
                    disabled={runningPatch || !patchJsonText.trim()}
                    onClick={() => void handleRunPatch(false)}
                  >
                    校验并应用落盘
                  </button>
                </div>
              </div>
              {patchResult && patchResult.diff && (
                <pre className="m-0 max-h-[220px] overflow-auto rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[11px] leading-snug text-[var(--ink-primary)]">
                  {patchResult.diff}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
