import type { PetEntity } from './engine.js';

/** Rotate the reflected velocity without changing the energy left after impact. */
export function scatterBounce(
  pet: Pick<PetEntity, 'vx' | 'vy'>,
  hitX: boolean,
  hitY: boolean,
  powered: boolean,
): void {
  const { vx, vy } = pet;
  if ((hitX && vx === 0) || (hitY && vy === 0)) return;

  // Use total speed so fast glancing hits can break out of a repetitive path.
  const speed = Math.hypot(vx, vy);
  const strength = Math.min(1, speed / 320);
  const sharpTurn = speed >= 320 && Math.random() < (powered ? 0.35 : 0.2);
  const degrees = sharpTurn
    ? (Math.random() < 0.5 ? -1 : 1) * (50 + Math.random() * 30)
    : (Math.random() * 2 - 1) * (powered ? 45 : 35) * strength;
  const angle = degrees * (Math.PI / 180);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const nextX = vx * cos - vy * sin;
  const nextY = vx * sin + vy * cos;

  // Fold outward directions back into the viewport, including both axes at corners.
  pet.vx = hitX ? Math.sign(vx) * Math.abs(nextX) : nextX;
  pet.vy = hitY ? Math.sign(vy) * Math.abs(nextY) : nextY;
}
