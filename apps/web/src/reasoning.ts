import type { ReasoningEffort } from '@l2y/shared';

export const REASONING_SLIDER_STOPS: ReadonlyArray<{
  value: ReasoningEffort;
  label: string;
}> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
];

export const REASONING_EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffort | '';
  label: string;
}> = [
  { value: '', label: 'Default' },
  ...REASONING_SLIDER_STOPS,
];

export function reasoningEffortLabel(effort?: string): string {
  if (!effort) return 'Default';
  return REASONING_EFFORT_OPTIONS.find((opt) => opt.value === effort)?.label
    ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}
