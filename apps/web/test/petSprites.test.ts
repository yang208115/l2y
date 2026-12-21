import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file:')
    ) {
      const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
      if (existsSync(fileURLToPath(new URL(tsSpecifier, context.parentURL)))) {
        return nextResolve(tsSpecifier, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { CHARACTER_SPRITES } = await import('../src/pets/characters.ts');
const { BUILTIN_SPECIES, validateAllBuiltinSprites } = await import('../src/pets/sprites.ts');
const { DEFAULT_PETS_SETTINGS } = await import('../src/pets/store.ts');

test('builtin pet sprites stay valid with shiori registered first and defaulted', () => {
  assert.deepEqual(validateAllBuiltinSprites(), []);
  assert.equal(BUILTIN_SPECIES[0]?.id, 'shiori');
  assert.equal(Object.hasOwn(CHARACTER_SPRITES, 'shiori'), true);
  assert.equal(
    DEFAULT_PETS_SETTINGS.activePets.some((pet) => pet.speciesId === 'shiori'),
    true,
  );
});

test('characters.png matches expected 896x2304 sprite sheet dimensions', () => {
  const pngPath = fileURLToPath(new URL('../src/pets/characters.png', import.meta.url));
  const buf = readFileSync(pngPath);
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24, 'characters.png is too small to contain a PNG header');
  assert.deepEqual(buf.subarray(0, 8), pngSignature);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.equal(width, 896);
  assert.equal(height, 2304);
});
