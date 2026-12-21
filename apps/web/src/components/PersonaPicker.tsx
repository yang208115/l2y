import { useEffect, useRef, useState } from 'react';
import type { Persona } from '@l2y/shared';
import { Bot, Brain, Check, ChevronDown, Plug, SlidersHorizontal, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.requestAnimationFrame(() => {
      const card = cardRef.current;
      const selected = card?.querySelector<HTMLButtonElement>('[aria-selected="true"]:enabled');
      (selected ?? card)?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(focusTimer);
    };
  }, [open]);

  async function pick(personaId: string) {
    if (saving || disabled) return;
    setSaving(true);
    try {
      await onSelectPersona(personaId);
      setOpen(false);
      triggerRef.current?.focus();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            className="inline-flex h-7 max-w-[270px] min-w-0 items-center gap-1.5 rounded-[7px] px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary aria-expanded:bg-subtle aria-expanded:text-ink-primary"
            disabled={disabled}
            title="快速切换人设与模型"
          />
        }
      >
        <Avatar persona={activePersona} size={18} />
        <span className="truncate font-medium">{activePersona?.name || '个人助手'}</span>
        <span className="truncate text-ink-muted">· {activePersona?.model || '配置模型'}</span>
        <ChevronDown size={13} className="shrink-0" />
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        aria-label="切换个人助手人设"
        className="w-auto max-w-[calc(100vw-24px)] gap-0 rounded-none border-0 bg-transparent p-0 text-ink-primary shadow-none ring-0"
      >
        <div
          ref={cardRef}
          className="flex w-[min(284px,calc(100vw-32px))] flex-col overflow-hidden rounded-[14px] border border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#252422)] shadow-l2y-dialog focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          data-agent="personal"
          tabIndex={-1}
          aria-label="切换个人助手人设"
        >
          <div className="flex items-center justify-between border-b border-border py-2 pr-2.5 pl-3">
            <span className="text-[12.5px] font-semibold text-ink-primary">
              切换人设与模型
            </span>
          </div>

          <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto p-1" role="listbox" aria-label="人设列表">
            {personas.map((item) => {
              const selected = item.id === activePersona?.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={cn(
                    'w-full shrink-0 justify-start gap-[9px] rounded-[8px] px-[9px] py-2 text-left text-[12.5px] text-ink-primary hover:bg-subtle',
                    selected && 'bg-brand-soft font-semibold text-brand-ink hover:bg-brand-soft',
                  )}
                  data-selected={selected}
                  disabled={saving}
                  onClick={() => void pick(item.id)}
                >
                  <Avatar persona={item} size={22} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{item.name}</span>
                      {item.id === defaultId && (
                        <span className="rounded bg-subtle px-1 py-0 text-[10px] font-normal text-ink-muted">
                          默认
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] font-normal text-ink-muted">
                      {item.provider} · {item.model}
                    </div>
                  </div>
                  {selected && <Check size={13} className="shrink-0 text-brand-ink" />}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-1 border-t border-border bg-canvas p-1.5 [&>*:last-child:nth-child(odd)]:col-span-full">
            <button
              type="button"
              className="h-7 gap-[5px] rounded-[7px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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
                className="h-7 gap-[5px] rounded-[7px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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
                className="h-7 gap-[5px] rounded-[7px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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
                className="h-7 gap-[5px] rounded-[7px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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
              className="h-7 gap-[5px] rounded-[7px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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
      </PopoverContent>
    </Popover>
  );
}
