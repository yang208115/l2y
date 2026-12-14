import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applySessionSignal,
  cancelVortex,
  createWorld,
  endDrag,
  moveDrag,
  moveVortex,
  releaseVortex,
  setPetNap,
  spawnBall,
  startDrag,
  startVortex,
  stepWorld,
  syncRoster,
  type PetBubble,
  type PetParticle,
  type ShockwaveEffect,
  type SimulationWorld,
} from './engine.js';
import { playVortexBlastSound } from '../sound.js';
import {
  BALL_GRID_SIZE,
  drawBuiltinPetToCanvas,
  drawPixelBallToCanvas,
  isBuiltinSpeciesId,
  isSticker,
  SPRITE_DEFINITIONS,
} from './sprites.js';
import {
  PET_SIZE_PX,
  subscribePetCommands,
  usePetsSettings,
  type PetSessionSignal,
} from './store.js';

interface PetOverlayProps {
  signal: PetSessionSignal;
  onOpenSettings: () => void;
}

interface ContextMenuState {
  petId: string;
  petName: string;
  isSleeping: boolean;
  x: number;
  y: number;
}

type VortexTier = 'idle' | 'low' | 'mid' | 'high' | 'overdrive';

interface DiscreteUiState {
  bubbles: Record<string, PetBubble | undefined>;
  particles: PetParticle[];
  shockwaves: ShockwaveEffect[];
  ballVisible: boolean;
  vortexCharging: boolean;
  vortexLocked: boolean;
  vortexTier: VortexTier;
  vortexChargePct: number;
}

function defaultOrbPosition(): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: 1200, y: 700 };
  return {
    x: Math.max(44, window.innerWidth - 48),
    y: Math.max(76, window.innerHeight - 96),
  };
}

function clampOrbPosition(x: number, y: number, width: number, height: number): { x: number; y: number } {
  return {
    x: Math.max(36, Math.min(Math.max(36, width - 36), x)),
    y: Math.max(64, Math.min(Math.max(64, height - 36), y)),
  };
}

function serializeShockwaves(shockwaves: ReadonlyArray<ShockwaveEffect>): string {
  return shockwaves.map((s) => s.id).join(',');
}

function focusApprovalDock(reducedMotion: boolean): void {
  const dock = document.querySelector<HTMLElement>('.approval-dock');
  if (!dock) return;
  dock.scrollIntoView({
    behavior: reducedMotion ? 'auto' : 'smooth',
    block: 'nearest',
  });
  const primaryBtn = dock.querySelector<HTMLButtonElement>('.btn-primary, button');
  primaryBtn?.focus({ preventScroll: true });
}

function serializeBubbles(bubbles: Record<string, PetBubble | undefined>): string {
  return Object.entries(bubbles)
    .map(([id, b]) => (b ? `${id}:${b.tone}:${b.text}:${b.clickableApproval ? 1 : 0}` : `${id}:`))
    .join('|');
}

function serializeParticles(particles: ReadonlyArray<PetParticle>): string {
  return particles.map((p) => p.id).join(',');
}

/**
 * Full-screen retro pixel companion layer driven by a 60fps ref-backed physics loop.
 */
export function PetOverlay({ signal, onOpenSettings }: PetOverlayProps) {
  const { settings, setEnabled, togglePaused } = usePetsSettings();
  const petSize = PET_SIZE_PX[settings.size];

  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [orbHint, setOrbHint] = useState('');
  const [uiState, setUiState] = useState<DiscreteUiState>({
    bubbles: {},
    particles: [],
    shockwaves: [],
    ballVisible: false,
    vortexCharging: false,
    vortexLocked: false,
    vortexTier: 'idle',
    vortexChargePct: 0,
  });

  const customTemplateMap = useMemo(
    () => new Map(settings.customTemplates.map((t) => [t.id, t])),
    [settings.customTemplates],
  );

  const worldRef = useRef<SimulationWorld | null>(null);
  if (!worldRef.current) {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const h = typeof window !== 'undefined' ? window.innerHeight : 800;
    worldRef.current = createWorld(w, h, petSize);
  }

  const actorRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const spriteWrapRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const shadowRefs = useRef<Record<string, HTMLSpanElement | null>>({});
  const canvasRefs = useRef<Record<string, HTMLCanvasElement | null>>({});
  const customImgRefs = useRef<Record<string, HTMLImageElement | null>>({});
  const drawnSpriteKeysRef = useRef<Record<string, string>>({});
  const ballElRef = useRef<HTMLDivElement | null>(null);
  const ballCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const orbElRef = useRef<HTMLDivElement | null>(null);
  const orbFieldElRef = useRef<HTMLDivElement | null>(null);
  const orbIconElRef = useRef<SVGSVGElement | null>(null);
  const orbHudFillRef = useRef<HTMLSpanElement | null>(null);
  const orbPosRef = useRef<{ x: number; y: number }>(defaultOrbPosition());
  const orbHoldRef = useRef<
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
      }
    | null
  >(null);
  const orbHintTimerRef = useRef<number | undefined>(undefined);

  const dragStateRef = useRef<{
    petId: string;
    pointerId: number;
    startX: number;
    startY: number;
    maxTravel: number;
  } | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const signalRef = useRef(signal);
  signalRef.current = signal;

  const showOrbHint = useCallback((text: string) => {
    setOrbHint(text);
    if (orbHintTimerRef.current !== undefined) {
      window.clearTimeout(orbHintTimerRef.current);
    }
    orbHintTimerRef.current = window.setTimeout(() => {
      setOrbHint('');
      orbHintTimerRef.current = undefined;
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (orbHintTimerRef.current !== undefined) {
        window.clearTimeout(orbHintTimerRef.current);
      }
    };
  }, []);

  const abortOrbCharge = useCallback(() => {
    const hold = orbHoldRef.current;
    if (hold?.mode === 'hold' && hold.buttonEl) {
      try {
        if (hold.buttonEl.hasPointerCapture(hold.pointerId)) {
          hold.buttonEl.releasePointerCapture(hold.pointerId);
        }
      } catch {
        // Ignore capture cleanup errors if element detached or capture already released.
      }
    }
    orbHoldRef.current = null;
    const world = worldRef.current;
    if (world) {
      cancelVortex(world, settingsRef.current);
    }
    if (orbFieldElRef.current) {
      orbFieldElRef.current.style.transform = 'scale(0.8)';
      orbFieldElRef.current.style.opacity = '0';
    }
    if (orbIconElRef.current) {
      orbIconElRef.current.style.transform = 'rotate(0deg)';
    }
    setUiState((prev) =>
      prev.vortexCharging || prev.vortexLocked
        ? {
            ...prev,
            vortexCharging: false,
            vortexLocked: false,
            vortexTier: 'idle',
            vortexChargePct: 0,
          }
        : prev,
    );
  }, []);

  const commitOrbRelease = useCallback(
    (suppressHint = false) => {
      const hold = orbHoldRef.current;
      const world = worldRef.current;
      if (!hold || !world) return;
      if (hold.mode === 'hold' && hold.buttonEl) {
        try {
          if (hold.buttonEl.hasPointerCapture(hold.pointerId)) {
            hold.buttonEl.releasePointerCapture(hold.pointerId);
          }
        } catch {
          // Ignore capture cleanup errors if capture was already dropped.
        }
      }
      orbHoldRef.current = null;

      const res = releaseVortex(
        world,
        performance.now(),
        settingsRef.current.showBubbles,
        reducedMotionRef.current,
        settingsRef.current,
      );
      if (orbFieldElRef.current) {
        orbFieldElRef.current.style.transform = 'scale(0.8)';
        orbFieldElRef.current.style.opacity = '0';
      }
      if (orbIconElRef.current) {
        orbIconElRef.current.style.transform = 'rotate(0deg)';
      }

      if (res.blasted) {
        playVortexBlastSound(res.charge);
        setUiState((prev) => ({
          ...prev,
          shockwaves: world.shockwaves.slice(),
          particles: world.particles.slice(),
          vortexCharging: false,
          vortexLocked: false,
          vortexTier: 'idle',
          vortexChargePct: 0,
        }));
      } else {
        setUiState((prev) => ({
          ...prev,
          vortexCharging: false,
          vortexLocked: false,
          vortexTier: 'idle',
          vortexChargePct: 0,
        }));
        if (!suppressHint) {
          showOrbHint('按住蓄力松手崩飞 · 右键可锁定免按');
        }
      }
    },
    [showOrbHint],
  );

  // Listen to OS reduced-motion preference changes
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mql.matches);
    setReducedMotion(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Sync active pets & size into world
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    drawnSpriteKeysRef.current = {};
    if (!settings.enabled) {
      setMenu(null);
      if (orbHoldRef.current || world.vortex) {
        abortOrbCharge();
      }
      return;
    }
    syncRoster(
      world,
      settings.activePets,
      petSize,
      window.innerWidth,
      window.innerHeight,
    );
    for (const entity of world.entities) {
      const actorEl = actorRefs.current[entity.id];
      if (actorEl) {
        actorEl.style.transform = `translate3d(${entity.x.toFixed(1)}px, ${(entity.y + entity.hopY).toFixed(1)}px, 0)`;
      }
      if (isBuiltinSpeciesId(entity.speciesId)) {
        const canvas = canvasRefs.current[entity.id];
        const ctx = canvas?.getContext('2d');
        if (ctx) {
          drawBuiltinPetToCanvas(ctx, entity.speciesId, entity.pose, entity.frameIndex);
          drawnSpriteKeysRef.current[entity.id] = `${entity.speciesId}:${entity.pose}:${entity.frameIndex}`;
        }
      }
    }
  }, [settings.enabled, settings.activePets, petSize, abortOrbCharge]);

  // Sync AI session signals into world
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    applySessionSignal(world, signal, settings, performance.now());
  }, [signal, settings]);

  // Subscribe to explicit pet commands (throw ball, nap all, wake all)
  useEffect(() => {
    return subscribePetCommands((cmd) => {
      const world = worldRef.current;
      if (!world) return;
      const now = performance.now();
      if (cmd.type === 'throw_ball') {
        spawnBall(world, now, cmd.originX, cmd.originY);
      } else if (cmd.type === 'nap_all') {
        for (const entity of world.entities) {
          setPetNap(world, entity.id, true, now);
        }
      } else if (cmd.type === 'wake_all') {
        for (const entity of world.entities) {
          setPetNap(world, entity.id, false, now);
        }
      }
    });
  }, []);

  // Draw pixel ball sprite once mounted and apply initial coordinates immediately
  useEffect(() => {
    if (!uiState.ballVisible) return;
    const canvas = ballCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (ctx) {
      drawPixelBallToCanvas(ctx);
    }
    const ball = worldRef.current?.ball;
    if (ball && ballElRef.current) {
      ballElRef.current.style.transform = `translate3d(${ball.x.toFixed(1)}px, ${ball.y.toFixed(1)}px, 0) rotate(${ball.rotationDeg.toFixed(1)}deg)`;
      ballElRef.current.style.opacity = ball.opacity.toFixed(2);
    }
  }, [uiState.ballVisible]);

  // Track viewport resize and cursor position for gentle curiosity
  useEffect(() => {
    const onResize = () => {
      const world = worldRef.current;
      if (!world) return;
      syncRoster(
        world,
        settingsRef.current.activePets,
        PET_SIZE_PX[settingsRef.current.size],
        window.innerWidth,
        window.innerHeight,
      );
      const clamped = clampOrbPosition(
        orbPosRef.current.x,
        orbPosRef.current.y,
        window.innerWidth,
        window.innerHeight,
      );
      orbPosRef.current = clamped;
      if (orbElRef.current) {
        orbElRef.current.style.transform = `translate3d(${(clamped.x - 21).toFixed(1)}px, ${(clamped.y - 21).toFixed(1)}px, 0)`;
      }
      if (world.vortex?.active) {
        moveVortex(world, clamped.x, clamped.y);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const world = worldRef.current;
      if (!world) return;
      world.pointer.x = e.clientX;
      world.pointer.y = e.clientY;
      world.pointer.movedAt = performance.now();
      world.pointer.modalOpen = Boolean(document.querySelector('dialog[open]'));

      const hold = orbHoldRef.current;
      if (hold?.mode === 'hold' && hold.pointerId === e.pointerId) {
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          commitOrbRelease();
          return;
        }
        const next = clampOrbPosition(
          e.clientX - hold.offsetX,
          e.clientY - hold.offsetY,
          window.innerWidth,
          window.innerHeight,
        );
        orbPosRef.current = next;
        if (orbElRef.current) {
          orbElRef.current.style.transform = `translate3d(${(next.x - 21).toFixed(1)}px, ${(next.y - 21).toFixed(1)}px, 0)`;
        }
        moveVortex(world, next.x, next.y);
      }
    };

    const onWindowPointerUp = (e: PointerEvent) => {
      const hold = orbHoldRef.current;
      if (hold?.mode === 'hold' && hold.pointerId === e.pointerId) {
        commitOrbRelease();
      }
    };

    const onWindowPointerCancel = (e: PointerEvent) => {
      const hold = orbHoldRef.current;
      if (hold?.mode !== 'hold' || hold.pointerId !== e.pointerId) return;
      // Ignore spurious pointercancel while primary mouse button is still held down.
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 1) return;
      commitOrbRelease();
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (orbHoldRef.current || worldRef.current?.vortex)) {
        abortOrbCharge();
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden && (orbHoldRef.current || worldRef.current?.vortex)) {
        abortOrbCharge();
      }
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    window.addEventListener('keydown', onWindowKeyDown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      window.removeEventListener('keydown', onWindowKeyDown);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [abortOrbCharge, commitOrbRelease]);

  // Keep orb positioned cleanly on mount or toggle, and cancel charge if paused/hidden
  useEffect(() => {
    if (!settings.enabled || !settings.showVortexOrb || settings.paused) {
      const world = worldRef.current;
      if (world && (orbHoldRef.current || world.vortex)) {
        abortOrbCharge();
      }
      if (!settings.enabled || !settings.showVortexOrb) return;
    }
    const clamped = clampOrbPosition(
      orbPosRef.current.x,
      orbPosRef.current.y,
      window.innerWidth,
      window.innerHeight,
    );
    orbPosRef.current = clamped;
    if (orbElRef.current) {
      orbElRef.current.style.transform = `translate3d(${(clamped.x - 21).toFixed(1)}px, ${(clamped.y - 21).toFixed(1)}px, 0)`;
    }
  }, [settings.enabled, settings.showVortexOrb, settings.paused, settings.activePets.length, abortOrbCharge]);

  // Close floating context menu on outside click or Escape
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

  // Main 60fps imperative animation & DOM transform loop
  useEffect(() => {
    if (!settings.enabled || settings.activePets.length === 0) return;

    let rafId = 0;
    let lastTime = performance.now();
    let lastUiSync = 0;
    let lastBubbleKey = '';
    let lastParticleKey = '';
    let lastShockwaveKey = '';
    let lastBallVisible = false;
    let lastVortexKey = '';

    const tick = (now: number) => {
      const world = worldRef.current;
      if (!world) return;

      const dt = (now - lastTime) / 1000;
      lastTime = now;

      world.pointer.modalOpen = Boolean(document.querySelector('dialog[open]'));
      stepWorld(world, dt, now, settingsRef.current, reducedMotionRef.current);

      const bubblesSnapshot: Record<string, PetBubble | undefined> = {};

      for (const entity of world.entities) {
        const actorEl = actorRefs.current[entity.id];
        if (actorEl) {
          actorEl.style.transform = `translate3d(${entity.x.toFixed(1)}px, ${(entity.y + entity.hopY).toFixed(1)}px, 0)`;
          actorEl.dataset.dragging =
            entity.behavior === 'dragged' || entity.behavior === 'vortex_pull' ? 'true' : 'false';
          actorEl.dataset.pose = entity.pose;
          if (entity.bubble) {
            actorEl.style.setProperty('--pet-x', `${entity.x}px`);
          }
        }

        const spriteWrap = spriteWrapRefs.current[entity.id];
        if (spriteWrap) {
          spriteWrap.style.transform = `scaleX(${entity.facing}) rotate(${entity.tiltDeg.toFixed(1)}deg)`;
        }

        const shadowEl = shadowRefs.current[entity.id];
        if (shadowEl) {
          const liftRatio = Math.min(1, Math.abs(entity.hopY) / 48);
          const scale = 1 - liftRatio * 0.35;
          shadowEl.style.transform = `translateY(${(-entity.hopY).toFixed(1)}px) scale(${scale.toFixed(2)})`;
          shadowEl.style.opacity = `${(0.85 - liftRatio * 0.45).toFixed(2)}`;
        }

        if (isBuiltinSpeciesId(entity.speciesId)) {
          const key = `${entity.speciesId}:${entity.pose}:${entity.frameIndex}`;
          if (drawnSpriteKeysRef.current[entity.id] !== key) {
            const canvas = canvasRefs.current[entity.id];
            const ctx = canvas?.getContext('2d');
            if (ctx) {
              drawBuiltinPetToCanvas(ctx, entity.speciesId, entity.pose, entity.frameIndex);
              drawnSpriteKeysRef.current[entity.id] = key;
            }
          }
        } else {
          const customImg = customImgRefs.current[entity.id];
          if (customImg) {
            customImg.dataset.pose = entity.pose;
          }
        }

        if (entity.bubble && (settingsRef.current.showBubbles || entity.bubble.clickableApproval)) {
          bubblesSnapshot[entity.id] = entity.bubble;
        }
      }

      if (world.ball && world.ball.active && ballElRef.current) {
        ballElRef.current.style.transform = `translate3d(${world.ball.x.toFixed(1)}px, ${world.ball.y.toFixed(1)}px, 0) rotate(${world.ball.rotationDeg.toFixed(1)}deg)`;
        ballElRef.current.style.opacity = world.ball.opacity.toFixed(2);
      }

      const vortex = world.vortex;
      const charge = vortex?.active ? vortex.charge : 0;
      const spinDeg = vortex?.active ? vortex.spinDeg : 0;
      if (orbFieldElRef.current) {
        if (vortex?.active && !reducedMotionRef.current) {
          orbFieldElRef.current.style.transform = `scale(${(1 + Math.min(2.1, Math.log1p(charge) * 0.72)).toFixed(2)}) rotate(${spinDeg.toFixed(1)}deg)`;
          orbFieldElRef.current.style.opacity = `${Math.min(1, 0.45 + charge * 0.55).toFixed(2)}`;
        } else if (vortex?.active) {
          orbFieldElRef.current.style.transform = `scale(${(1 + Math.min(0.9, Math.log1p(charge) * 0.32)).toFixed(2)})`;
          orbFieldElRef.current.style.opacity = '0.6';
        } else {
          orbFieldElRef.current.style.transform = 'scale(0.8)';
          orbFieldElRef.current.style.opacity = '0';
        }
      }
      if (orbIconElRef.current) {
        orbIconElRef.current.style.transform =
          vortex?.active && !reducedMotionRef.current
            ? `rotate(${(-spinDeg * 1.4).toFixed(1)}deg)`
            : 'rotate(0deg)';
      }
      if (orbHudFillRef.current) {
        orbHudFillRef.current.style.transform = `scaleX(${Math.min(1, charge).toFixed(3)})`;
      }

      // Sync discrete React UI (bubbles, particles, shockwaves, charge tier) only on meaningful changes
      if (now - lastUiSync >= 85) {
        lastUiSync = now;
        const bKey = serializeBubbles(bubblesSnapshot);
        const pKey = serializeParticles(world.particles);
        const sKey = serializeShockwaves(world.shockwaves);
        const bVis = Boolean(world.ball?.active);
        const charging = Boolean(vortex?.active);
        const locked = charging && orbHoldRef.current?.mode === 'locked';
        const pct = charging ? Math.round(charge * 100) : 0;
        const tier: VortexTier = !charging
          ? 'idle'
          : charge >= 2.5
            ? 'overdrive'
            : charge >= 1.0
              ? 'high'
              : charge >= 0.5
                ? 'mid'
                : 'low';
        const vKey = `${charging ? 1 : 0}:${locked ? 1 : 0}:${tier}:${pct}`;

        if (
          bKey !== lastBubbleKey ||
          pKey !== lastParticleKey ||
          sKey !== lastShockwaveKey ||
          bVis !== lastBallVisible ||
          vKey !== lastVortexKey
        ) {
          lastBubbleKey = bKey;
          lastParticleKey = pKey;
          lastShockwaveKey = sKey;
          lastBallVisible = bVis;
          lastVortexKey = vKey;
          setUiState({
            bubbles: bubblesSnapshot,
            particles: world.particles.slice(),
            shockwaves: world.shockwaves.slice(),
            ballVisible: bVis,
            vortexCharging: charging,
            vortexLocked: locked,
            vortexTier: tier,
            vortexChargePct: pct,
          });
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [settings.enabled, settings.activePets.length]);

  const handleActorPointerDown = useCallback(
    (petId: string, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      // Let clickable approval bubble handle its own click directly.
      if ((e.target as HTMLElement).closest('.pet-bubble-action')) return;

      e.stopPropagation();
      setMenu(null);
      const world = worldRef.current;
      if (!world) return;

      e.currentTarget.setPointerCapture(e.pointerId);
      dragStateRef.current = {
        petId,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        maxTravel: 0,
      };
      startDrag(world, petId, e.clientX, e.clientY, performance.now());
    },
    [],
  );

  const handleActorPointerMove = useCallback(
    (petId: string, e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      const world = worldRef.current;
      if (!drag || !world || drag.petId !== petId || drag.pointerId !== e.pointerId) return;
      const travel = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
      if (travel > drag.maxTravel) drag.maxTravel = travel;
      moveDrag(world, petId, e.clientX, e.clientY, performance.now());
    },
    [],
  );

  const finishActorDrag = useCallback(
    (petId: string, e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      const world = worldRef.current;
      if (!drag || !world || drag.petId !== petId || drag.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const result = endDrag(
        world,
        petId,
        drag.maxTravel,
        performance.now(),
        settingsRef.current.showBubbles,
      );
      dragStateRef.current = null;
      if (result === 'clicked' && signalRef.current.mood === 'waiting_approval') {
        focusApprovalDock(reducedMotionRef.current);
      }
    },
    [],
  );

  const handleOrbPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      setMenu(null);
      const world = worldRef.current;
      if (!world) return;

      if (orbHoldRef.current?.mode === 'locked') {
        commitOrbRelease(true);
        return;
      }
      if (orbHoldRef.current?.mode === 'hold') {
        return;
      }

      if (settingsRef.current.paused) {
        showOrbHint('已暂停移动，请先继续移动');
        return;
      }

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure; window-level pointer listeners still handle hold/release.
      }
      orbHoldRef.current = {
        mode: 'hold',
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        offsetX: e.clientX - orbPosRef.current.x,
        offsetY: e.clientY - orbPosRef.current.y,
        buttonEl: e.currentTarget,
      };
      setOrbHint('');
      startVortex(
        world,
        orbPosRef.current.x,
        orbPosRef.current.y,
        performance.now(),
        settingsRef.current.showBubbles,
      );
      setUiState((prev) => ({
        ...prev,
        vortexCharging: true,
        vortexLocked: false,
        vortexTier: 'low',
        vortexChargePct: 0,
      }));
    },
    [commitOrbRelease, showOrbHint],
  );

  const handleOrbContextMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu(null);
      const world = worldRef.current;
      if (!world) return;

      if (orbHoldRef.current?.mode === 'hold') {
        return;
      }
      if (orbHoldRef.current?.mode === 'locked') {
        commitOrbRelease(true);
        return;
      }

      if (settingsRef.current.paused) {
        showOrbHint('已暂停移动，请先继续移动');
        return;
      }

      orbHoldRef.current = { mode: 'locked' };
      setOrbHint('');
      startVortex(
        world,
        orbPosRef.current.x,
        orbPosRef.current.y,
        performance.now(),
        settingsRef.current.showBubbles,
      );
      setUiState((prev) => ({
        ...prev,
        vortexCharging: true,
        vortexLocked: true,
        vortexTier: 'low',
        vortexChargePct: 0,
      }));
    },
    [commitOrbRelease, showOrbHint],
  );

  if (!settings.enabled || settings.activePets.length === 0) {
    return null;
  }

  return (
    <div className="pet-stage" aria-label="网页像素伙伴层">
      {uiState.shockwaves.map((sw) => (
        <span
          key={sw.id}
          className="pet-shockwave"
          style={{
            transform: `translate3d(${Math.round(sw.x)}px, ${Math.round(sw.y)}px, 0)`,
            '--blast-scale': (1.5 + Math.min(5.0, Math.log1p(sw.charge) * 1.55)).toFixed(2),
          } as React.CSSProperties}
          aria-hidden="true"
        >
          <span className="pet-shockwave-ring" />
        </span>
      ))}

      {uiState.particles.map((particle) => (
        <span
          key={particle.id}
          className="pet-particle"
          data-kind={particle.kind}
          style={{
            transform: `translate3d(${Math.round(particle.x)}px, ${Math.round(particle.y)}px, 0)`,
          }}
          aria-hidden="true"
        >
          {particle.kind === 'heart' ? '♥' : particle.kind === 'zzz' ? 'Z' : '✦'}
        </span>
      ))}

      {uiState.ballVisible && (
        <div ref={ballElRef} className="pet-ball" aria-hidden="true">
          <canvas
            ref={ballCanvasRef}
            width={BALL_GRID_SIZE}
            height={BALL_GRID_SIZE}
            className="pet-pixel-canvas"
            style={{ width: 28, height: 28 }}
          />
        </div>
      )}

      {settings.activePets.map((pet) => {
        const bubble = uiState.bubbles[pet.id];
        const customTemplate = customTemplateMap.get(pet.speciesId);
        const sprite = isBuiltinSpeciesId(pet.speciesId) ? SPRITE_DEFINITIONS[pet.speciesId] : null;

        return (
          <div
            key={pet.id}
            ref={(el) => {
              actorRefs.current[pet.id] = el;
            }}
            className="pet-actor"
            style={{ width: petSize, height: petSize }}
            title={isSticker(pet.speciesId)
              ? `${pet.name}（点击互动 · 拖拽摆放 · 双击丢球 · 右键菜单）`
              : `${pet.name}（点击互动 · 拖拽抛起 · 双击丢球 · 右键菜单）`}
            onPointerDown={(e) => handleActorPointerDown(pet.id, e)}
            onPointerMove={(e) => handleActorPointerMove(pet.id, e)}
            onPointerUp={(e) => finishActorDrag(pet.id, e)}
            onPointerCancel={(e) => finishActorDrag(pet.id, e)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              const world = worldRef.current;
              if (!world) return;
              const entity = world.entities.find((item) => item.id === pet.id);
              if (entity) {
                spawnBall(world, performance.now(), entity.x + petSize * 0.5, entity.y);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const world = worldRef.current;
              const entity = world?.entities.find((item) => item.id === pet.id);
              const menuW = 168;
              const menuH = 196;
              const x = Math.max(12, Math.min(window.innerWidth - menuW - 12, e.clientX));
              const y = Math.max(12, Math.min(window.innerHeight - menuH - 12, e.clientY));
              setMenu({
                petId: pet.id,
                petName: pet.name,
                isSleeping: entity?.behavior === 'sleep',
                x,
                y,
              });
            }}
          >
            {bubble && (
              bubble.clickableApproval ? (
                <button
                  type="button"
                  className="pet-bubble pet-bubble-action"
                  data-tone={bubble.tone}
                  onClick={(e) => {
                    e.stopPropagation();
                    focusApprovalDock(reducedMotion);
                  }}
                >
                  {bubble.text}
                </button>
              ) : (
                <div className="pet-bubble" data-tone={bubble.tone} aria-hidden="true">
                  {bubble.text}
                </div>
              )
            )}

            <span
              ref={(el) => {
                shadowRefs.current[pet.id] = el;
              }}
              className="pet-shadow"
              aria-hidden="true"
            />

            <div
              ref={(el) => {
                spriteWrapRefs.current[pet.id] = el;
              }}
              className="pet-sprite-wrap"
            >
              {sprite ? (
                <canvas
                  ref={(el) => {
                    canvasRefs.current[pet.id] = el;
                  }}
                  width={sprite.size}
                  height={sprite.size}
                  className="pet-pixel-canvas"
                  style={{ width: petSize, height: petSize }}
                  aria-hidden="true"
                />
              ) : customTemplate ? (
                <img
                  ref={(el) => {
                    customImgRefs.current[pet.id] = el;
                  }}
                  src={customTemplate.imageDataUrl}
                  alt=""
                  draggable={false}
                  className="pet-custom-img"
                  style={{ width: petSize, height: petSize }}
                />
              ) : null}
            </div>
          </div>
        );
      })}

      {menu && (
        <div
          ref={menuRef}
          className="pet-menu"
          role="menu"
          aria-label={`${menu.petName} 快捷菜单`}
          style={{ left: menu.x, top: menu.y }}
        >
          <div className="pet-menu-title">{menu.petName}</div>
          <button
            type="button"
            role="menuitem"
            className="pet-menu-item"
            onClick={() => {
              const world = worldRef.current;
              const entity = world?.entities.find((item) => item.id === menu.petId);
              if (world) {
                spawnBall(
                  world,
                  performance.now(),
                  entity ? entity.x + petSize * 0.5 : undefined,
                  entity?.y,
                );
              }
              setMenu(null);
            }}
          >
            丢个玩具球
          </button>
          <button
            type="button"
            role="menuitem"
            className="pet-menu-item"
            onClick={() => {
              const world = worldRef.current;
              if (world) {
                setPetNap(world, menu.petId, !menu.isSleeping, performance.now());
              }
              setMenu(null);
            }}
          >
            {menu.isSleeping ? '叫醒它' : '让它打盹'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="pet-menu-item"
            onClick={() => {
              togglePaused();
              setMenu(null);
            }}
          >
            {settings.paused ? '继续移动' : '暂停移动'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="pet-menu-item"
            onClick={() => {
              setMenu(null);
              onOpenSettings();
            }}
          >
            打开伙伴设置
          </button>
          <button
            type="button"
            role="menuitem"
            className="pet-menu-item danger"
            onClick={() => {
              setMenu(null);
              setEnabled(false);
            }}
          >
            暂时收起伙伴
          </button>
        </div>
      )}

      {settings.showVortexOrb && (
        <div
          ref={orbElRef}
          className="pet-vortex-orb"
          data-charging={uiState.vortexCharging ? 'true' : 'false'}
          data-locked={uiState.vortexLocked ? 'true' : 'false'}
          data-tier={uiState.vortexTier}
        >
          <div ref={orbFieldElRef} className="pet-vortex-field" aria-hidden="true" />

          {(uiState.vortexCharging || orbHint) && (
            <div className="pet-vortex-hud" role="status" aria-live="polite">
              <span className="pet-vortex-hud-text">
                {orbHint
                  ? orbHint
                  : uiState.vortexTier === 'overdrive'
                    ? `${uiState.vortexLocked ? '锁定' : ''}超频 ${uiState.vortexChargePct}%!!`
                    : uiState.vortexTier === 'high'
                      ? `${uiState.vortexLocked ? '锁定' : ''}过载 ${uiState.vortexChargePct}%!`
                      : `${uiState.vortexLocked ? '锁定' : ''}蓄力 ${uiState.vortexChargePct}%`}
              </span>
              {uiState.vortexCharging && (
                <span className="pet-vortex-meter" aria-hidden="true">
                  <span ref={orbHudFillRef} className="pet-vortex-meter-fill" />
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            draggable={false}
            className="pet-vortex-btn"
            data-tier={uiState.vortexTier}
            title="长按蓄力松手崩飞 · 右键可锁定免按（按住可拖动 · 双击复位 · Esc 取消）"
            aria-label="引力蓄力球，长按吸附宠物后松手崩飞"
            onPointerDown={handleOrbPointerDown}
            onContextMenu={handleOrbContextMenu}
            onDragStart={(e) => e.preventDefault()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (orbHoldRef.current) return;
              const def = defaultOrbPosition();
              orbPosRef.current = def;
              if (orbElRef.current) {
                orbElRef.current.style.transform = `translate3d(${(def.x - 21).toFixed(1)}px, ${(def.y - 21).toFixed(1)}px, 0)`;
              }
            }}
          >
            <svg
              ref={orbIconElRef}
              viewBox="0 0 24 24"
              width="20"
              height="20"
              fill="none"
              className="pet-vortex-icon"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="2.6" fill="currentColor" />
              <path
                d="M12 4.5C15.8 4.5 18.8 7.1 19.3 10.6M19.5 12C19.5 15.8 16.9 18.8 13.4 19.3M12 19.5C8.2 19.5 5.2 16.9 4.7 13.4M4.5 12C4.5 8.2 7.1 5.2 10.6 4.7"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
