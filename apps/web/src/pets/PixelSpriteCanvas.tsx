import { useEffect, useRef } from 'react';
import {
  drawBuiltinPetToCanvas,
  spriteFrameMs,
  SPRITE_DEFINITIONS,
  type BuiltinPetSpeciesId,
  type PetPose,
} from './sprites.js';

interface PixelSpriteCanvasProps {
  speciesId: BuiltinPetSpeciesId;
  pose?: PetPose;
  size?: number;
  animate?: boolean;
  className?: string;
}

export function PixelSpriteCanvas({
  speciesId,
  pose = 'idle',
  size = 52,
  animate = true,
  className,
}: PixelSpriteCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sprite = SPRITE_DEFINITIONS[speciesId];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let frame = 0;
    drawBuiltinPetToCanvas(ctx, speciesId, pose, frame);

    if ('tile' in sprite || !animate || reducedMotion) return;

    const advance = () => {
      frame = (frame + 1) % 2;
      drawBuiltinPetToCanvas(ctx, speciesId, pose, frame);
      timer = window.setTimeout(advance, spriteFrameMs(speciesId, pose, frame, true));
    };
    let timer = window.setTimeout(advance, spriteFrameMs(speciesId, pose, frame, true));

    return () => window.clearTimeout(timer);
  }, [speciesId, pose, animate, sprite]);

  return (
    <canvas
      ref={canvasRef}
      width={sprite.size}
      height={sprite.size}
      className={className ? `pet-pixel-canvas ${className}` : 'pet-pixel-canvas'}
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}
