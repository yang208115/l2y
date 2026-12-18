import type { AgentKind } from '@l2y/shared';
import { scatterBounce } from './bounce.js';
import {
  BUILTIN_SPECIES_MAP,
  isBuiltinSpeciesId,
  isSticker,
  spriteFrameMs,
  type PetPose,
} from './sprites.js';
import type {
  PetInstanceConfig,
  PetSessionMood,
  PetSessionSignal,
  PetsSettings,
} from './store.js';

export type PetBehavior =
  | 'placed'
  | 'roam'
  | 'idle'
  | 'sleep'
  | 'hop'
  | 'curious'
  | 'chase_ball'
  | 'dragged'
  | 'thrown'
  | 'vortex_pull'
  | 'working'
  | 'alert'
  | 'celebrate'
  | 'error';

export type PetBubbleTone = 'chat' | 'working' | 'alert' | 'happy' | 'error';

export interface PetBubble {
  text: string;
  tone: PetBubbleTone;
  until: number;
  clickableApproval?: boolean;
}

export interface PetParticle {
  id: number;
  kind: 'heart' | 'zzz' | 'spark';
  x: number;
  y: number;
  createdAt: number;
}

export interface BallEntity {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  rotationDeg: number;
  expiresAt: number;
  opacity: number;
}

export interface PetEntity {
  id: string;
  speciesId: string;
  name: string;
  linkedAgent?: AgentKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  facing: 1 | -1;
  hopY: number;
  hopVy: number;
  tiltDeg: number;
  spinVel: number;
  blastRestitution: number;
  blastEnergy: number;
  behavior: PetBehavior;
  pose: PetPose;
  tx: number;
  ty: number;
  timer: number;
  animTime: number;
  frameIndex: number;
  walkPhase: number;
  peerCooldown: number;
  particleCooldown: number;
  manualNapUntil: number;
  bubble?: PetBubble;
  dragOffsetX: number;
  dragOffsetY: number;
  dragSamples: Array<{ x: number; y: number; t: number }>;
}

export interface VortexState {
  active: boolean;
  x: number;
  y: number;
  startedAt: number;
  charge: number;
  spinDeg: number;
}

export interface ShockwaveEffect {
  id: number;
  x: number;
  y: number;
  charge: number;
  createdAt: number;
}

export interface SimulationWorld {
  entities: PetEntity[];
  ball: BallEntity | null;
  vortex: VortexState | null;
  shockwaves: ShockwaveEffect[];
  nextShockwaveId: number;
  particles: PetParticle[];
  nextParticleId: number;
  width: number;
  height: number;
  petSize: number;
  pointer: {
    x: number;
    y: number;
    movedAt: number;
    modalOpen: boolean;
  };
  signal: PetSessionSignal;
  lastSignalEventId: number;
  lastSignalMood: PetSessionMood;
}

const MARGIN_X = 16;
const MARGIN_TOP = 56;
const MARGIN_BOTTOM = 10;
const GRAVITY = 1100;
const BALL_GRAVITY = 980;
const BALL_LIFETIME_MS = 14_000;
const PARTICLE_TTL_MS = 1350;
const VORTEX_BASE_CHARGE_MS = 2000;
const SHOCKWAVE_TTL_MS = 650;

const VORTEX_PULL_LINES = [
  '哇啊啊被吸住了！',
  '引力太大啦！',
  '帽子要飞了！',
  '别吸啦~',
  '救命喵！',
];

const VORTEX_BLAST_LINES = [
  '好强的冲击波！',
  '转晕了 @_@',
  '飞、飞太远啦！',
  '哇咻——！',
];

const VORTEX_OVERDRIVE_LINES = [
  '超频过载啦！！',
  '要飞出银河系了！！',
  '引力突破极限啦！！',
  '救命——！！！',
];

const PEER_GREETINGS = [
  '嗨~',
  '贴贴！',
  '一起摸鱼吗',
  '加油喵！',
  '你好呀~',
  '今天状态不错',
];

const CUSTOM_CHAT_LINES = [
  '巡逻中~',
  '主人工作加油！',
  '在看你写代码呢',
  '今天也要开心呀',
];

const CUSTOM_PET_LINES = ['好开心~ ♥', '嘿嘿，谢谢主人！', '被摸摸啦~'];
const CUSTOM_TOSS_LINES = ['哇咻——！', '软绵绵着陆！'];

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pickRandom<T>(items: ReadonlyArray<T>): T {
  return items[Math.floor(Math.random() * items.length)];
}

function getBounds(width: number, height: number, petSize: number) {
  const minX = MARGIN_X;
  const maxX = Math.max(minX, width - petSize - MARGIN_X);
  const minY = MARGIN_TOP;
  const maxY = Math.max(minY, height - petSize - MARGIN_BOTTOM);
  return { minX, maxX, minY, maxY };
}

function getSpeechLines(speciesId: string, kind: 'chat' | 'pet' | 'toss'): ReadonlyArray<string> {
  if (isBuiltinSpeciesId(speciesId)) {
    const spec = BUILTIN_SPECIES_MAP[speciesId];
    return kind === 'pet' ? spec.petLines : kind === 'toss' ? spec.tossLines : spec.chatLines;
  }
  return kind === 'pet' ? CUSTOM_PET_LINES : kind === 'toss' ? CUSTOM_TOSS_LINES : CUSTOM_CHAT_LINES;
}

function pickRoamTarget(width: number, height: number, petSize: number): { tx: number; ty: number } {
  const { minX, maxX, minY, maxY } = getBounds(width, height, petSize);
  const tx = randRange(minX, maxX);
  // 55% chance along the lower desktop/composer roaming zone, 45% anywhere across the full viewport.
  const lowerMinY = Math.max(minY, maxY - 96);
  const ty = Math.random() < 0.55 ? randRange(lowerMinY, maxY) : randRange(minY, maxY);
  return { tx, ty };
}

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

export function startDrag(
  world: SimulationWorld,
  petId: string,
  clientX: number,
  clientY: number,
  now: number,
): void {
  const entity = world.entities.find((e) => e.id === petId);
  if (!entity) return;
  entity.behavior = 'dragged';
  entity.pose = 'drag';
  entity.vx = 0;
  entity.vy = 0;
  entity.hopY = 0;
  entity.hopVy = 0;
  entity.spinVel = 0;
  entity.dragOffsetX = clientX - entity.x;
  entity.dragOffsetY = clientY - entity.y;
  entity.dragSamples = [{ x: clientX, y: clientY, t: now }];
}

export function moveDrag(
  world: SimulationWorld,
  petId: string,
  clientX: number,
  clientY: number,
  now: number,
): void {
  const entity = world.entities.find((e) => e.id === petId);
  if (!entity || entity.behavior !== 'dragged') return;

  const { minX, maxX, minY, maxY } = getBounds(world.width, world.height, world.petSize);
  const nextX = clamp(clientX - entity.dragOffsetX, minX, maxX);
  const nextY = clamp(clientY - entity.dragOffsetY, minY, maxY);
  const dx = nextX - entity.x;
  if (isSticker(entity.speciesId)) {
    entity.x = nextX;
    entity.y = nextY;
    return;
  }
  if (Math.abs(dx) > 0.5) {
    entity.facing = dx > 0 ? 1 : -1;
  }
  entity.tiltDeg = clamp(dx * 1.4, -18, 18);
  entity.x = nextX;
  entity.y = nextY;
  entity.dragSamples.push({ x: clientX, y: clientY, t: now });
  const cutoff = now - 95;
  while (entity.dragSamples.length > 2 && entity.dragSamples[0].t < cutoff) {
    entity.dragSamples.shift();
  }
}

export function endDrag(
  world: SimulationWorld,
  petId: string,
  travelPx: number,
  now: number,
  showBubbles: boolean,
): 'clicked' | 'tossed' {
  const entity = world.entities.find((e) => e.id === petId);
  if (!entity) return 'clicked';

  entity.tiltDeg = 0;

  if (isSticker(entity.speciesId)) {
    const clicked = travelPx <= 6;
    entity.dragSamples = [];
    entity.behavior = 'placed';
    entity.pose = 'idle';
    entity.manualNapUntil = 0;
    entity.timer = randRange(12, 24);
    if (clicked) spawnParticle(world, 'heart', entity.x + world.petSize / 2, entity.y, now);
    if (showBubbles && !entity.bubble?.clickableApproval) {
      entity.bubble = {
        text: pickRandom(getSpeechLines(entity.speciesId, clicked ? 'pet' : 'toss')),
        tone: 'happy',
        until: now + 2400,
      };
    }
    return clicked ? 'clicked' : 'tossed';
  }

  if (travelPx <= 6) {
    entity.manualNapUntil = 0;
    spawnParticle(world, 'heart', entity.x + world.petSize * 0.35, entity.y - 4, now);
    spawnParticle(world, 'heart', entity.x + world.petSize * 0.7, entity.y - 10, now);
    if (world.signal.mood === 'waiting_approval' && entity.bubble?.clickableApproval) {
      entity.behavior = 'alert';
      entity.pose = 'alert';
      entity.hopVy = -170;
    } else {
      entity.behavior = 'hop';
      entity.pose = 'happy';
      entity.hopVy = -220;
      entity.timer = 0.85;
      if (showBubbles) {
        entity.bubble = {
          text: pickRandom(getSpeechLines(entity.speciesId, 'pet')),
          tone: 'happy',
          until: now + 2400,
        };
      }
    }
    entity.dragSamples = [];
    return 'clicked';
  }

  let vx = 0;
  let vy = 0;
  const samples = entity.dragSamples;
  if (samples.length >= 2) {
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = Math.max(0.016, (last.t - first.t) / 1000);
    vx = clamp((last.x - first.x) / dt, -900, 900);
    vy = clamp((last.y - first.y) / dt, -900, 900);
  }
  entity.dragSamples = [];

  if (Math.hypot(vx, vy) > 130) {
    entity.behavior = 'thrown';
    entity.pose = 'drag';
    entity.vx = vx;
    entity.vy = vy;
    entity.blastRestitution = 0.55;
    entity.blastEnergy = 0;
    entity.spinVel = 0;
    entity.timer = 3.2;
    if (showBubbles) {
      entity.bubble = {
        text: pickRandom(getSpeechLines(entity.speciesId, 'toss')),
        tone: 'happy',
        until: now + 2000,
      };
    }
    return 'tossed';
  }

  const target = pickRoamTarget(world.width, world.height, world.petSize);
  entity.behavior = 'idle';
  entity.pose = 'idle';
  entity.tx = target.tx;
  entity.ty = target.ty;
  entity.timer = randRange(1.2, 2.5);
  return 'tossed';
}

function selectPrimaryPetIndex(entities: ReadonlyArray<PetEntity>, agent?: AgentKind): number {
  if (entities.length === 0) return -1;
  if (agent) {
    const idx = entities.findIndex((e) => e.linkedAgent === agent);
    if (idx !== -1) return idx;
  }
  return 0;
}

function restoreEntityAfterVortex(
  world: SimulationWorld,
  entity: PetEntity,
  idx: number,
  settings?: PetsSettings,
): void {
  entity.vx = 0;
  entity.vy = 0;
  entity.tiltDeg = 0;
  entity.spinVel = 0;
  entity.blastRestitution = 0.55;
  entity.blastEnergy = 0;
  if (settings?.reactToSession) {
    const primaryIdx = selectPrimaryPetIndex(world.entities, world.signal.agent);
    if (world.signal.mood === 'waiting_approval' || world.signal.mood === 'question') {
      entity.behavior = 'alert';
      entity.pose = 'alert';
      entity.timer = randRange(1.2, 2.4);
      return;
    }
    if (world.signal.mood === 'working' && idx === primaryIdx) {
      entity.behavior = 'working';
      entity.pose = 'work';
      entity.timer = randRange(1.4, 2.4);
      return;
    }
  }
  entity.behavior = 'idle';
  entity.pose = 'idle';
  entity.timer = randRange(0.9, 2.2);
}

export function startVortex(
  world: SimulationWorld,
  x: number,
  y: number,
  now: number,
  showBubbles = true,
): void {
  const vx = clamp(x, 36, Math.max(36, world.width - 36));
  const vy = clamp(y, 64, Math.max(64, world.height - 36));
  world.vortex = {
    active: true,
    x: vx,
    y: vy,
    startedAt: now,
    charge: 0,
    spinDeg: 0,
  };

  world.entities.forEach((entity, idx) => {
    if (entity.behavior === 'dragged') return;
    entity.manualNapUntil = 0;
    entity.behavior = 'vortex_pull';
    entity.pose = 'drag';
    entity.hopY = 0;
    entity.hopVy = 0;
    entity.spinVel = 0;
    entity.blastEnergy = 0;
    if (showBubbles && !entity.bubble?.clickableApproval && idx % 2 === 0) {
      entity.bubble = {
        text: pickRandom(VORTEX_PULL_LINES),
        tone: 'alert',
        until: now + 3200,
      };
    }
  });
}

export function moveVortex(world: SimulationWorld, x: number, y: number): void {
  if (!world.vortex) return;
  world.vortex.x = clamp(x, 36, Math.max(36, world.width - 36));
  world.vortex.y = clamp(y, 64, Math.max(64, world.height - 36));
}

export function cancelVortex(world: SimulationWorld, settings?: PetsSettings): void {
  if (!world.vortex) return;
  world.vortex = null;
  world.entities.forEach((entity, idx) => {
    if (entity.behavior === 'vortex_pull') {
      restoreEntityAfterVortex(world, entity, idx, settings);
    }
  });
}

export function releaseVortex(
  world: SimulationWorld,
  now: number,
  showBubbles: boolean,
  reducedMotion: boolean,
  settings?: PetsSettings,
): { blasted: boolean; charge: number } {
  const vortex = world.vortex;
  world.vortex = null;
  if (!vortex) return { blasted: false, charge: 0 };

  const holdMs = Math.max(0, now - vortex.startedAt);
  if (holdMs < 180) {
    world.entities.forEach((entity, idx) => {
      if (entity.behavior === 'vortex_pull') {
        restoreEntityAfterVortex(world, entity, idx, settings);
      }
    });
    return { blasted: false, charge: 0 };
  }

  const charge = Math.max(0, (holdMs - 120) / VORTEX_BASE_CHARGE_MS);
  world.shockwaves.push({
    id: world.nextShockwaveId++,
    x: vortex.x,
    y: vortex.y,
    charge,
    createdAt: now,
  });
  if (world.shockwaves.length > 6) {
    world.shockwaves.splice(0, world.shockwaves.length - 6);
  }

  const sparkCount = Math.min(28, 6 + Math.round(charge * 10));
  for (let s = 0; s < sparkCount; s++) {
    const a = (s / sparkCount) * Math.PI * 2 + randRange(-0.2, 0.2);
    const r = randRange(12, 34);
    spawnParticle(world, 'spark', vortex.x + Math.cos(a) * r, vortex.y + Math.sin(a) * r, now);
  }

  const { minX, maxX, minY, maxY } = getBounds(world.width, world.height, world.petSize);
  // Rotate the whole burst and vary each pet's position within its sector.
  const sector = (Math.PI * 2) / Math.max(1, world.entities.length);
  const phase = reducedMotion ? 0 : randRange(0, Math.PI * 2);
  const centerSpread = reducedMotion ? 0.22 : sector * 0.42;
  const radialSpread = reducedMotion ? 0.18 : Math.PI / 4;

  // Blast any active toy ball outward too!
  if (world.ball && world.ball.active && !reducedMotion) {
    const bx = world.ball.x + world.ball.radius - vortex.x;
    const by = world.ball.y + world.ball.radius - vortex.y;
    const bAngle = Math.hypot(bx, by) > 8 ? Math.atan2(by, bx) : randRange(-Math.PI, 0);
    const bSpeed = 480 + Math.min(3600, Math.log1p(charge) * 1150);
    world.ball.vx = Math.cos(bAngle) * bSpeed;
    world.ball.vy = Math.sin(bAngle) * bSpeed - 220;
  }

  world.entities.forEach((entity, idx) => {
    if (entity.behavior === 'dragged') return;
    entity.manualNapUntil = 0;

    const petCx = entity.x + world.petSize * 0.5;
    const petCy = entity.y + world.petSize * 0.5;
    const dx = petCx - vortex.x;
    const dy = petCy - vortex.y;
    const dist = Math.hypot(dx, dy);

    const angle =
      dist >= 20
        ? Math.atan2(dy, dx) + randRange(-radialSpread, radialSpread)
        : phase + idx * sector + randRange(-centerSpread, centerSpread);

    let nx = Math.cos(angle);
    let ny = Math.sin(angle);

    // Bias away from nearby viewport walls so cornered charges fling into open space.
    if (vortex.x < 110 && nx < 0.2) nx = Math.abs(nx) + 0.45;
    if (vortex.x > world.width - 110 && nx > -0.2) nx = -Math.abs(nx) - 0.45;
    if (vortex.y < 120 && ny < 0.2) ny = Math.abs(ny) + 0.35;
    if (vortex.y > world.height - 110 && ny > -0.2) ny = -Math.abs(ny) - 0.55;
    const norm = Math.hypot(nx, ny) || 1;
    nx /= norm;
    ny /= norm;

    if (reducedMotion) {
      const pushDist = 80 + Math.min(260, Math.log1p(charge) * 90);
      entity.x = clamp(entity.x + nx * pushDist, minX, maxX);
      entity.y = clamp(entity.y + ny * pushDist, minY, maxY);
      entity.vx = 0;
      entity.vy = 0;
      entity.tiltDeg = 0;
      entity.spinVel = 0;
      entity.blastEnergy = 0;
      entity.behavior = 'idle';
      entity.pose = 'happy';
      entity.timer = randRange(1.2, 2.2);
    } else {
      const baseSpeed =
        420 +
        Math.min(charge, 1.5) * 1450 +
        Math.log1p(Math.max(0, charge - 1.5) * 1.4) * 1850 +
        Math.pow(charge, 0.55) * 260;
      const upLift = Math.min(520, 180 + Math.log1p(charge) * 150);
      const launchSpeed = baseSpeed * randRange(0.82, 1.18);
      const vx = nx * launchSpeed;
      const vy = ny * launchSpeed - upLift;
      entity.behavior = 'thrown';
      entity.pose = 'drag';
      entity.vx = vx;
      entity.vy = vy;
      entity.hopY = 0;
      entity.hopVy = 0;
      entity.blastRestitution = 0.62 + 0.36 * (1 - Math.exp(-charge * 0.45));
      entity.blastEnergy = charge * 0.65;
      entity.spinVel = (vx >= 0 ? 1 : -1) * (200 + Math.min(1800, Math.log1p(charge) * 560));
      entity.timer = 4.5 + entity.blastEnergy + 4.0;
      entity.facing = vx >= 0 ? 1 : -1;
    }

    if (showBubbles && !entity.bubble?.clickableApproval && (idx % 2 === 0 || charge >= 0.75)) {
      const lines =
        charge >= 2.0
          ? VORTEX_OVERDRIVE_LINES
          : charge >= 0.55
            ? VORTEX_BLAST_LINES
            : getSpeechLines(entity.speciesId, 'toss');
      entity.bubble = {
        text: pickRandom(lines),
        tone: 'happy',
        until: now + 2200,
      };
    }
  });

  return { blasted: true, charge };
}

export function applySessionSignal(
  world: SimulationWorld,
  signal: PetSessionSignal,
  settings: PetsSettings,
  now: number,
): void {
  world.signal = signal;

  if (!settings.reactToSession || world.entities.length === 0) {
    if (world.lastSignalMood !== 'idle') {
      for (const entity of world.entities) {
        if (entity.behavior === 'working' || entity.behavior === 'alert') {
          entity.behavior = 'idle';
          entity.pose = 'idle';
          entity.timer = randRange(1, 2.4);
        }
        if (entity.bubble?.clickableApproval || entity.bubble?.tone === 'working') {
          entity.bubble = undefined;
        }
      }
      world.lastSignalMood = 'idle';
    }
    return;
  }

  const primaryIdx = selectPrimaryPetIndex(world.entities, signal.agent);
  const eventChanged = signal.eventId !== world.lastSignalEventId;
  const moodChanged = signal.mood !== world.lastSignalMood;
  world.lastSignalEventId = signal.eventId;
  world.lastSignalMood = signal.mood;

  if (signal.mood === 'waiting_approval') {
    world.entities.forEach((entity, idx) => {
      if (entity.behavior === 'dragged' || entity.behavior === 'thrown' || entity.behavior === 'vortex_pull') return;
      entity.manualNapUntil = 0;
      entity.behavior = 'alert';
      entity.pose = 'alert';
      if (moodChanged) {
        entity.hopVy = -180;
      }
      if (idx === primaryIdx) {
        entity.bubble = {
          text: `! ${signal.label || `需要审批 (${signal.approvalCount || 1})`}`,
          tone: 'alert',
          until: now + 3_600_000,
          clickableApproval: true,
        };
      }
    });
    return;
  }

  if (signal.mood === 'question') {
    world.entities.forEach((entity, idx) => {
      if (entity.behavior === 'dragged' || entity.behavior === 'thrown' || entity.behavior === 'vortex_pull') return;
      entity.manualNapUntil = 0;
      entity.behavior = 'alert';
      entity.pose = 'alert';
      if (idx === primaryIdx && settings.showBubbles) {
        entity.bubble = {
          text: `? ${signal.label || '等你回答'}`,
          tone: 'alert',
          until: now + 3_600_000,
        };
      }
    });
    return;
  }

  if (signal.mood === 'working') {
    world.entities.forEach((entity, idx) => {
      if (entity.behavior === 'dragged' || entity.behavior === 'thrown' || entity.behavior === 'vortex_pull') return;
      if (idx === primaryIdx) {
        entity.manualNapUntil = 0;
        entity.behavior = 'working';
        entity.pose = 'work';
        if (settings.showBubbles) {
          entity.bubble = {
            text: signal.label || '思考中...',
            tone: 'working',
            until: now + 60_000,
          };
        }
      } else if (entity.behavior === 'alert' || entity.behavior === 'working') {
        entity.behavior = 'roam';
        entity.pose = 'walk';
        if (entity.bubble?.clickableApproval || entity.bubble?.tone === 'working') {
          entity.bubble = undefined;
        }
      }
    });
    return;
  }

  if ((signal.mood === 'celebrate' || signal.mood === 'error') && (eventChanged || moodChanged)) {
    const isErr = signal.mood === 'error';
    world.entities.forEach((entity, idx) => {
      if (entity.behavior === 'dragged' || entity.behavior === 'thrown' || entity.behavior === 'vortex_pull') return;
      entity.manualNapUntil = 0;
      entity.behavior = isErr ? 'error' : 'celebrate';
      entity.pose = isErr ? 'alert' : 'happy';
      entity.timer = 2.4;
      entity.hopVy = isErr ? -150 : -230;
      if (!isErr) {
        spawnParticle(world, 'spark', entity.x + world.petSize * 0.5, entity.y - 6, now);
      }
      if (idx === primaryIdx && settings.showBubbles) {
        entity.bubble = {
          text: signal.label || (isErr ? '哎呀出错了' : '搞定啦!'),
          tone: isErr ? 'error' : 'happy',
          until: now + 3400,
        };
      } else if (entity.bubble?.clickableApproval || entity.bubble?.tone === 'working') {
        entity.bubble = undefined;
      }
    });
    return;
  }

  if (signal.mood === 'idle' && moodChanged) {
    for (const entity of world.entities) {
      if (entity.behavior === 'working' || entity.behavior === 'alert') {
        entity.behavior = 'idle';
        entity.pose = 'idle';
        entity.timer = randRange(1.2, 2.8);
      }
      if (
        entity.bubble &&
        (entity.bubble.clickableApproval ||
          entity.bubble.tone === 'working' ||
          entity.bubble.tone === 'alert')
      ) {
        entity.bubble = undefined;
      }
    }
  }
}

function updateBall(world: SimulationWorld, dt: number, now: number): void {
  const ball = world.ball;
  if (!ball || !ball.active) return;

  const remaining = ball.expiresAt - now;
  if (remaining <= 0) {
    world.ball = null;
    return;
  }
  ball.opacity = remaining < 1200 ? clamp(remaining / 1200, 0, 1) : 1;

  const minX = MARGIN_X;
  const maxX = Math.max(minX, world.width - ball.radius * 2 - MARGIN_X);
  const minY = MARGIN_TOP;
  const maxY = Math.max(minY, world.height - ball.radius * 2 - MARGIN_BOTTOM);

  ball.vy += BALL_GRAVITY * dt;
  ball.x += ball.vx * dt;
  ball.y += ball.vy * dt;
  ball.rotationDeg = (ball.rotationDeg + ball.vx * dt * 0.8) % 360;

  if (ball.x <= minX) {
    ball.x = minX;
    ball.vx = Math.abs(ball.vx) * 0.85;
  } else if (ball.x >= maxX) {
    ball.x = maxX;
    ball.vx = -Math.abs(ball.vx) * 0.85;
  }

  if (ball.y <= minY) {
    ball.y = minY;
    ball.vy = Math.abs(ball.vy) * 0.78;
  } else if (ball.y >= maxY) {
    ball.y = maxY;
    if (Math.abs(ball.vy) > 95) {
      ball.vy = -Math.abs(ball.vy) * 0.72;
    } else {
      ball.vy = 0;
    }
    ball.vx *= Math.pow(0.58, dt);
    if (Math.abs(ball.vx) < 8) ball.vx = 0;
  }
}

export function stepWorld(
  world: SimulationWorld,
  dtRaw: number,
  now: number,
  settings: PetsSettings,
  reducedMotion: boolean,
): void {
  const dt = Math.min(0.05, Math.max(0.001, dtRaw));
  const staticMode = settings.paused || reducedMotion;

  // Prune expired particles and shockwaves
  if (world.particles.length > 0) {
    world.particles = world.particles.filter((p) => now - p.createdAt < PARTICLE_TTL_MS);
  }
  if (world.shockwaves.length > 0) {
    world.shockwaves = world.shockwaves.filter((s) => now - s.createdAt < SHOCKWAVE_TTL_MS);
  }

  const { minX, maxX, minY, maxY } = getBounds(world.width, world.height, world.petSize);

  if (staticMode) {
    world.ball = null;
    if (world.vortex?.active) {
      world.vortex.charge = Math.max(
        0,
        (now - world.vortex.startedAt) / VORTEX_BASE_CHARGE_MS,
      );
    }
    for (const entity of world.entities) {
      if (entity.bubble && now > entity.bubble.until && !entity.bubble.clickableApproval) {
        entity.bubble = undefined;
      }
      entity.x = clamp(entity.x, minX, maxX);
      entity.y = clamp(entity.y, minY, maxY);
      entity.hopY = 0;
      entity.hopVy = 0;
      entity.tiltDeg = 0;
      entity.spinVel = 0;
      if (entity.behavior === 'vortex_pull') {
        const petCx = entity.x + world.petSize * 0.5;
        const petCy = entity.y + world.petSize * 0.5;
        const dx = (world.vortex?.x ?? petCx) - petCx;
        const dy = (world.vortex?.y ?? petCy) - petCy;
        entity.x = clamp(entity.x + dx * Math.min(1, dt * 4), minX, maxX);
        entity.y = clamp(entity.y + dy * Math.min(1, dt * 4), minY, maxY);
        entity.pose = 'drag';
      } else if (entity.behavior !== 'dragged') {
        entity.frameIndex = 0;
        if (entity.behavior === 'roam' || entity.behavior === 'chase_ball' || entity.behavior === 'curious') {
          entity.pose = 'idle';
        }
      }
    }
    return;
  }

  if (world.vortex?.active) {
    world.vortex.charge = Math.max(
      0,
      (now - world.vortex.startedAt) / VORTEX_BASE_CHARGE_MS,
    );
    world.vortex.spinDeg =
      (world.vortex.spinDeg + (140 + world.vortex.charge * 560) * dt) % 360;
    if (world.vortex.charge > 0.25 && Math.random() < dt * (4 + world.vortex.charge * 10)) {
      const a = Math.random() * Math.PI * 2;
      const r = randRange(18, 42);
      spawnParticle(
        world,
        'spark',
        world.vortex.x + Math.cos(a) * r,
        world.vortex.y + Math.sin(a) * r,
        now,
      );
    }
  }

  updateBall(world, dt, now);

  const cursorFresh =
    settings.followCursor &&
    !world.pointer.modalOpen &&
    now - world.pointer.movedAt < 2800;

  for (let i = 0; i < world.entities.length; i++) {
    const entity = world.entities[i];
    if (entity.bubble && now > entity.bubble.until && !entity.bubble.clickableApproval) {
      entity.bubble = undefined;
    }
    if (
      isSticker(entity.speciesId) &&
      entity.behavior !== 'vortex_pull' &&
      entity.behavior !== 'thrown'
    ) {
      entity.hopVy = 0;
      entity.pose = 'idle';
      if (entity.behavior !== 'dragged' && entity.manualNapUntil <= now) {
        entity.behavior = 'placed';
        entity.timer -= dt;
        if (entity.timer <= 0) {
          entity.timer = randRange(18, 36);
          if (settings.showBubbles && !entity.bubble && world.signal.mood === 'idle') {
            entity.bubble = {
              text: pickRandom(getSpeechLines(entity.speciesId, 'chat')),
              tone: 'chat',
              until: now + 2800,
            };
          }
        }
      }
      continue;
    }
    entity.peerCooldown = Math.max(0, entity.peerCooldown - dt);
    entity.particleCooldown = Math.max(0, entity.particleCooldown - dt);

    // Animate sprite frame clock
    entity.animTime += dt;
    if (entity.animTime * 1000 >= spriteFrameMs(entity.speciesId, entity.pose, entity.frameIndex)) {
      entity.animTime = 0;
      entity.frameIndex = (entity.frameIndex + 1) % 2;
    }

    // Visual hop physics (vertical jump offset relative to entity.y)
    if (entity.hopY < 0 || entity.hopVy < 0) {
      entity.hopVy += 920 * dt;
      entity.hopY += entity.hopVy * dt;
      if (entity.hopY >= 0) {
        entity.hopY = 0;
        entity.hopVy = 0;
      }
    }

    if (entity.behavior === 'vortex_pull' && world.vortex?.active) {
      entity.pose = 'drag';
      const charge = world.vortex.charge;
      const petCx = entity.x + world.petSize * 0.5;
      const petCy = entity.y + world.petSize * 0.5;
      const relX = petCx - world.vortex.x;
      const relY = petCy - world.vortex.y;
      const dist = Math.hypot(relX, relY);

      // Unconditionally stable exponential radial convergence + polar swirl
      const targetOrbit = Math.max(4, (18 + (i % 4) * 9) / (1 + charge * 0.85));
      const radialRate = 5.5 + Math.min(18, Math.log1p(charge) * 6.5);
      const radialAlpha = 1 - Math.exp(-radialRate * dt);
      const nextDist = dist + (targetOrbit - dist) * radialAlpha;

      const baseAngle =
        dist > 0.5
          ? Math.atan2(relY, relX)
          : (i * Math.PI * 2) / Math.max(1, world.entities.length);
      const omega =
        (4.2 + Math.min(28, charge * 3.4 + Math.log1p(charge) * 2.5)) /
        (1 + dist / 140);
      const nextAngle = baseAngle + omega * dt;

      const prevX = entity.x;
      const prevY = entity.y;
      const nextCx = world.vortex.x + Math.cos(nextAngle) * nextDist;
      const nextCy = world.vortex.y + Math.sin(nextAngle) * nextDist;
      entity.x = clamp(nextCx - world.petSize * 0.5, minX, maxX);
      entity.y = clamp(nextCy - world.petSize * 0.5, minY, maxY);
      entity.vx = (entity.x - prevX) / dt;
      entity.vy = (entity.y - prevY) / dt;

      if (Math.abs(entity.vx) > 8) {
        entity.facing = entity.vx >= 0 ? 1 : -1;
      }
      entity.tiltDeg = Math.sin(nextAngle + i) * Math.min(22, 8 + Math.log1p(charge) * 5.5);
      continue;
    }
    if (entity.behavior === 'vortex_pull') {
      restoreEntityAfterVortex(world, entity, i, settings);
    }

    if (entity.behavior === 'dragged') {
      entity.pose = 'drag';
      continue;
    }

    if (entity.behavior === 'thrown') {
      entity.pose = 'drag';
      entity.timer -= dt;
      entity.blastEnergy = Math.max(0, entity.blastEnergy - dt);
      const speed = Math.hypot(entity.vx, entity.vy);
      const subSteps = Math.min(24, Math.max(1, Math.ceil((speed * dt) / 110)));
      const subDt = dt / subSteps;
      const airDrag = Math.pow(entity.blastEnergy > 0 ? 0.985 : 0.86, subDt);

      for (let step = 0; step < subSteps; step += 1) {
        entity.vy += GRAVITY * subDt;
        entity.vx *= airDrag;
        entity.vy *= airDrag;
        entity.x += entity.vx * subDt;
        entity.y += entity.vy * subDt;
        entity.tiltDeg = (entity.tiltDeg + entity.spinVel * subDt) % 360;

        const powered = entity.blastEnergy > 0;
        const hitX = entity.x <= minX || entity.x >= maxX;
        const hitY = entity.y <= minY || entity.y >= maxY;
        if (!hitX && !hitY) continue;

        const baseBounce = powered ? Math.max(0.94, entity.blastRestitution) : entity.blastRestitution;
        const variation = powered ? 0.02 : 0.05;
        const bounce = Math.min(0.99, baseBounce * randRange(1 - variation, 1 + variation));
        let bounced = false;

        if (entity.x <= minX) {
          entity.x = minX;
          entity.vx = Math.abs(entity.vx) * bounce;
          bounced = true;
        } else if (entity.x >= maxX) {
          entity.x = maxX;
          entity.vx = -Math.abs(entity.vx) * bounce;
          bounced = true;
        }

        if (entity.y <= minY) {
          entity.y = minY;
          entity.vy = Math.abs(entity.vy) * bounce;
          bounced = true;
        } else if (entity.y >= maxY) {
          entity.y = maxY;
          if (Math.abs(entity.vy) > 140) {
            entity.vy =
              -Math.abs(entity.vy) * (powered ? Math.max(0.92, bounce * 0.98) : bounce * 0.88);
            entity.vx *= powered ? 0.98 : 0.86;
            bounced = true;
          } else {
            entity.vy = 0;
            entity.vx *= Math.pow(0.06, subDt);
            entity.spinVel *= Math.pow(0.05, subDt);
            entity.tiltDeg *= Math.pow(0.02, subDt);
          }
        }

        if (bounced) {
          scatterBounce(entity, hitX, hitY, powered);
          if (powered) {
            entity.blastEnergy = Math.max(0, entity.blastEnergy - 0.04);
            entity.spinVel = -entity.spinVel * 0.97;
            if (speed > 1800 && entity.particleCooldown <= 0) {
              spawnParticle(
                world,
                'spark',
                entity.x + world.petSize * 0.5,
                entity.y + world.petSize * 0.5,
                now,
              );
              entity.particleCooldown = 0.08;
            }
          } else {
            entity.blastRestitution = Math.max(0.42, entity.blastRestitution * 0.93);
            entity.spinVel *= 0.82;
          }
        }
      }

      const settledOnFloor =
        entity.blastEnergy <= 0 &&
        entity.y >= maxY - 0.5 &&
        Math.abs(entity.vx) < 30 &&
        Math.abs(entity.vy) < 40;
      if (settledOnFloor || entity.timer <= 0) {
        restoreEntityAfterVortex(world, entity, i, settings);
      } else if (Math.abs(entity.vx) > 5) {
        entity.facing = entity.vx >= 0 ? 1 : -1;
      }
      continue;
    }

    if (entity.behavior === 'working') {
      entity.pose = 'work';
      entity.timer -= dt;
      if (entity.timer <= 0) {
        entity.hopVy = -90;
        entity.timer = randRange(1.6, 2.8);
      }
      continue;
    }

    if (entity.behavior === 'alert') {
      entity.pose = 'alert';
      entity.timer -= dt;
      if (entity.timer <= 0) {
        entity.hopVy = -140;
        entity.timer = randRange(1.8, 3.0);
      }
      continue;
    }

    if (entity.behavior === 'celebrate' || entity.behavior === 'error') {
      entity.pose = entity.behavior === 'error' ? 'alert' : 'happy';
      entity.timer -= dt;
      if (entity.behavior === 'celebrate' && entity.hopY === 0 && entity.timer > 0.5) {
        entity.hopVy = -165;
      }
      if (entity.timer <= 0) {
        const target = pickRoamTarget(world.width, world.height, world.petSize);
        entity.behavior = 'roam';
        entity.pose = 'walk';
        entity.tx = target.tx;
        entity.ty = target.ty;
        entity.timer = randRange(2.5, 5.5);
      }
      continue;
    }

    // Free pets chase an active toy ball if nearby or idle/roaming
    if (
      world.ball &&
      world.ball.active &&
      entity.manualNapUntil < now &&
      (entity.behavior === 'roam' ||
        entity.behavior === 'idle' ||
        entity.behavior === 'curious' ||
        entity.behavior === 'chase_ball')
    ) {
      const ballCenterX = world.ball.x + world.ball.radius;
      const ballCenterY = world.ball.y + world.ball.radius;
      const petCenterX = entity.x + world.petSize * 0.5;
      const petCenterY = entity.y + world.petSize * 0.5;
      const dist = Math.hypot(ballCenterX - petCenterX, ballCenterY - petCenterY);

      if (dist < Math.max(460, world.width * 0.6)) {
        entity.behavior = 'chase_ball';
        entity.pose = 'walk';
        const tx = clamp(ballCenterX - world.petSize * 0.5, minX, maxX);
        const ty = clamp(ballCenterY - world.petSize * 0.5, minY, maxY);
        const dx = tx - entity.x;
        const dy = ty - entity.y;
        const d = Math.hypot(dx, dy);

        if (d < world.petSize * 0.52) {
          // Bat the ball back up into the air!
          world.ball.vx = (entity.facing || 1) * randRange(180, 320);
          world.ball.vy = randRange(-420, -260);
          entity.hopVy = -180;
          spawnParticle(world, 'heart', entity.x + world.petSize * 0.5, entity.y - 6, now);
          if (settings.showBubbles && (!entity.bubble || now > entity.bubble.until)) {
            entity.bubble = { text: '接到球啦！', tone: 'happy', until: now + 1800 };
          }
        } else if (d > 1) {
          const speed = 148;
          entity.x = clamp(entity.x + (dx / d) * speed * dt, minX, maxX);
          entity.y = clamp(entity.y + (dy / d) * speed * dt, minY, maxY);
          if (Math.abs(dx) > 1.5) entity.facing = dx > 0 ? 1 : -1;
          entity.walkPhase += dt * 15;
          entity.hopY = -Math.abs(Math.sin(entity.walkPhase)) * 5.5;
        }
        continue;
      }
    } else if (entity.behavior === 'chase_ball') {
      entity.behavior = 'idle';
      entity.pose = 'idle';
      entity.timer = randRange(1, 2);
    }

    // Cursor curiosity (walks smoothly toward a ~78px standoff distance, never right under cursor)
    if (
      cursorFresh &&
      entity.manualNapUntil < now &&
      (entity.behavior === 'roam' || entity.behavior === 'idle' || entity.behavior === 'curious')
    ) {
      const petCx = entity.x + world.petSize * 0.5;
      const petCy = entity.y + world.petSize * 0.5;
      const distToCursor = Math.hypot(world.pointer.x - petCx, world.pointer.y - petCy);
      if (distToCursor > 92 && distToCursor < 245) {
        entity.behavior = 'curious';
        entity.pose = 'walk';
        const angle = Math.atan2(petCy - world.pointer.y, petCx - world.pointer.x);
        const standoff = 78;
        const targetX = clamp(
          world.pointer.x + Math.cos(angle) * standoff - world.petSize * 0.5,
          minX,
          maxX,
        );
        const targetY = clamp(
          world.pointer.y + Math.sin(angle) * standoff - world.petSize * 0.5,
          minY,
          maxY,
        );
        const dx = targetX - entity.x;
        const dy = targetY - entity.y;
        const d = Math.hypot(dx, dy);
        if (d > 6) {
          const speed = 78;
          entity.x = clamp(entity.x + (dx / d) * speed * dt, minX, maxX);
          entity.y = clamp(entity.y + (dy / d) * speed * dt, minY, maxY);
          if (Math.abs(dx) > 1.5) entity.facing = dx > 0 ? 1 : -1;
          entity.walkPhase += dt * 11;
          entity.hopY = -Math.abs(Math.sin(entity.walkPhase)) * 4;
          continue;
        }
      } else if (entity.behavior === 'curious') {
        entity.behavior = 'idle';
        entity.pose = 'idle';
        entity.timer = randRange(1.4, 2.8);
      }
    }

    if (entity.behavior === 'sleep') {
      entity.pose = 'sleep';
      entity.hopY = 0;
      entity.timer -= dt;
      if (entity.particleCooldown <= 0) {
        spawnParticle(world, 'zzz', entity.x + world.petSize * 0.68, entity.y + 4, now);
        entity.particleCooldown = 1.8;
      }
      if (entity.timer <= 0 && entity.manualNapUntil < now) {
        const target = pickRoamTarget(world.width, world.height, world.petSize);
        entity.behavior = 'roam';
        entity.pose = 'walk';
        entity.tx = target.tx;
        entity.ty = target.ty;
        entity.timer = randRange(3, 6.5);
      }
      continue;
    }

    if (entity.behavior === 'hop') {
      entity.pose = 'happy';
      entity.timer -= dt;
      if (entity.timer <= 0 && entity.hopY === 0) {
        if (
          settings.reactToSession &&
          world.signal.mood === 'working' &&
          selectPrimaryPetIndex(world.entities, world.signal.agent) === i
        ) {
          entity.behavior = 'working';
          entity.pose = 'work';
          entity.timer = randRange(1.6, 2.8);
        } else {
          const target = pickRoamTarget(world.width, world.height, world.petSize);
          entity.behavior = 'roam';
          entity.pose = 'walk';
          entity.tx = target.tx;
          entity.ty = target.ty;
          entity.timer = randRange(3, 6);
        }
      }
      continue;
    }

    if (entity.behavior === 'idle') {
      entity.pose = 'idle';
      entity.hopY = 0;
      entity.timer -= dt;
      if (entity.timer <= 0) {
        const roll = Math.random();
        if (roll < 0.18) {
          entity.behavior = 'sleep';
          entity.pose = 'sleep';
          entity.timer = randRange(5, 9);
        } else if (roll < 0.34) {
          entity.behavior = 'hop';
          entity.pose = 'happy';
          entity.hopVy = -185;
          entity.timer = 0.85;
        } else {
          const target = pickRoamTarget(world.width, world.height, world.petSize);
          entity.behavior = 'roam';
          entity.pose = 'walk';
          entity.tx = target.tx;
          entity.ty = target.ty;
          entity.timer = randRange(3.2, 7.5);
          if (settings.showBubbles && Math.random() < 0.24 && (!entity.bubble || now > entity.bubble.until)) {
            entity.bubble = {
              text: pickRandom(getSpeechLines(entity.speciesId, 'chat')),
              tone: 'chat',
              until: now + 2800,
            };
          }
        }
      }
      continue;
    }

    // Default: 'roam'
    entity.pose = 'walk';
    entity.timer -= dt;
    const dx = entity.tx - entity.x;
    const dy = entity.ty - entity.y;
    const dist = Math.hypot(dx, dy);

    if (dist <= 6 || entity.timer <= 0) {
      entity.hopY = 0;
      entity.behavior = 'idle';
      entity.pose = 'idle';
      entity.timer = randRange(1.6, 3.8);
      continue;
    }

    const speed = 64 + (i % 3) * 11;
    entity.x = clamp(entity.x + (dx / dist) * speed * dt, minX, maxX);
    entity.y = clamp(entity.y + (dy / dist) * speed * dt, minY, maxY);
    if (Math.abs(dx) > 1.2) {
      entity.facing = dx > 0 ? 1 : -1;
    }
    entity.walkPhase += dt * 10.5;
    entity.hopY = -Math.abs(Math.sin(entity.walkPhase)) * 4.5;
  }

  // Peer greeting when two roaming/idle pets cross paths
  if (world.entities.length >= 2) {
    for (let i = 0; i < world.entities.length; i++) {
      const a = world.entities[i];
      if (a.peerCooldown > 0 || (a.behavior !== 'roam' && a.behavior !== 'idle')) continue;
      for (let j = i + 1; j < world.entities.length; j++) {
        const b = world.entities[j];
        if (b.peerCooldown > 0 || (b.behavior !== 'roam' && b.behavior !== 'idle')) continue;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < world.petSize * 1.15) {
          a.peerCooldown = 14;
          b.peerCooldown = 14;
          a.facing = b.x >= a.x ? 1 : -1;
          b.facing = a.x >= b.x ? 1 : -1;
          a.hopVy = -135;
          b.hopVy = -135;
          spawnParticle(world, 'heart', (a.x + b.x + world.petSize) * 0.5, Math.min(a.y, b.y) - 4, now);
          if (settings.showBubbles) {
            if (!a.bubble || now > a.bubble.until) {
              a.bubble = { text: pickRandom(PEER_GREETINGS), tone: 'chat', until: now + 2200 };
            }
          }
          break;
        }
      }
    }
  }
}
