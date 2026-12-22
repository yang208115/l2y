import type { PetPose } from './sprites.js';

const SIZE = 128;
const COLUMNS = 7;
const ROWS = 18;

export type CharacterSprite = { size: typeof SIZE } & (
  | { tile: number }
  | { poses: Record<PetPose, readonly [number, number]> }
);

function posePairs(rowPairIndex: number): {
  size: typeof SIZE;
  poses: Record<PetPose, readonly [number, number]>;
} {
  const topRowOffset = rowPairIndex * 2 * COLUMNS;
  const botRowOffset = (rowPairIndex * 2 + 1) * COLUMNS;
  return {
    size: SIZE,
    poses: {
      idle: [topRowOffset + 0, botRowOffset + 0],
      walk: [topRowOffset + 1, botRowOffset + 1],
      work: [topRowOffset + 2, botRowOffset + 2],
      alert: [topRowOffset + 3, botRowOffset + 3],
      happy: [topRowOffset + 4, botRowOffset + 4],
      sleep: [topRowOffset + 5, botRowOffset + 5],
      drag: [topRowOffset + 6, botRowOffset + 6],
    },
  };
}

// Each character occupies two consecutive rows (7 poses x 2 frames = 14 tiles).
export const CHARACTER_SPRITES = {
  furina: posePairs(0),
  citlali: posePairs(1),
  ema: posePairs(2),
  sherry: posePairs(3),
  fritia: posePairs(4),
  nanally: posePairs(5),
  lacrimosa: posePairs(6),
  saki: posePairs(7),
  shiori: posePairs(8),
} satisfies Record<string, CharacterSprite>;

let sheet: HTMLImageElement | undefined;
// Only the latest frame per canvas should be painted when the sprite sheet finishes decoding.
const pending = new Map<CanvasRenderingContext2D, number>();

function paintTile(ctx: CanvasRenderingContext2D, image: HTMLImageElement, tile: number) {
  const x = (tile % COLUMNS) * SIZE;
  const y = Math.floor(tile / COLUMNS) * SIZE;
  ctx.clearRect(0, 0, SIZE, SIZE);
  ctx.drawImage(image, x, y, SIZE, SIZE, 0, 0, SIZE, SIZE);
}

export function drawCharacter(ctx: CanvasRenderingContext2D, tile: number): void {
  if (sheet?.complete && sheet.naturalWidth) {
    paintTile(ctx, sheet, tile);
    return;
  }

  pending.set(ctx, tile);
  if (sheet) return;
  const image = new Image();
  sheet = image;
  image.onload = () => {
    for (const [target, index] of pending) {
      if (target.canvas.width === SIZE) paintTile(target, image, index);
    }
    pending.clear();
  };
  image.onerror = () => {
    pending.clear();
    sheet = undefined;
    console.error('无法载入像素伙伴图集');
  };
  image.src = new URL('./characters.webp', import.meta.url).href;
}

export function validateCharacterSprites(): string[] {
  const issues: string[] = [];
  const tiles = new Set<number>();
  for (const [id, sprite] of Object.entries(CHARACTER_SPRITES) as Array<[string, CharacterSprite]>) {
    const indices = 'tile' in sprite ? [sprite.tile] : Object.values(sprite.poses).flat();
    for (const tile of indices) {
      if (!Number.isInteger(tile) || tile < 0 || tile >= COLUMNS * ROWS || tiles.has(tile)) {
        issues.push(`${id} has an invalid or duplicate sprite tile: ${tile}`);
      }
      tiles.add(tile);
    }
  }
  if (tiles.size !== COLUMNS * ROWS) issues.push('Incomplete character sheet mapping');
  if (sheet?.naturalWidth && (sheet.naturalWidth !== SIZE * COLUMNS || sheet.naturalHeight !== SIZE * ROWS)) {
    issues.push('Unexpected character sheet dimensions');
  }
  return issues;
}
