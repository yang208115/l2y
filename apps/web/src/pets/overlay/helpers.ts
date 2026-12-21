import type { PetBubble, PetParticle, ShockwaveEffect } from '../engine.js';
import type { PetSessionSignal } from '../store.js';

export interface PetOverlayProps {
  signal: PetSessionSignal;
  onOpenSettings: () => void;
}

export interface ContextMenuState {
  petId: string;
  petName: string;
  isSleeping: boolean;
  x: number;
  y: number;
}

export type VortexTier = 'idle' | 'low' | 'mid' | 'high' | 'overdrive';

export interface DiscreteUiState {
  bubbles: Record<string, PetBubble | undefined>;
  particles: PetParticle[];
  shockwaves: ShockwaveEffect[];
  ballVisible: boolean;
  vortexCharging: boolean;
  vortexLocked: boolean;
  vortexTier: VortexTier;
  vortexChargePct: number;
}

export type OrbHoldState =
  | {
      mode: 'hold';
      pointerId: number;
      pointerType: string;
      offsetX: number;
      offsetY: number;
      buttonEl: HTMLButtonElement | null;
    }
  | {
      mode: 'locked';
    };

export interface DragState {
  petId: string;
  pointerId: number;
  startX: number;
  startY: number;
  maxTravel: number;
}

export function defaultOrbPosition(): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: 1200, y: 700 };
  return {
    x: Math.max(44, window.innerWidth - 48),
    y: Math.max(76, window.innerHeight - 96),
  };
}

export function clampOrbPosition(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number } {
  return {
    x: Math.max(36, Math.min(Math.max(36, width - 36), x)),
    y: Math.max(64, Math.min(Math.max(64, height - 36), y)),
  };
}

export function serializeShockwaves(shockwaves: ReadonlyArray<ShockwaveEffect>): string {
  return shockwaves.map((s) => s.id).join(',');
}

export function focusApprovalDock(reducedMotion: boolean): void {
  const dock = document.querySelector<HTMLElement>('.approval-dock');
  if (!dock) return;
  dock.scrollIntoView({
    behavior: reducedMotion ? 'auto' : 'smooth',
    block: 'nearest',
  });
  const primaryBtn = dock.querySelector<HTMLButtonElement>('.btn-primary, button');
  primaryBtn?.focus({ preventScroll: true });
}

export function serializeBubbles(bubbles: Record<string, PetBubble | undefined>): string {
  return Object.entries(bubbles)
    .map(([id, b]) => (b ? `${id}:${b.tone}:${b.text}:${b.clickableApproval ? 1 : 0}` : `${id}:`))
    .join('|');
}

export function serializeParticles(particles: ReadonlyArray<PetParticle>): string {
  return particles.map((p) => p.id).join(',');
}
