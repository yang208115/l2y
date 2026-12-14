import { useEffect, useRef, useState } from 'react';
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
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  async function pick(personaId: string) {
    if (saving || disabled) return;
    setSaving(true);
    try {
      await onSelectPersona(personaId);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div ref={wrapRef} className="reasoning-popover-wrap">
      {open && (
        <div className="agy-model-popover persona-popover" role="dialog" aria-label="切换个人助手人设">
          <div className="agy-model-popover-header">
            <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
              切换人设与模型
            </span>
          </div>

          <div className="agy-model-list" role="listbox" aria-label="人设列表">
            {personas.map((item) => {
              const selected = item.id === activePersona?.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="agy-model-item persona-popover-item"
                  data-selected={selected}
                  disabled={saving}
                  onClick={() => void pick(item.id)}
                >
                  <Avatar persona={item} size={22} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{item.name}</span>
                      {item.id === defaultId && (
                        <span className="rounded px-1 py-0 text-[10px] bg-[var(--bg-subtle)] text-[var(--ink-muted)]">
                          默认
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-[var(--ink-muted)]">
                      {item.provider} · {item.model}
                    </div>
                  </div>
                  {selected && <Check size={13} className="shrink-0 text-[var(--accent-ink)]" />}
                </button>
              );
            })}
          </div>

          <div className="persona-popover-footer flex-wrap">
            <button
              type="button"
              className="persona-popover-action"
              onClick={() => {
                setOpen(false);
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
                  setOpen(false);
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
                  setOpen(false);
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
                  setOpen(false);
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
                setOpen(false);
                onOpenMemory();
              }}
            >
              <Brain size={12} />
              <span>记忆库</span>
            </button>
          </div>
        </div>
      )}

      <button
        type="button"
        className="model-chip persona-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title="快速切换人设与模型"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Avatar persona={activePersona} size={18} />
        <span className="truncate font-medium">{activePersona?.name || '个人助手'}</span>
        <span className="truncate text-[var(--ink-muted)]">· {activePersona?.model || '配置模型'}</span>
        <ChevronDown size={13} className="shrink-0" />
      </button>
    </div>
  );
}
