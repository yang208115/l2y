import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
} from 'react';
import type { Persona } from '@l2y/shared';
import { Bot, Brain, Check, ChevronDown, Plug, SlidersHorizontal, Sparkles } from 'lucide-react';
import { Avatar } from './Avatar.js';

interface PersonaPickerProps {
  personas: Persona[];
  activePersona?: Persona;
  defaultId: string;
  disabled?: boolean;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  onOpenPersonas: () => void;
  onOpenAgents?: () => void;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  onOpenMemory: () => void;
}

const SUPPORTS_POPOVER =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');

export function PersonaPicker({
  personas,
  activePersona,
  defaultId,
  disabled,
  onSelectPersona,
  onOpenPersonas,
  onOpenAgents,
  onOpenSkills,
  onOpenMcp,
  onOpenMemory,
}: PersonaPickerProps) {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `persona-popover-${safeId}`;
  const anchorName = `--persona-trigger-${safeId}`;

  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closePopover = () => {
    if (SUPPORTS_POPOVER) {
      const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
      el?.hidePopover?.();
    } else {
      setOpen(false);
    }
  };

  useEffect(() => {
    if (!SUPPORTS_POPOVER) return;
    const el = popoverRef.current;
    if (!el) return;
    const onToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      setOpen(toggleEvent.newState === 'open');
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, []);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.requestAnimationFrame(() => {
      const card = cardRef.current;
      const selected = card?.querySelector<HTMLButtonElement>('[aria-selected="true"]:enabled');
      (selected ?? card)?.focus({ preventScroll: true });
    });

    if (SUPPORTS_POPOVER) {
      return () => {
        window.cancelAnimationFrame(focusTimer);
      };
    }

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  async function pick(personaId: string) {
    if (saving || disabled) return;
    setSaving(true);
    try {
      await onSelectPersona(personaId);
      closePopover();
      triggerRef.current?.focus();
    } finally {
      setSaving(false);
    }
  }

  const nativeTriggerAttrs = SUPPORTS_POPOVER
    ? ({ popoverTarget: popoverId } as ButtonHTMLAttributes<HTMLButtonElement>)
    : {};
  const triggerStyle = SUPPORTS_POPOVER ? ({ anchorName } as CSSProperties) : undefined;
  const popoverStyle = SUPPORTS_POPOVER ? ({ positionAnchor: anchorName } as CSSProperties) : undefined;

  const cardContent = (
    <div
      ref={cardRef}
      className="agent-model-popover persona-popover"
      data-agent="personal"
      tabIndex={-1}
      aria-label="切换个人助手人设"
    >
      <div className="agent-model-popover-header">
        <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
          切换人设与模型
        </span>
      </div>

      <div className="agent-model-list" role="listbox" aria-label="人设列表">
        {personas.map((item) => {
          const selected = item.id === activePersona?.id;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={selected}
              className="agent-model-item persona-popover-item"
              data-selected={selected}
              disabled={saving}
              onClick={() => void pick(item.id)}
            >
              <Avatar persona={item} size={22} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium">{item.name}</span>
                  {item.id === defaultId && (
                    <span className="rounded px-1 py-0 text-[10px] font-normal bg-[var(--bg-subtle)] text-[var(--ink-muted)]">
                      默认
                    </span>
                  )}
                </div>
                <div className="truncate text-[11px] font-normal text-[var(--ink-muted)]">
                  {item.provider} · {item.model}
                </div>
              </div>
              {selected && <Check size={13} className="shrink-0 text-[var(--accent-ink)]" />}
            </button>
          );
        })}
      </div>

      <div className="persona-popover-footer">
        <button
          type="button"
          className="persona-popover-action"
          onClick={() => {
            closePopover();
            onOpenPersonas();
          }}
        >
          <SlidersHorizontal size={12} />
          <span>人设</span>
        </button>
        {onOpenAgents && (
          <button
            type="button"
            className="persona-popover-action"
            onClick={() => {
              closePopover();
              onOpenAgents();
            }}
          >
            <Bot size={12} />
            <span>Agent</span>
          </button>
        )}
        {onOpenSkills && (
          <button
            type="button"
            className="persona-popover-action"
            onClick={() => {
              closePopover();
              onOpenSkills();
            }}
          >
            <Sparkles size={12} />
            <span>技能</span>
          </button>
        )}
        {onOpenMcp && (
          <button
            type="button"
            className="persona-popover-action"
            onClick={() => {
              closePopover();
              onOpenMcp();
            }}
          >
            <Plug size={12} />
            <span>MCP</span>
          </button>
        )}
        <button
          type="button"
          className="persona-popover-action"
          onClick={() => {
            closePopover();
            onOpenMemory();
          }}
        >
          <Brain size={12} />
          <span>记忆库</span>
        </button>
      </div>
    </div>
  );

  return (
    <div ref={wrapRef} className="reasoning-popover-wrap min-w-0">
      {SUPPORTS_POPOVER ? (
        <div
          ref={popoverRef}
          id={popoverId}
          {...({ popover: 'auto' } as Record<string, string>)}
          className="agent-model-popover-layer"
          data-agent="personal"
          style={popoverStyle}
          aria-label="切换个人助手人设"
        >
          {cardContent}
        </div>
      ) : (
        open && (
          <div
            className="agent-model-popover-layer agent-model-popover-fallback"
            data-agent="personal"
            aria-label="切换个人助手人设"
          >
            {cardContent}
          </div>
        )
      )}

      <button
        ref={triggerRef}
        type="button"
        className="model-chip persona-chip"
        aria-expanded={open}
        aria-controls={SUPPORTS_POPOVER ? popoverId : undefined}
        disabled={disabled}
        title="快速切换人设与模型"
        style={triggerStyle}
        onClick={SUPPORTS_POPOVER ? undefined : () => setOpen((prev) => !prev)}
        {...nativeTriggerAttrs}
      >
        <Avatar persona={activePersona} size={18} />
        <span className="truncate font-medium">{activePersona?.name || '个人助手'}</span>
        <span className="truncate text-[var(--ink-muted)]">· {activePersona?.model || '配置模型'}</span>
        <ChevronDown size={13} className="shrink-0" />
      </button>
    </div>
  );
}
