import assert from 'node:assert/strict';
import test from 'node:test';
import { scatterBounce } from '../src/pets/bounce.ts';

test('fast glancing hits can turn sharply even with little speed towards the wall', (t) => {
  t.mock.method(Math, 'random', () => 0.1);
  const pet = { vx: 20, vy: 800 };
  scatterBounce(pet, true, false, true);
  assert.ok(pet.vx > 600);
  assert.ok(pet.vy > 0);
});

test('deflections preserve speed and stay inside every wall and corner', (t) => {
  const random = t.mock.method(Math, 'random');
  for (const roll of [0, 0.19, 0.3, 0.55, 0.999]) {
    random.mock.mockImplementation(() => roll);
    for (const powered of [false, true]) {
      for (const vx of [-400, 400]) {
        for (const vy of [-700, 700]) {
          for (const [hitX, hitY] of [[true, false], [false, true], [true, true]]) {
            const pet = { vx, vy };
            scatterBounce(pet, hitX, hitY, powered);
            if (hitX) assert.ok(pet.vx * vx >= 0);
            if (hitY) assert.ok(pet.vy * vy >= 0);
            assert.ok(Math.abs(Math.hypot(pet.vx, pet.vy) - Math.hypot(vx, vy)) < 1e-9);
          }
        }
      }
    }
  }
});

test('soft bounces stay gentle and a sliding pet stays on the floor at a corner', (t) => {
  t.mock.method(Math, 'random', () => 0);
  const pet = { vx: 0, vy: -60 };
  scatterBounce(pet, false, true, false);
  assert.ok(Math.abs(pet.vx) < 10);
  const sliding = { vx: -450, vy: 0 };
  scatterBounce(sliding, true, true, true);
  assert.equal(sliding.vy, 0);
});
