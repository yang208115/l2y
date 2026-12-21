import type { AgentKind } from '@l2y/shared';
import {
  BUILTIN_SPECIES_MAP,
  isBuiltinSpeciesId,
  type PetPose,
} from '../sprites.js';
import type {
  PetInstanceConfig,
  PetSessionMood,
  PetSessionSignal,
  PetsSettings,
} from '../store.js';

export type { PetInstanceConfig, PetSessionMood, PetSessionSignal, PetsSettings };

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

export const MARGIN_X = 16;
export const MARGIN_TOP = 56;
export const MARGIN_BOTTOM = 10;
export const GRAVITY = 1100;
export const BALL_GRAVITY = 980;
export const BALL_LIFETIME_MS = 14_000;
export const PARTICLE_TTL_MS = 1350;
export const VORTEX_BASE_CHARGE_MS = 2000;
export const SHOCKWAVE_TTL_MS = 650;

export const VORTEX_PULL_LINES = [
  '哇啊啊被吸住了！',
  '引力太大啦！',
  '帽子要飞了！',
  '别吸啦~',
  '救命喵！',
];

export const VORTEX_BLAST_LINES = [
  '好强的冲击波！',
  '转晕了 @_@',
  '飞、飞太远啦！',
  '哇咻——！',
];

export const VORTEX_OVERDRIVE_LINES = [
  '超频过载啦！！',
  '要飞出银河系了！！',
  '引力突破极限啦！！',
  '救命——！！！',
];

export const PEER_GREETINGS = [
  '嗨~',
  '贴贴！',
  '一起摸鱼吗',
  '加油喵！',
  '你好呀~',
  '今天状态不错',
];

export const CUSTOM_CHAT_LINES = [
  '巡逻中~',
  '主人工作加油！',
  '在看你写代码呢',
  '今天也要开心呀',
];

export const CUSTOM_PET_LINES = ['好开心~ ♥', '嘿嘿，谢谢主人！', '被摸摸啦~'];
export const CUSTOM_TOSS_LINES = ['哇咻——！', '软绵绵着陆！'];

export function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

export function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

export function pickRandom<T>(items: ReadonlyArray<T>): T {
  return items[Math.floor(Math.random() * items.length)];
}

export function getBounds(width: number, height: number, petSize: number) {
  const minX = MARGIN_X;
  const maxX = Math.max(minX, width - petSize - MARGIN_X);
  const minY = MARGIN_TOP;
  const maxY = Math.max(minY, height - petSize - MARGIN_BOTTOM);
  return { minX, maxX, minY, maxY };
}

export function getSpeechLines(speciesId: string, kind: 'chat' | 'pet' | 'toss'): ReadonlyArray<string> {
  if (isBuiltinSpeciesId(speciesId)) {
    const spec = BUILTIN_SPECIES_MAP[speciesId];
    return kind === 'pet' ? spec.petLines : kind === 'toss' ? spec.tossLines : spec.chatLines;
  }
  return kind === 'pet' ? CUSTOM_PET_LINES : kind === 'toss' ? CUSTOM_TOSS_LINES : CUSTOM_CHAT_LINES;
}

export function pickRoamTarget(width: number, height: number, petSize: number): { tx: number; ty: number } {
  const { minX, maxX, minY, maxY } = getBounds(width, height, petSize);
  const tx = randRange(minX, maxX);
  // 55% chance along the lower desktop/composer roaming zone, 45% anywhere across the full viewport.
  const lowerMinY = Math.max(minY, maxY - 96);
  const ty = Math.random() < 0.55 ? randRange(lowerMinY, maxY) : randRange(minY, maxY);
  return { tx, ty };
}

export function selectPrimaryPetIndex(entities: ReadonlyArray<PetEntity>, agent?: AgentKind): number {
  if (entities.length === 0) return -1;
  if (agent) {
    const idx = entities.findIndex((e) => e.linkedAgent === agent);
    if (idx !== -1) return idx;
  }
  return 0;
}

export function restoreEntityAfterVortex(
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
