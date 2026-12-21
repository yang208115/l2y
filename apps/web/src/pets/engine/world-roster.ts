import { isSticker } from '../sprites.js';
import type { PetInstanceConfig } from '../store.js';
import {
  BALL_LIFETIME_MS,
  MARGIN_BOTTOM,
  MARGIN_TOP,
  MARGIN_X,
  clamp,
  getBounds,
  pickRoamTarget,
  randRange,
  type PetEntity,
  type PetParticle,
  type SimulationWorld,
} from './types-and-constants.js';

export function createWorld(width: number, height: number, petSize: number): SimulationWorld {
  return {
    entities: [],
    ball: null,
    vortex: null,
    shockwaves: [],
    nextShockwaveId: 1,
    particles: [],
    nextParticleId: 1,
    width: Math.max(320, width),
    height: Math.max(240, height),
    petSize,
    pointer: {
      x: width * 0.5,
      y: height * 0.5,
      movedAt: 0,
      modalOpen: false,
    },
    signal: {
      mood: 'idle',
      approvalCount: 0,
      eventId: 0,
    },
    lastSignalEventId: 0,
    lastSignalMood: 'idle',
  };
}

export function spawnParticle(
  world: SimulationWorld,
  kind: PetParticle['kind'],
  x: number,
  y: number,
  now: number,
): void {
  world.particles.push({
    id: world.nextParticleId++,
    kind,
    x,
    y,
    createdAt: now,
  });
  if (world.particles.length > 28) {
    world.particles.splice(0, world.particles.length - 28);
  }
}

export function syncRoster(
  world: SimulationWorld,
  activePets: ReadonlyArray<PetInstanceConfig>,
  petSize: number,
  width: number,
  height: number,
): void {
  world.width = Math.max(320, width);
  world.height = Math.max(240, height);
  world.petSize = petSize;
  const { minX, maxX, minY, maxY } = getBounds(world.width, world.height, petSize);

  const existingById = new Map(world.entities.map((e) => [e.id, e]));
  const total = activePets.length;
  const placed: Array<{ x: number; y: number }> = [];

  // Fill the side of the viewport first so new stickers don't cover the composer.
  function stickerSlot(existing?: PetEntity) {
    const available = (x: number, y: number) =>
      placed.every((p) => Math.abs(p.x - x) >= petSize || Math.abs(p.y - y) >= petSize);
    if (existing && available(existing.x, existing.y)) return { x: existing.x, y: existing.y };
    for (let x = maxX; x >= minX; x -= petSize) {
      for (let y = minY; y <= maxY; y += petSize) {
        if (available(x, y)) return { x, y };
      }
    }
    return { x: minX, y: minY };
  }

  world.entities = activePets.map((cfg, idx) => {
    const existing = existingById.get(cfg.id);
    const sticker = isSticker(cfg.speciesId);
    if (existing) {
      existing.name = cfg.name;
      existing.speciesId = cfg.speciesId;
      existing.linkedAgent = cfg.linkedAgent;
      existing.x = clamp(existing.x, minX, maxX);
      existing.y = clamp(existing.y, minY, maxY);
      existing.tx = clamp(existing.tx, minX, maxX);
      existing.ty = clamp(existing.ty, minY, maxY);
      if (sticker) {
        const slot = stickerSlot(existing);
        placed.push(slot);
        existing.x = slot.x;
        existing.y = slot.y;
      }
      return existing;
    }

    const spread = total <= 1 ? 0.65 : 0.25 + (idx / Math.max(1, total - 1)) * 0.55;
    const { x, y } = sticker ? stickerSlot() : {
      x: clamp(world.width * spread - petSize * 0.5, minX, maxX),
      y: clamp(maxY - (idx % 2) * 26, minY, maxY),
    };
    if (sticker) placed.push({ x, y });
    const target = pickRoamTarget(world.width, world.height, petSize);

    return {
      id: cfg.id,
      speciesId: cfg.speciesId,
      name: cfg.name,
      linkedAgent: cfg.linkedAgent,
      x,
      y,
      vx: 0,
      vy: 0,
      facing: sticker || idx % 2 === 0 ? 1 : -1,
      hopY: 0,
      hopVy: 0,
      tiltDeg: 0,
      spinVel: 0,
      blastRestitution: 0.55,
      blastEnergy: 0,
      behavior: sticker ? 'placed' : 'roam',
      pose: sticker ? 'idle' : 'walk',
      tx: target.tx,
      ty: target.ty,
      timer: sticker ? randRange(8, 32) : randRange(2.5, 6),
      animTime: Math.random() * 0.6,
      frameIndex: 0,
      walkPhase: Math.random() * Math.PI * 2,
      peerCooldown: randRange(2, 6),
      particleCooldown: 0,
      manualNapUntil: 0,
      dragOffsetX: 0,
      dragOffsetY: 0,
      dragSamples: [],
    };
  });
}

export function spawnBall(
  world: SimulationWorld,
  now: number,
  originX?: number,
  originY?: number,
): void {
  const radius = 14;
  const x = clamp(originX ?? world.width * 0.5, MARGIN_X + radius, world.width - MARGIN_X - radius * 2);
  const y = clamp(originY ?? 84, MARGIN_TOP, world.height - MARGIN_BOTTOM - radius * 3);
  const dir = Math.random() < 0.5 ? -1 : 1;
  world.ball = {
    active: true,
    x,
    y,
    vx: dir * randRange(210, 340),
    vy: randRange(-260, -140),
    radius,
    rotationDeg: 0,
    expiresAt: now + BALL_LIFETIME_MS,
    opacity: 1,
  };
}

export function setPetNap(world: SimulationWorld, petId: string, nap: boolean, now: number): void {
  const entity = world.entities.find((e) => e.id === petId);
  if (!entity) return;
  if (nap) {
    entity.behavior = 'sleep';
    entity.pose = 'sleep';
    entity.vx = 0;
    entity.vy = 0;
    entity.tiltDeg = 0;
    entity.spinVel = 0;
    entity.timer = 12;
    entity.manualNapUntil = now + 12_000;
    entity.bubble = { text: 'Zzz...', tone: 'chat', until: now + 2200 };
    spawnParticle(world, 'zzz', entity.x + world.petSize * 0.65, entity.y, now);
  } else {
    entity.manualNapUntil = 0;
    entity.behavior = 'hop';
    entity.pose = 'happy';
    entity.hopVy = -190;
    entity.timer = 0.9;
    entity.bubble = { text: '醒来啦！', tone: 'chat', until: now + 1800 };
  }
}
