import { useEffect } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

const feedbackTimers = new WeakMap<HTMLButtonElement, number>();
let listenersRegistered = false;
let lastAnnouncement = '';

function legacyCopy(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

function reportCopyOutcome(button: HTMLButtonElement, ok: boolean): void {
  const tip = button.nextElementSibling;
  const prevTimer = feedbackTimers.get(button);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');

  let message = ok ? '已复制' : '复制失败';
  if (message === lastAnnouncement) {
    message += '\u00A0';
  }
  lastAnnouncement = message;

  if (tip instanceof HTMLElement) {
    tip.textContent = '';
  }
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  if (tip instanceof HTMLElement) {
    window.requestAnimationFrame(() => {
      tip.textContent = message;
    });
  }

  const timer = window.setTimeout(() => {
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    if (tip instanceof HTMLElement) {
      tip.textContent = '';
    }
    feedbackTimers.delete(button);
  }, 1800);
  feedbackTimers.set(button, timer);
}

async function performCopy(button: HTMLButtonElement, target: HTMLElement): Promise<void> {
  const text =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target.value
      : (target.innerText || target.textContent || '').trim();
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
    reportCopyOutcome(button, true);
  } catch {
    reportCopyOutcome(button, legacyCopy(text));
  }
}

function ensureCopyListeners(): void {
  if (listenersRegistered || typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }
  listenersRegistered = true;

  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (rawEvent) => {
        const event = rawEvent as Event & {
          command?: string;
          source?: Element | null;
          target?: EventTarget | null;
        };
        if (
          typeof event.command === 'string'
          && event.command.startsWith('--copy')
          && event.source instanceof HTMLButtonElement
          && event.target instanceof HTMLElement
        ) {
          void performCopy(event.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const button = event.target.closest('button[command^="--copy"]');
      if (!(button instanceof HTMLButtonElement)) return;
      const targetId = button.getAttribute('commandfor');
      if (!targetId) return;
      const target = document.getElementById(targetId);
      if (target) {
        void performCopy(button, target);
      }
    });
  }
}

interface CopyButtonProps {
  targetId: string;
  ariaLabel: string;
  className?: string;
}

/**
 * Accessible copy button backed by Invoker Commands (`command="--copy"` + `commandfor`)
 * with an external live-region feedback bubble.
 */
export function CopyButton({ targetId, ariaLabel, className }: CopyButtonProps) {
  useEffect(() => {
    ensureCopyListeners();
  }, []);

  return (
    <span className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        className={cn(
          'group/copy peer min-h-7 min-w-7 rounded-[7px] border border-border bg-surface px-[7px] text-ink-secondary hover:border-border-strong hover:bg-hover hover:text-ink-primary data-[copied]:border-[color-mix(in_srgb,var(--good)_45%,var(--border-subtle))] data-[copied]:text-good data-[failed]:border-[color-mix(in_srgb,var(--danger)_45%,var(--border-subtle))] data-[failed]:text-danger',
          className,
        )}
        aria-label={ariaLabel}
        title={ariaLabel}
        {...({ command: '--copy', commandfor: targetId } as Record<string, unknown>)}
      >
        <Copy size={13} className="group-data-[copied]/copy:hidden" aria-hidden="true" />
        <Check
          size={13}
          className="hidden group-data-[copied]/copy:inline-block"
          aria-hidden="true"
        />
      </button>
      <span
        className="pointer-events-none absolute right-0 bottom-[calc(100%+6px)] z-[5] rounded-[6px] bg-ink-primary px-[7px] py-0.5 text-[11px] font-[550] whitespace-nowrap text-surface opacity-0 transition-opacity duration-[160ms] ease-out peer-data-[copied]:opacity-100 peer-data-[failed]:opacity-100"
        role="status"
      />
    </span>
  );
}
