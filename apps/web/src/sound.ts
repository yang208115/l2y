import { useCallback, useEffect, useState } from 'react';
import { queueUiPreferencesPatch } from './app/ui-preferences-sync.js';

export type NotificationSoundKind = 'approval' | 'question' | 'done' | 'error';
export const DEFAULT_SOUND_ENABLED = true;

const STORAGE_KEY = 'l2y.sound-enabled';
const COOLDOWN_MS = 400;
const soundListeners = new Set<(enabled: boolean) => void>();

interface ToneSpec {
  freq: number;
  startOffset: number;
  duration: number;
  peakGain: number;
  type: OscillatorType;
}

const SOUND_PATTERNS: Record<NotificationSoundKind, ToneSpec[]> = {
  approval: [
    { freq: 587.33, startOffset: 0, duration: 0.16, peakGain: 0.14, type: 'triangle' },
    { freq: 587.33, startOffset: 0, duration: 0.16, peakGain: 0.05, type: 'sine' },
    { freq: 880, startOffset: 0.11, duration: 0.27, peakGain: 0.16, type: 'triangle' },
    { freq: 880, startOffset: 0.11, duration: 0.27, peakGain: 0.06, type: 'sine' },
  ],
  question: [
    { freq: 523.25, startOffset: 0, duration: 0.14, peakGain: 0.12, type: 'sine' },
    { freq: 659.25, startOffset: 0.1, duration: 0.22, peakGain: 0.14, type: 'sine' },
  ],
  done: [
    { freq: 659.25, startOffset: 0, duration: 0.12, peakGain: 0.09, type: 'sine' },
    { freq: 783.99, startOffset: 0.09, duration: 0.19, peakGain: 0.1, type: 'sine' },
  ],
  error: [
    { freq: 440, startOffset: 0, duration: 0.14, peakGain: 0.1, type: 'sine' },
    { freq: 329.63, startOffset: 0.11, duration: 0.21, peakGain: 0.11, type: 'sine' },
  ],
};

interface WebkitWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

let sharedAudioCtx: AudioContext | null = null;
let unlockListenersAttached = false;
const lastPlayedAt = new Map<NotificationSoundKind, number>();

function readStoredSoundEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function writeStoredSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors when site data is blocked.
  }
}

export function readRawStoredSoundEnabled(): boolean | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return undefined;
    return raw !== 'false';
  } catch {
    return undefined;
  }
}

export function hydrateSoundEnabled(next: boolean): void {
  writeStoredSoundEnabled(next);
  for (const listener of soundListeners) {
    listener(next);
  }
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
    return sharedAudioCtx;
  }
  const AudioCtx = window.AudioContext ?? (window as WebkitWindow).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    sharedAudioCtx = new AudioCtx();
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

function unlockAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
}

function ensureAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || unlockListenersAttached) return;
  unlockListenersAttached = true;

  const onUserGesture = () => {
    unlockAudio();
    if (sharedAudioCtx?.state === 'running') {
      window.removeEventListener('pointerdown', onUserGesture, true);
      window.removeEventListener('keydown', onUserGesture, true);
    }
  };

  window.addEventListener('pointerdown', onUserGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onUserGesture, { capture: true, passive: true });
}

function scheduleTone(ctx: AudioContext, baseTime: number, tone: ToneSpec): void {
  const startTime = baseTime + tone.startOffset;
  const attackEnd = startTime + 0.008;
  const stopTime = startTime + tone.duration;

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = tone.type;
  osc.frequency.setValueAtTime(tone.freq, startTime);

  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(tone.peakGain, attackEnd);
  gain.gain.exponentialRampToValueAtTime(0.0001, stopTime);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.onended = () => {
    osc.disconnect();
    gain.disconnect();
  };

  osc.start(startTime);
  osc.stop(stopTime + 0.01);
}

function playPattern(ctx: AudioContext, kind: NotificationSoundKind): void {
  const baseTime = ctx.currentTime + 0.01;
  for (const tone of SOUND_PATTERNS[kind]) {
    scheduleTone(ctx, baseTime, tone);
  }
}

/**
 * Plays a short Web Audio chime for approval, question, completion, or error events.
 */
export function playNotificationSound(
  kind: NotificationSoundKind,
  options?: { force?: boolean },
): void {
  if (!options?.force && !readStoredSoundEnabled()) return;

  const now = Date.now();
  const prev = lastPlayedAt.get(kind) ?? 0;
  if (!options?.force && now - prev < COOLDOWN_MS) return;

  const ctx = getAudioContext();
  if (!ctx) return;

  lastPlayedAt.set(kind, now);

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') {
          playPattern(ctx, kind);
        }
      })
      .catch(() => {});
    return;
  }

  if (ctx.state === 'running') {
    playPattern(ctx, kind);
  }
}

function playBlastSweep(ctx: AudioContext, charge: number): void {
  const level = Math.max(0, charge);
  const intensity = Math.min(1, level * 0.45 + Math.log1p(level) * 0.35);
  const now = ctx.currentTime + 0.005;
  const dur = Math.min(0.46, 0.16 + Math.log1p(level) * 0.16);
  const peakGain = Math.min(0.14, 0.06 + intensity * 0.08);

  // Punchy upward-to-downward sweep pop
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(190 + intensity * 190, now);
  osc.frequency.exponentialRampToValueAtTime(520 + intensity * 520, now + 0.045);
  osc.frequency.exponentialRampToValueAtTime(90 + intensity * 45, now + dur);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    osc.disconnect();
    gain.disconnect();
  };
  osc.start(now);
  osc.stop(now + dur + 0.01);

  // Bright shimmer sparkle on stronger blasts
  if (level >= 0.35) {
    const chime = ctx.createOscillator();
    const chimeGain = ctx.createGain();
    const cStart = now + 0.025;
    const cDur = Math.min(0.38, 0.14 + Math.log1p(level) * 0.12);
    chime.type = 'sine';
    chime.frequency.setValueAtTime(740 + intensity * 520, cStart);
    chime.frequency.exponentialRampToValueAtTime(480 + intensity * 260, cStart + cDur);

    chimeGain.gain.setValueAtTime(0.0001, cStart);
    chimeGain.gain.linearRampToValueAtTime(Math.min(0.085, 0.045 + intensity * 0.04), cStart + 0.01);
    chimeGain.gain.exponentialRampToValueAtTime(0.0001, cStart + cDur);

    chime.connect(chimeGain);
    chimeGain.connect(ctx.destination);
    chime.onended = () => {
      chime.disconnect();
      chimeGain.disconnect();
    };
    chime.start(cStart);
    chime.stop(cStart + cDur + 0.01);
  }

  // Sub-bass thump for overcharged blasts beyond 150%
  if (level >= 1.5) {
    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    const subDur = Math.min(0.42, 0.22 + Math.log1p(level - 1.5) * 0.1);
    sub.type = 'sine';
    sub.frequency.setValueAtTime(125 + Math.min(55, (level - 1.5) * 14), now);
    sub.frequency.exponentialRampToValueAtTime(42, now + subDur);

    subGain.gain.setValueAtTime(0.0001, now);
    subGain.gain.linearRampToValueAtTime(Math.min(0.11, 0.065 + intensity * 0.045), now + 0.014);
    subGain.gain.exponentialRampToValueAtTime(0.0001, now + subDur);

    sub.connect(subGain);
    subGain.connect(ctx.destination);
    sub.onended = () => {
      sub.disconnect();
      subGain.disconnect();
    };
    sub.start(now);
    sub.stop(now + subDur + 0.01);
  }
}

/**
 * Plays a crisp, charge-scaled Web Audio pop/shimmer when releasing the gravity vortex orb.
 */
export function playVortexBlastSound(charge: number): void {
  if (!readStoredSoundEnabled()) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') {
          playBlastSweep(ctx, charge);
        }
      })
      .catch(() => {});
    return;
  }

  if (ctx.state === 'running') {
    playBlastSweep(ctx, charge);
  }
}

/**
 * Manages the user's notification sound preference and unlocks browser audio on first interaction,
 * synchronizing changes across all components in the current tab and across storage events.
 */
export function useSoundEnabled(): {
  enabled: boolean;
  setEnabled: (next: boolean, options?: { playPreview?: boolean }) => void;
  toggle: () => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(readStoredSoundEnabled);

  useEffect(() => {
    ensureAudioUnlockListeners();
  }, []);

  useEffect(() => {
    const onSync = (next: boolean) => {
      setEnabledState(next);
    };
    soundListeners.add(onSync);

    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        const next = readStoredSoundEnabled();
        for (const listener of soundListeners) {
          listener(next);
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      soundListeners.delete(onSync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setEnabled = useCallback((next: boolean, options?: { playPreview?: boolean }) => {
    writeStoredSoundEnabled(next);
    queueUiPreferencesPatch({ soundEnabled: next });
    if (next && options?.playPreview !== false) {
      unlockAudio();
      playNotificationSound('approval', { force: true });
    }
    for (const listener of soundListeners) {
      listener(next);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = !readStoredSoundEnabled();
    setEnabled(next);
  }, [setEnabled]);

  return { enabled, setEnabled, toggle };
}
