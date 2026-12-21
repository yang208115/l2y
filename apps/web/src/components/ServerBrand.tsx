import { useEffect, useState } from 'react';
import { restartServer } from '../api/client.js';
import { BrandMark } from './Avatar.js';
import { ConfirmModal, Modal } from './Modal.js';

const HOLD_MS = 800;
type Phase = 'idle' | 'holding' | 'ready' | 'released' | 'confirm' | 'restarting' | 'done';

export function ServerBrand({ online }: { online: boolean }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const holding = phase === 'holding' || phase === 'ready';
  const busy = phase === 'restarting';

  function cancelHold() {
    setPhase((current) => current === 'holding' || current === 'ready' ? 'idle' : current);
  }

  function releaseHold() {
    setPhase((current) => {
      if (current === 'ready') return 'released';
      return current === 'holding' ? 'idle' : current;
    });
  }

  useEffect(() => {
    if (!holding) return;
    const timer = window.setTimeout(() => {
      setPhase((current) => current === 'holding' ? 'ready' : current);
    }, HOLD_MS);
    window.addEventListener('blur', cancelHold);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', cancelHold);
    };
  }, [holding]);

  useEffect(() => {
    // Let the initiating pointerup finish before the dialog can light-dismiss.
    if (phase === 'released') {
      const timer = window.setTimeout(() => setPhase('confirm'), 0);
      return () => window.clearTimeout(timer);
    }
    if (phase !== 'done') return;
    const timer = window.setTimeout(() => setPhase('idle'), 3000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  async function confirmRestart() {
    if (phase !== 'confirm') return;
    setPhase('restarting');
    try {
      await restartServer();
      setPhase('done');
    } catch (err) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : '请检查后端连接。');
    }
  }

  const status = phase === 'ready' ? '松开确认'
    : busy ? '正在重启…'
    : phase === 'done' ? '已重启'
    : online ? '已连接' : '未连接';
  return (
    <>
      <button
        type="button"
        className="relative gap-[10px] text-left select-none touch-manipulation [-webkit-touch-callout:none]"
        title="长按 0.8 秒，松开后确认重启后端"
        aria-label={`l2y，${status}，长按重启后端`}
        aria-haspopup="dialog"
        disabled={busy}
        onPointerDown={(event) => {
          if (event.isPrimary && event.button === 0) setPhase('holding');
        }}
        onPointerMove={(event) => {
          if (!holding) return;
          // Touch pointers can stay captured after sliding outside the button.
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX < rect.left || event.clientX > rect.right
            || event.clientY < rect.top || event.clientY > rect.bottom) cancelHold();
        }}
        onPointerUp={(event) => {
          if (event.isPrimary && event.button === 0) releaseHold();
        }}
        onPointerCancel={cancelHold}
        onPointerLeave={cancelHold}
        onBlur={cancelHold}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') cancelHold();
          if (event.key !== ' ' && event.key !== 'Enter') return;
          event.preventDefault();
          if (!event.repeat) setPhase('holding');
        }}
        onKeyUp={(event) => {
          if (event.key === ' ' || event.key === 'Enter') releaseHold();
        }}
      >
        <BrandMark size={36} />
        <span>
          <span className="block text-[14.5px] font-[650] tracking-[-0.01em] text-ink-primary">l2y</span>
          <span className="flex items-center gap-[6px] text-[11.5px] text-ink-muted" role="status">
            <span className={online && !busy ? 'presence-dot online' : 'presence-dot'} aria-hidden="true" />
            <span>{status}</span>
          </span>
        </span>
        <span
          aria-hidden="true"
          className="absolute inset-x-0 -bottom-1 h-0.5 origin-left rounded-full bg-brand transition-transform ease-linear motion-reduce:transition-none"
          style={{
            transform: holding ? 'scaleX(1)' : 'scaleX(0)',
            transitionDuration: holding ? `${HOLD_MS}ms` : '0ms',
          }}
        />
      </button>
      {phase === 'confirm' && (
        <ConfirmModal
          title="重启后端？"
          message="所有房间会短暂断线，服务恢复后自动重连。内置终端将关闭，请先保存工作。"
          confirmLabel="确认重启"
          onConfirm={confirmRestart}
          onClose={() => setPhase('idle')}
        />
      )}
      {error && (
        <Modal title="重启未完成" onClose={() => setError('')}>
          <p role="alert">{error}</p>
        </Modal>
      )}
    </>
  );
}
