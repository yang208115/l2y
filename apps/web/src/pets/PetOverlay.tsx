import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setPetNap, spawnBall } from './engine.js';
import {
  BALL_GRID_SIZE,
  isBuiltinSpeciesId,
  isSticker,
  SPRITE_DEFINITIONS,
} from './sprites.js';
import { PET_SIZE_PX, usePetsSettings } from './store.js';
import { PetContextMenu, PetVortexOrb } from './overlay/PetContextMenu.js';
import {
  focusApprovalDock,
  type ContextMenuState,
  type PetOverlayProps,
} from './overlay/helpers.js';
import { usePetSimulationLoop } from './overlay/usePetSimulationLoop.js';

/**
 * Full-screen retro pixel companion layer driven by a 60fps ref-backed physics loop.
 */
export function PetOverlay({ signal, onOpenSettings }: PetOverlayProps) {
  const { settings, setEnabled, togglePaused } = usePetsSettings();
  const petSize = PET_SIZE_PX[settings.size];

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const customTemplateMap = useMemo(
    () => new Map(settings.customTemplates.map((t) => [t.id, t])),
    [settings.customTemplates],
  );

  const clearMenu = useCallback(() => setMenu(null), []);

  const {
    reducedMotion,
    orbHint,
    uiState,
    worldRef,
    actorRefs,
    spriteWrapRefs,
    shadowRefs,
    canvasRefs,
    customImgRefs,
    ballElRef,
    ballCanvasRef,
    orbElRef,
    orbFieldElRef,
    orbIconElRef,
    orbHudFillRef,
    handleActorPointerDown,
    handleActorPointerMove,
    finishActorDrag,
    handleOrbPointerDown,
    handleOrbContextMenu,
    resetOrbPosition,
  } = usePetSimulationLoop({
    settings,
    petSize,
    signal,
    onClearMenu: clearMenu,
  });

  // Close floating context menu on outside click or Escape
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

  if (!settings.enabled || settings.activePets.length === 0) {
    return null;
  }

  return (
    <div className="pet-stage" aria-label="网页像素伙伴层">
      {uiState.shockwaves.map((sw) => (
        <span
          key={sw.id}
          className="pet-shockwave"
          style={{
            transform: `translate3d(${Math.round(sw.x)}px, ${Math.round(sw.y)}px, 0)`,
            '--blast-scale': (1.5 + Math.min(5.0, Math.log1p(sw.charge) * 1.55)).toFixed(2),
          } as React.CSSProperties}
          aria-hidden="true"
        >
          <span className="pet-shockwave-ring" />
        </span>
      ))}

      {uiState.particles.map((particle) => (
        <span
          key={particle.id}
          className="pet-particle"
          data-kind={particle.kind}
          style={{
            transform: `translate3d(${Math.round(particle.x)}px, ${Math.round(particle.y)}px, 0)`,
          }}
          aria-hidden="true"
        >
          {particle.kind === 'heart' ? '♥' : particle.kind === 'zzz' ? 'Z' : '✦'}
        </span>
      ))}

      {uiState.ballVisible && (
        <div ref={ballElRef} className="pet-ball" aria-hidden="true">
          <canvas
            ref={ballCanvasRef}
            width={BALL_GRID_SIZE}
            height={BALL_GRID_SIZE}
            className="pet-pixel-canvas"
            style={{ width: 28, height: 28 }}
          />
        </div>
      )}

      {settings.activePets.map((pet) => {
        const bubble = uiState.bubbles[pet.id];
        const customTemplate = customTemplateMap.get(pet.speciesId);
        const sprite = isBuiltinSpeciesId(pet.speciesId) ? SPRITE_DEFINITIONS[pet.speciesId] : null;

        return (
          <div
            key={pet.id}
            ref={(el) => {
              actorRefs.current[pet.id] = el;
            }}
            className="pet-actor"
            style={{ width: petSize, height: petSize }}
            title={isSticker(pet.speciesId)
              ? `${pet.name}（点击互动 · 拖拽摆放 · 双击丢球 · 右键菜单）`
              : `${pet.name}（点击互动 · 拖拽抛起 · 双击丢球 · 右键菜单）`}
            onPointerDown={(e) => handleActorPointerDown(pet.id, e)}
            onPointerMove={(e) => handleActorPointerMove(pet.id, e)}
            onPointerUp={(e) => finishActorDrag(pet.id, e)}
            onPointerCancel={(e) => finishActorDrag(pet.id, e)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              const world = worldRef.current;
              if (!world) return;
              const entity = world.entities.find((item) => item.id === pet.id);
              if (entity) {
                spawnBall(world, performance.now(), entity.x + petSize * 0.5, entity.y);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const world = worldRef.current;
              const entity = world?.entities.find((item) => item.id === pet.id);
              const menuW = 168;
              const menuH = 196;
              const x = Math.max(12, Math.min(window.innerWidth - menuW - 12, e.clientX));
              const y = Math.max(12, Math.min(window.innerHeight - menuH - 12, e.clientY));
              setMenu({
                petId: pet.id,
                petName: pet.name,
                isSleeping: entity?.behavior === 'sleep',
                x,
                y,
              });
            }}
          >
            {bubble && (
              bubble.clickableApproval ? (
                <button
                  type="button"
                  className="pet-bubble pet-bubble-action"
                  data-tone={bubble.tone}
                  onClick={(e) => {
                    e.stopPropagation();
                    focusApprovalDock(reducedMotion);
                  }}
                >
                  {bubble.text}
                </button>
              ) : (
                <div className="pet-bubble" data-tone={bubble.tone} aria-hidden="true">
                  {bubble.text}
                </div>
              )
            )}

            <span
              ref={(el) => {
                shadowRefs.current[pet.id] = el;
              }}
              className="pet-shadow"
              aria-hidden="true"
            />

            <div
              ref={(el) => {
                spriteWrapRefs.current[pet.id] = el;
              }}
              className="pet-sprite-wrap"
            >
              {sprite ? (
                <canvas
                  ref={(el) => {
                    canvasRefs.current[pet.id] = el;
                  }}
                  width={sprite.size}
                  height={sprite.size}
                  className="pet-pixel-canvas"
                  style={{ width: petSize, height: petSize }}
                  aria-hidden="true"
                />
              ) : customTemplate ? (
                <img
                  ref={(el) => {
                    customImgRefs.current[pet.id] = el;
                  }}
                  src={customTemplate.imageDataUrl}
                  alt=""
                  draggable={false}
                  className="pet-custom-img"
                  style={{ width: petSize, height: petSize }}
                />
              ) : null}
            </div>
          </div>
        );
      })}

      {menu && (
        <PetContextMenu
          menu={menu}
          menuRef={menuRef}
          paused={settings.paused}
          onThrowBall={(petId) => {
            const world = worldRef.current;
            const entity = world?.entities.find((item) => item.id === petId);
            if (world) {
              spawnBall(
                world,
                performance.now(),
                entity ? entity.x + petSize * 0.5 : undefined,
                entity?.y,
              );
            }
            setMenu(null);
          }}
          onToggleNap={(petId, nap) => {
            const world = worldRef.current;
            if (world) {
              setPetNap(world, petId, nap, performance.now());
            }
            setMenu(null);
          }}
          onTogglePaused={() => {
            togglePaused();
            setMenu(null);
          }}
          onOpenSettings={() => {
            setMenu(null);
            onOpenSettings();
          }}
          onHidePets={() => {
            setMenu(null);
            setEnabled(false);
          }}
        />
      )}

      {settings.showVortexOrb && (
        <PetVortexOrb
          orbElRef={orbElRef}
          orbFieldElRef={orbFieldElRef}
          orbIconElRef={orbIconElRef}
          orbHudFillRef={orbHudFillRef}
          vortexCharging={uiState.vortexCharging}
          vortexLocked={uiState.vortexLocked}
          vortexTier={uiState.vortexTier}
          vortexChargePct={uiState.vortexChargePct}
          orbHint={orbHint}
          onPointerDown={handleOrbPointerDown}
          onContextMenu={handleOrbContextMenu}
          onResetPosition={resetOrbPosition}
        />
      )}
    </div>
  );
}
