import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ApprovalMode } from '@l2y/shared';
import { ChevronDown, Shield, ShieldAlert, ShieldCheck, SlidersHorizontal } from 'lucide-react';

interface ApprovalModeOption {
  value: ApprovalMode;
  label: string;
  triggerLabel: string;
  description: string;
  title: string;
}

const APPROVAL_MODE_OPTIONS: ReadonlyArray<ApprovalModeOption> = [
  {
    value: 'manual',
    label: '手动审批',
    triggerLabel: '手动审批',
    description: '高危工具与文件写入前弹窗等待你确认',
    title: '当前为手动审批（写文件与执行命令前需你确认），点击切换模式',
  },
  {
    value: 'ai_guard',
    label: 'AI 安全风控',
    triggerLabel: 'AI 风控中',
    description: '千问决策模型初审，低危放行、高危拦截，可疑项由辅助 AI 结合上下文复审',
    title: '当前为 AI 安全风控（千问决策模型初审，可疑项由辅助 AI 结合上下文复审后放行或转人工），点击切换模式',
  },
  {
    value: 'auto',
    label: '自动批准',
    triggerLabel: '自动批准中',
    description: '本会话内所有工具调用直接放行（高信任场景）',
    title: '当前为自动批准（本会话所有工具调用自动放行），点击切换模式',
  },
];

export interface ApprovalModeMenuProps {
  mode: ApprovalMode;
  disabled?: boolean;
  safetyGuardReady: boolean;
  onChange: (next: ApprovalMode) => Promise<void> | void;
  onOpenUtilityAiSettings?: () => void;
}

function ModeIcon({ mode, size = 14 }: { mode: ApprovalMode; size?: number }) {
  if (mode === 'auto') return <ShieldCheck size={size} aria-hidden="true" />;
  if (mode === 'ai_guard') return <ShieldAlert size={size} aria-hidden="true" />;
  return <Shield size={size} aria-hidden="true" />;
}

export function ApprovalModeMenu({
  mode,
  disabled = false,
  safetyGuardReady,
  onChange,
  onOpenUtilityAiSettings,
}: ApprovalModeMenuProps) {
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const menuId = `${baseId}-menu`;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const focusGroupRef = useRef<HTMLDivElement>(null);
  const enterOnOpenRef = useRef(false);
  const pointerOpenRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);

  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);

  const supportsPopover =
    typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
  const supportsCommandInvoker =
    typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;
  const supportsFocusGroup =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
  const supportsAnchorArea =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

  const activeOption =
    APPROVAL_MODE_OPTIONS.find((item) => item.value === mode) ?? APPROVAL_MODE_OPTIONS[0];

  const getEnabledItems = useCallback((): HTMLButtonElement[] => {
    const group = focusGroupRef.current;
    if (!group) return [];
    return Array.from(group.querySelectorAll<HTMLButtonElement>('button')).filter(
      (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true',
    );
  }, []);

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      const pop = popoverRef.current;
      if (supportsPopover && pop) {
        try {
          if (pop.matches(':popover-open')) {
            pop.hidePopover();
          }
        } catch {
          // Ignore invalid popover state transitions
        }
      } else {
        setExpanded(false);
      }
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [supportsPopover],
  );

  const positionFallback = useCallback(() => {
    const pop = popoverRef.current;
    const trigger = triggerRef.current;
    if (!pop || !trigger || supportsAnchorArea) return;
    const rect = trigger.getBoundingClientRect();
    const popWidth = Math.min(312, Math.max(240, pop.offsetWidth || 288));
    const popHeight = pop.offsetHeight || 220;
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(rect.left, window.innerWidth - popWidth - margin),
    );
    const fitsBelow = rect.bottom + 6 + popHeight <= window.innerHeight - margin;
    const top = fitsBelow
      ? rect.bottom + 6
      : Math.max(margin, rect.top - popHeight - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }, [supportsAnchorArea]);

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop || !supportsPopover) return;

    const handleToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      const isOpen = toggleEvent.newState === 'open';
      setExpanded(isOpen);

      if (isOpen) {
        positionFallback();
        if (enterOnOpenRef.current) {
          enterOnOpenRef.current = false;
          pointerOpenRef.current = false;
          const items = getEnabledItems();
          items[0]?.focus({ preventScroll: true });
        } else if (pointerOpenRef.current) {
          pointerOpenRef.current = false;
          triggerRef.current?.focus({ preventScroll: true });
        }
      } else {
        enterOnOpenRef.current = false;
        pointerOpenRef.current = false;
      }
    };

    pop.addEventListener('toggle', handleToggle);
    return () => pop.removeEventListener('toggle', handleToggle);
  }, [getEnabledItems, positionFallback, supportsPopover]);

  useEffect(() => {
    if (supportsFocusGroup) return;
    const group = focusGroupRef.current;
    if (!group) return;
    group.setAttribute('role', 'menu');
    group.querySelectorAll<HTMLButtonElement>('button:not([role])').forEach((btn) => {
      btn.setAttribute('role', 'menuitem');
    });
  }, [safetyGuardReady, supportsFocusGroup]);

  useEffect(() => {
    if (!expanded) return;
    if (!supportsPopover) {
      positionFallback();
    }
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (supportsPopover) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [closeMenu, expanded, positionFallback, supportsPopover]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  async function handleSelectMode(nextMode: ApprovalMode, fromKeyboard: boolean) {
    if (saving || disabled) return;
    setSaving(true);
    try {
      await onChange(nextMode);
    } finally {
      setSaving(false);
      closeTimerRef.current = window.setTimeout(() => {
        closeMenu(fromKeyboard);
      }, 120);
    }
  }

  function handleTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled || saving) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (expanded) {
        getEnabledItems()[0]?.focus({ preventScroll: true });
        return;
      }
      enterOnOpenRef.current = true;
      pointerOpenRef.current = false;
      if (supportsPopover) {
        triggerRef.current?.click();
      } else {
        setExpanded(true);
        window.requestAnimationFrame(() => getEnabledItems()[0]?.focus({ preventScroll: true }));
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      enterOnOpenRef.current = true;
      pointerOpenRef.current = false;
      if (!supportsPopover) {
        event.preventDefault();
        setExpanded((prev) => {
          const next = !prev;
          if (next) {
            window.requestAnimationFrame(() => getEnabledItems()[0]?.focus({ preventScroll: true }));
          }
          return next;
        });
      }
    }
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if (!supportsFocusGroup && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const items = getEnabledItems();
      if (!items.length) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const nextIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? items.length - 1
            : ((current < 0 ? 0 : current) + (event.key === 'ArrowUp' ? -1 : 1) + items.length)
              % items.length;
      event.preventDefault();
      event.stopPropagation();
      items[nextIndex]?.focus({ preventScroll: true });
    }
  }

  const triggerInvokerProps: Record<string, unknown> = supportsPopover
    ? supportsCommandInvoker
      ? { commandfor: menuId, command: 'toggle-popover' }
      : { popoverTarget: menuId }
    : {
        onClick: () => {
          if (disabled || saving) return;
          setExpanded((prev) => !prev);
        },
      };

  const popoverAttrs: Record<string, unknown> = supportsPopover
    ? { popover: 'auto' }
    : { hidden: !expanded, 'data-fallback-open': expanded ? 'true' : 'false' };

  return (
    <div className="approval-mode-control">
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        className="auto-approve-chip approval-mode-trigger"
        data-mode={mode}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled || saving}
        title={activeOption.title}
        onPointerDown={() => {
          pointerOpenRef.current = true;
          enterOnOpenRef.current = false;
        }}
        onKeyDown={handleTriggerKeyDown}
        {...triggerInvokerProps}
      >
        <ModeIcon mode={mode} size={14} />
        <span className="auto-approve-label">{activeOption.triggerLabel}</span>
        <ChevronDown size={12} className="approval-mode-caret" aria-hidden="true" />
      </button>

      <div
        id={menuId}
        ref={popoverRef}
        className="approval-mode-popover"
        {...popoverAttrs}
      >
        <div
          ref={focusGroupRef}
          className="approval-mode-menu"
          {...({ focusgroup: 'menu nomemory' } as Record<string, unknown>)}
          aria-labelledby={triggerId}
          onKeyDown={handleMenuKeyDown}
        >
          <div role="group" aria-label="工具审批模式" className="approval-mode-group">
            {APPROVAL_MODE_OPTIONS.map((opt) => {
              const checked = mode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  disabled={saving}
                  className="approval-mode-item"
                  data-mode={opt.value}
                  onPointerMove={(e) => {
                    const hit = document.elementFromPoint(e.clientX, e.clientY);
                    if (hit && e.currentTarget.contains(hit)) {
                      e.currentTarget.focus({ preventScroll: true });
                    }
                  }}
                  onClick={(e) => {
                    const fromKeyboard = e.detail === 0;
                    void handleSelectMode(opt.value, fromKeyboard);
                  }}
                >
                  <div className="approval-mode-item-body">
                    <div className="approval-mode-item-head">
                      <ModeIcon mode={opt.value} size={14} />
                      <span className="approval-mode-item-title">{opt.label}</span>
                      {opt.value === 'ai_guard' && (
                        <span
                          className={
                            safetyGuardReady
                              ? 'approval-mode-key-pill ready'
                              : 'approval-mode-key-pill missing'
                          }
                        >
                          {safetyGuardReady ? '复用辅助 AI 密钥' : '未配置辅助 AI 密钥'}
                        </span>
                      )}
                    </div>
                    <span className="approval-mode-item-desc">{opt.description}</span>
                  </div>
                </button>
              );
            })}
          </div>

          {!safetyGuardReady && onOpenUtilityAiSettings && (
            <>
              <hr aria-hidden="true" className="approval-mode-sep" />
              <button
                type="button"
                className="approval-mode-config-link"
                onPointerMove={(e) => {
                  const hit = document.elementFromPoint(e.clientX, e.clientY);
                  if (hit && e.currentTarget.contains(hit)) {
                    e.currentTarget.focus({ preventScroll: true });
                  }
                }}
                onClick={(e) => {
                  const fromKeyboard = e.detail === 0;
                  closeMenu(fromKeyboard);
                  onOpenUtilityAiSettings();
                }}
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
                <span>前往辅助 AI 配置密钥</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
