import { isSticker } from '../sprites.js';
import type { PetsSettings } from '../store.js';
import {
  VORTEX_BASE_CHARGE_MS,
  VORTEX_BLAST_LINES,
  VORTEX_OVERDRIVE_LINES,
  VORTEX_PULL_LINES,
  clamp,
  getBounds,
  getSpeechLines,
  pickRandom,
  pickRoamTarget,
  randRange,
  restoreEntityAfterVortex,
  type SimulationWorld,
} from './types-and-constants.js';
import { spawnParticle } from './world-roster.js';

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
