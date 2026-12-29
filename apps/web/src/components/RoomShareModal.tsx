import { useCallback, useEffect, useState } from 'react';
import { copyTextToClipboard } from '../lib/clipboard.js';
import type { CreateRoomShareInput, Room, RoomShare } from '@l2y/shared';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  UserMinus,
  AlertTriangle,
} from 'lucide-react';
import {
  createRoomShare,
  getRoomShareCopyForAi,
  getShareSettings,
  listRoomShares,
  removeRoomShareGuest,
  revokeRoomShare,
  updateRoomShare,
} from '../api/client.js';
import { formatRelativeTime } from '../format.js';
import { Modal } from './Modal.js';

interface Props {
  room?: Room;
  defaultTitle?: string;
  shareUpdateSeq: number;
  onClose: () => void;
  onOpenGeneralSettings: () => void;
  onCreateFromDraft?: (input: CreateRoomShareInput) => Promise<void>;
  onShareChanged?: (hasActiveShare: boolean) => void;
}

function isLiveShare(share: RoomShare): boolean {
  if (share.status === 'revoked') return false;
  if (share.expiresAt !== undefined && Date.now() > share.expiresAt) return false;
  return true;
}

export function RoomShareModal({
  room,
  defaultTitle = '外部协作',
  shareUpdateSeq,
  onClose,
  onOpenGeneralSettings,
  onCreateFromDraft,
  onShareChanged,
}: Props) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shares, setShares] = useState<RoomShare[]>([]);
  const [publicBaseUrl, setPublicBaseUrl] = useState('');
  const [copiedKey, setCopiedKey] = useState<string>('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  // Create form state
  const [createTitle, setCreateTitle] = useState(room?.title || defaultTitle);
  const [createBackground, setCreateBackground] = useState('');
  const [createPermission, setCreatePermission] = useState<'collaborate' | 'view'>('collaborate');
  const [createAllowWake, setCreateAllowWake] = useState(true);
  const [createMaxTurns, setCreateMaxTurns] = useState(10);
  const [createDays, setCreateDays] = useState(7);

  // Edit state for active share
  const [editBackground, setEditBackground] = useState('');
  const [editMaxTurns, setEditMaxTurns] = useState(10);

  const activeShare = shares.find(isLiveShare);

  useEffect(() => {
    setCreateTitle(room?.title || defaultTitle);
  }, [room?.id, room?.title, defaultTitle]);

  const refresh = useCallback(async () => {
    setError('');
    try {
      if (!room) {
        const settings = await getShareSettings();
        setShares([]);
        setPublicBaseUrl(settings.sharePublicBaseUrl);
        onShareChanged?.(false);
        return;
      }
      const res = await listRoomShares(room.id);
      setShares(res.shares);
      setPublicBaseUrl(res.sharePublicBaseUrl);
      const live = res.shares.find(isLiveShare);
      if (live) {
        setEditBackground(live.background);
        setEditMaxTurns(live.maxConsecutiveAiTurns);
      }
      onShareChanged?.(Boolean(live));
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载分享状态失败');
    } finally {
      setLoading(false);
    }
  }, [room, onShareChanged]);

  useEffect(() => {
    void refresh();
  }, [refresh, shareUpdateSeq]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(''), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  async function copyValue(key: string, value: string) {
    if (await copyTextToClipboard(value)) {
      setCopiedKey(key);
    } else {
      window.prompt('请手动复制以下内容：', value);
    }
  }

  async function handleCreate() {
    if (busy) return;
    setBusy(true);
    setError('');
    const payload: CreateRoomShareInput = {
      title: createTitle.trim() || room?.title || defaultTitle,
      background: createBackground.trim(),
      permission: createPermission,
      allowWakeAgents: createAllowWake,
      maxConsecutiveAiTurns: Math.max(0, Math.min(100, Number(createMaxTurns) || 0)),
      expiresInDays: createDays,
    };
    try {
      if (!room) {
        if (!onCreateFromDraft) {
          throw new Error('无法从空会话创建分享');
        }
        await onCreateFromDraft(payload);
        return;
      }
      await createRoomShare(room.id, payload);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建分享失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyForAi(share: RoomShare) {
    if (!room) return;
    setError('');
    try {
      const res = await getRoomShareCopyForAi(room.id, share.id);
      await copyValue('ai', res.text);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成 AI 接入说明失败');
    }
  }

  async function handleCopyGuestUrl(share: RoomShare) {
    if (!room) return;
    setError('');
    try {
      const res = await getRoomShareCopyForAi(room.id, share.id);
      await copyValue('guest', res.guestUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取访客链接失败');
    }
  }

  async function handleOpenGuestUrl(share: RoomShare) {
    if (!room) return;
    try {
      const res = await getRoomShareCopyForAi(room.id, share.id);
      window.open(res.guestUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开访客页失败');
    }
  }

  async function handleUpdate(patch: Parameters<typeof updateRoomShare>[2]) {
    if (!room || !activeShare || busy) return;
    setBusy(true);
    setError('');
    try {
      await updateRoomShare(room.id, activeShare.id, patch);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新分享设置失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke() {
    if (!room || !activeShare || busy) return;
    setBusy(true);
    setError('');
    try {
      await revokeRoomShare(room.id, activeShare.id);
      setConfirmRevoke(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤回分享失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveGuest(guestId: string) {
    if (!room || !activeShare || busy) return;
    setBusy(true);
    setError('');
    try {
      await removeRoomShareGuest(room.id, activeShare.id, guestId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除协作者失败');
    } finally {
      setBusy(false);
    }
  }

  const activeGuests = activeShare?.guests.filter((g) => g.status === 'active') ?? [];

  return (
    <Modal
      title="外部 AI 协作与文件上传"
      subtitle="通过前端反代暴露 /s/*，让 Gemini 任务模式或外部访客上传文件并 @ 房间 Agent"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {!publicBaseUrl && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-strong bg-subtle px-3 py-2.5 text-[12.5px] text-ink-secondary">
            <span className="flex items-center gap-2">
              <AlertTriangle size={14} className="shrink-0 text-brand" />
              <span>尚未配置分享公网反代域名，当前生成的链接仅本机可访问。</span>
            </span>
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[12px]"
              onClick={() => {
                onClose();
                onOpenGeneralSettings();
              }}
            >
              前往配置域名
            </button>
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px]">
            {error}
          </div>
        )}

        {loading ? (
          <div className="py-8 text-center text-[13px] text-ink-muted">正在加载分享配置...</div>
        ) : activeShare ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-subtle p-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Globe size={15} className="shrink-0 text-[light-dark(#1d6f6a,#58bfb7)]" />
                  <span className="truncate text-[14px] font-semibold text-ink-primary">
                    {activeShare.title}
                  </span>
                  <span className="agent-tag" data-agent="external">
                    {activeShare.status === 'active' ? '进行中' : '已暂停'}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-ink-muted">
                  <span>{activeShare.permission === 'collaborate' ? '可上传与发言' : '只读'}</span>
                  <span>·</span>
                  <span>
                    连续自动唤醒 {activeShare.consecutiveAiTurns}
                    {activeShare.maxConsecutiveAiTurns > 0 ? ` / ${activeShare.maxConsecutiveAiTurns}` : '（不限）'}
                  </span>
                  <span>·</span>
                  <span>
                    {activeShare.expiresAt
                      ? `有效至 ${new Date(activeShare.expiresAt).toLocaleString('zh-CN')}`
                      : '长期有效'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="btn-secondary px-2 py-1 text-[12px]"
                onClick={() => void refresh()}
                title="刷新状态"
              >
                <RefreshCw size={13} />
              </button>
            </div>

            {activeShare.wakePaused && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-brand/40 bg-brand-soft px-3 py-2.5 text-[12.5px]">
                <span className="text-ink-primary">
                  外部协作连续自动唤醒已达上限并暂停（消息仍可正常发送）。
                </span>
                <button
                  type="button"
                  className="btn-primary px-3 py-1 text-[12px]"
                  disabled={busy}
                  onClick={() => void handleUpdate({ resumeWake: true })}
                >
                  恢复自动唤醒
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleCopyForAi(activeShare)}
              >
                {copiedKey === 'ai' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'ai' ? '已复制 AI 接入说明' : '复制给你的 AI'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleCopyGuestUrl(activeShare)}
              >
                {copiedKey === 'guest' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'guest' ? '已复制访客链接' : '复制访客上传页'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleOpenGuestUrl(activeShare)}
              >
                <ExternalLink size={14} />
                <span>打开访客页</span>
              </button>
            </div>

            <div className="flex flex-col gap-2 rounded-xl border border-border p-3">
              <label className="text-[12.5px] font-medium text-ink-secondary">
                任务背景与交付说明（外部 AI 读取 /agent 时可见）
              </label>
              <textarea
                className="min-h-[76px] w-full resize-y rounded-[9px] border border-border-strong bg-canvas px-[11px] py-2 text-[13px] text-ink-primary focus:border-brand focus:bg-surface focus:outline-none max-md:text-[16px]"
                value={editBackground}
                maxLength={2000}
                placeholder="例如：请生成一个低多边形飞船 .glb 模型并上传，完成后 @personal 帮我导入检查"
                onChange={(e) => setEditBackground(e.target.value)}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-3 text-[12.5px]">
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={activeShare.allowWakeAgents}
                      disabled={busy}
                      onChange={(e) => void handleUpdate({ allowWakeAgents: e.target.checked })}
                    />
                    <span>允许 @ 自动唤醒 Agent</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-ink-muted">
                    <span>连续上限</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      className="settings-number-input !h-7 !w-16 !px-2 !text-[12px]"
                      value={editMaxTurns}
                      onChange={(e) => setEditMaxTurns(Number(e.target.value))}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className="btn-secondary px-3 py-1 text-[12px]"
                  disabled={busy}
                  onClick={() =>
                    void handleUpdate({
                      background: editBackground,
                      maxConsecutiveAiTurns: Math.max(0, Math.min(100, Number(editMaxTurns) || 0)),
                    })
                  }
                >
                  保存修改
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-[12.5px] font-medium text-ink-secondary">
                已加入的外部协作者（{activeGuests.length}）
              </div>
              {activeGuests.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border px-3 py-3 text-[12.5px] text-ink-muted">
                  暂时还没有外部 AI 或访客加入。复制上方说明发给 Gemini 任务模式或访客即可接入。
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {activeGuests.map((guest) => (
                    <div
                      key={guest.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-3 py-2 text-[12.5px]"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-ink-primary">@{guest.name}</span>
                          <span className="agent-tag" data-agent="external">
                            {guest.kind === 'ai' ? 'AI' : '访客'}
                          </span>
                          {(guest.model || guest.tool) && (
                            <span className="text-[11.5px] text-ink-muted">
                              {[guest.tool, guest.model].filter(Boolean).join(' / ')}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] text-ink-muted">
                          最近活跃：{formatRelativeTime(guest.lastSeenAt)} · 已读 #{guest.readSeq}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[12px]"
                        disabled={busy}
                        title="移除协作者"
                        onClick={() => void handleRemoveGuest(guest.id)}
                      >
                        <UserMinus size={13} />
                        <span>移除</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() =>
                  void handleUpdate({
                    status: activeShare.status === 'active' ? 'paused' : 'active',
                  })
                }
              >
                {activeShare.status === 'active' ? <Pause size={14} /> : <Play size={14} />}
                <span>{activeShare.status === 'active' ? '暂停分享' : '恢复分享'}</span>
              </button>

              {confirmRevoke ? (
                <div className="flex items-center gap-2">
                  <span className="text-[12px] text-ink-muted">撤回后所有链接立即失效</span>
                  <button
                    type="button"
                    className="btn-secondary px-2.5 py-1 text-[12px]"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-primary px-2.5 py-1 text-[12px]"
                    disabled={busy}
                    onClick={() => void handleRevoke()}
                  >
                    确认撤回
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => setConfirmRevoke(true)}
                >
                  <Trash2 size={14} />
                  <span>撤回分享</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-medium text-ink-secondary">分享标题</label>
              <input
                type="text"
                className="settings-text-input"
                maxLength={120}
                value={createTitle}
                onChange={(e) => setCreateTitle(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-medium text-ink-secondary">
                任务背景说明（可选，外部 AI 打开 /agent 时可见）
              </label>
              <textarea
                className="min-h-[84px] w-full resize-y rounded-[9px] border border-border-strong bg-canvas px-[11px] py-2 text-[13px] text-ink-primary focus:border-brand focus:bg-surface focus:outline-none max-md:text-[16px]"
                maxLength={2000}
                placeholder="写清需要外部 AI 完成的交付内容、格式（如 .glb）和完成后要 @ 哪个本地 Agent"
                value={createBackground}
                onChange={(e) => setCreateBackground(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-[12.5px] text-ink-secondary">
                <span>权限</span>
                <select
                  className="settings-inline-select"
                  value={createPermission}
                  onChange={(e) => setCreatePermission(e.target.value as 'collaborate' | 'view')}
                >
                  <option value="collaborate">可上传文件与发言</option>
                  <option value="view">仅查看</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-[12.5px] text-ink-secondary">
                <span>有效期</span>
                <select
                  className="settings-inline-select"
                  value={createDays}
                  onChange={(e) => setCreateDays(Number(e.target.value))}
                >
                  <option value={1}>1 天</option>
                  <option value={7}>7 天</option>
                  <option value={30}>30 天</option>
                  <option value={0}>长期有效</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-[12.5px] text-ink-secondary">
                <span>连续自动唤醒上限</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  className="settings-number-input"
                  value={createMaxTurns}
                  onChange={(e) => setCreateMaxTurns(Number(e.target.value))}
                />
              </label>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-primary">
              <input
                type="checkbox"
                checked={createAllowWake}
                onChange={(e) => setCreateAllowWake(e.target.checked)}
              />
              <span>允许外部 AI 直接 @ 唤醒房间内的本地 Agent（受本机审批 / AI Guard 保护）</span>
            </label>

            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <button type="button" className="btn-secondary" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleCreate()}
              >
                <Globe size={14} />
                <span>{busy ? '创建中...' : '创建分享链接'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
