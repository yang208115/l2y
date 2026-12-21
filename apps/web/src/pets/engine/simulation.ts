import { scatterBounce } from '../bounce.js';
import { isSticker, spriteFrameMs } from '../sprites.js';
import type { PetSessionSignal, PetsSettings } from '../store.js';
import {
  BALL_GRAVITY,
  GRAVITY,
  MARGIN_BOTTOM,
  MARGIN_TOP,
  MARGIN_X,
  PARTICLE_TTL_MS,
  PEER_GREETINGS,
  SHOCKWAVE_TTL_MS,
  VORTEX_BASE_CHARGE_MS,
  clamp,
  getBounds,
  getSpeechLines,
  pickRandom,
  pickRoamTarget,
  randRange,
  restoreEntityAfterVortex,
  selectPrimaryPetIndex,
  type SimulationWorld,
} from './types-and-constants.js';
import { spawnParticle } from './world-roster.js';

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
