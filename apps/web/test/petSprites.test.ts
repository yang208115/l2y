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

test('characters.webp matches expected 896x2304 sprite sheet dimensions', () => {
  const webpPath = fileURLToPath(new URL('../src/pets/characters.webp', import.meta.url));
  const buf = readFileSync(webpPath);
  assert.ok(buf.length >= 30, 'characters.webp is too small to contain a WebP header');
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
  const chunk = buf.subarray(12, 16).toString('ascii');
  let width = 0;
  let height = 0;
  if (chunk === 'VP8X') {
    width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
  } else if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
  } else if (chunk === 'VP8 ') {
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else {
    assert.fail(`Unsupported WebP chunk type: ${chunk}`);
  }
  assert.equal(width, 896);
  assert.equal(height, 2304);
});
