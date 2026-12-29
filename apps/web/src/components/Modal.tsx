import {
  useEffect,
  useId,
  useRef,
  type KeyboardEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  headerExtra?: ReactNode;
  bare?: boolean;
  onBeforeCancel?: () => boolean;
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  onKeyUp?: KeyboardEventHandler<HTMLDialogElement>;
  onPointerDown?: PointerEventHandler<HTMLDialogElement>;
}

export function Modal({
  title,
  subtitle,
  children,
  onClose,
  className,
  headerExtra,
  bare = false,
  onBeforeCancel,
  onKeyDown,
  onKeyUp,
  onPointerDown,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }

    // Light-dismiss fallback for browsers without native closedby="any" (e.g. Safari).
    if ('closedBy' in HTMLDialogElement.prototype) {
      return () => {
        if (dialog.open) dialog.close();
      };
    }

    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    let pressedOutside = false;
    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        onCloseRef.current();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={bare ? undefined : titleId}
      aria-label={bare ? title : undefined}
      {...({ closedby: 'any' } as Record<string, unknown>)}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onPointerDown={onPointerDown}
      onCancel={(event) => {
        event.preventDefault();
        if (onBeforeCancel?.()) {
          return;
        }
        onClose();
      }}
    >
      {bare ? (
        children
      ) : (
        <div className="dialog-shell">
          <header className="dialog-head">
            <div className="min-w-0 flex-1">
              <h1 id={titleId} className="dialog-title">
                {title}
              </h1>
              {subtitle && <p className="dialog-subtitle">{subtitle}</p>}
            </div>
            {headerExtra && <div className="dialog-head-extra">{headerExtra}</div>}
            <button
              type="button"
              className="icon-btn shrink-0"
              title="关闭"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </header>
          {children}
        </div>
      )}
    </dialog>
  );
}

interface ConfirmModalProps {
  title: string;
  message: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = '删除',
  busy = false,
  onConfirm,
  onClose,
}: ConfirmModalProps) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="text-[13.5px] leading-relaxed text-ink-secondary">{message}</p>
      <div className="actions mt-5">
        <button type="button" className="btn-secondary" autoFocus disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn-primary !bg-danger hover:!opacity-90"
          disabled={busy}
          onClick={() => void onConfirm()}
        >
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
