import type { RefObject } from 'react';
import type { ContextMenuState, VortexTier } from './helpers.js';

interface PetContextMenuProps {
  menu: ContextMenuState;
  menuRef: RefObject<HTMLDivElement | null>;
  paused: boolean;
  onThrowBall: (petId: string) => void;
  onToggleNap: (petId: string, nap: boolean) => void;
  onTogglePaused: () => void;
  onOpenSettings: () => void;
  onHidePets: () => void;
}

export function PetContextMenu({
  menu,
  menuRef,
  paused,
  onThrowBall,
  onToggleNap,
  onTogglePaused,
  onOpenSettings,
  onHidePets,
}: PetContextMenuProps) {
  return (
    <div
      ref={menuRef}
      className="pointer-events-auto fixed z-45 flex w-[168px] flex-col gap-0.5 rounded-[13px] border border-[light-dark(rgba(43,35,25,0.14),rgba(255,255,255,0.12))] bg-[light-dark(#fffdf9,#252422)] p-[6px] shadow-l2y-dialog"
      role="menu"
      aria-label={`${menu.petName} 快捷菜单`}
      style={{ left: menu.x, top: menu.y }}
    >
      <div className="mb-0.5 truncate border-b border-border px-2 pt-1 pb-[6px] text-[11.5px] font-[650] text-ink-muted">
        {menu.petName}
      </div>
      <button
        type="button"
        role="menuitem"
        className="w-full justify-start rounded-[8px] px-2 py-[6px] text-[12.5px] font-medium text-ink-primary hover:bg-subtle"
        onClick={() => onThrowBall(menu.petId)}
      >
        丢个玩具球
      </button>
      <button
        type="button"
        role="menuitem"
        className="w-full justify-start rounded-[8px] px-2 py-[6px] text-[12.5px] font-medium text-ink-primary hover:bg-subtle"
        onClick={() => onToggleNap(menu.petId, !menu.isSleeping)}
      >
        {menu.isSleeping ? '叫醒它' : '让它打盹'}
      </button>
      <button
        type="button"
        role="menuitem"
        className="w-full justify-start rounded-[8px] px-2 py-[6px] text-[12.5px] font-medium text-ink-primary hover:bg-subtle"
        onClick={onTogglePaused}
      >
        {paused ? '继续移动' : '暂停移动'}
      </button>
      <button
        type="button"
        role="menuitem"
        className="w-full justify-start rounded-[8px] px-2 py-[6px] text-[12.5px] font-medium text-ink-primary hover:bg-subtle"
        onClick={onOpenSettings}
      >
        打开伙伴设置
      </button>
      <button
        type="button"
        role="menuitem"
        className="w-full justify-start rounded-[8px] px-2 py-[6px] text-[12.5px] font-medium text-danger hover:bg-danger-soft"
        onClick={onHidePets}
      >
        暂时收起伙伴
      </button>
    </div>
  );
}

interface PetVortexOrbProps {
  orbElRef: RefObject<HTMLDivElement | null>;
  orbFieldElRef: RefObject<HTMLDivElement | null>;
  orbIconElRef: RefObject<SVGSVGElement | null>;
  orbHudFillRef: RefObject<HTMLSpanElement | null>;
  vortexCharging: boolean;
  vortexLocked: boolean;
  vortexTier: VortexTier;
  vortexChargePct: number;
  orbHint: string;
  onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onResetPosition: () => void;
}

export function PetVortexOrb({
  orbElRef,
  orbFieldElRef,
  orbIconElRef,
  orbHudFillRef,
  vortexCharging,
  vortexLocked,
  vortexTier,
  vortexChargePct,
  orbHint,
  onPointerDown,
  onContextMenu,
  onResetPosition,
}: PetVortexOrbProps) {
  return (
    <div
      ref={orbElRef}
      className="pet-vortex-orb"
      data-charging={vortexCharging ? 'true' : 'false'}
      data-locked={vortexLocked ? 'true' : 'false'}
      data-tier={vortexTier}
    >
      <div ref={orbFieldElRef} className="pet-vortex-field" aria-hidden="true" />

      {(vortexCharging || orbHint) && (
        <div className="pet-vortex-hud" role="status" aria-live="polite">
          <span className="pet-vortex-hud-text">
            {orbHint
              ? orbHint
              : vortexTier === 'overdrive'
                ? `${vortexLocked ? '锁定' : ''}超频 ${vortexChargePct}%!!`
                : vortexTier === 'high'
                  ? `${vortexLocked ? '锁定' : ''}过载 ${vortexChargePct}%!`
                  : `${vortexLocked ? '锁定' : ''}蓄力 ${vortexChargePct}%`}
          </span>
          {vortexCharging && (
            <span className="pet-vortex-meter" aria-hidden="true">
              <span ref={orbHudFillRef} className="pet-vortex-meter-fill" />
            </span>
          )}
        </div>
      )}

      <button
        type="button"
        draggable={false}
        className="pet-vortex-btn"
        data-tier={vortexTier}
        title="长按蓄力松手崩飞 · 右键可锁定免按（按住可拖动 · 双击复位 · Esc 取消）"
        aria-label="引力蓄力球，长按吸附宠物后松手崩飞"
        onPointerDown={onPointerDown}
        onContextMenu={onContextMenu}
        onDragStart={(e) => e.preventDefault()}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onResetPosition();
        }}
      >
        <svg
          ref={orbIconElRef}
          viewBox="0 0 24 24"
          width="20"
          height="20"
          fill="none"
          className="pet-vortex-icon"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="2.6" fill="currentColor" />
          <path
            d="M12 4.5C15.8 4.5 18.8 7.1 19.3 10.6M19.5 12C19.5 15.8 16.9 18.8 13.4 19.3M12 19.5C8.2 19.5 5.2 16.9 4.7 13.4M4.5 12C4.5 8.2 7.1 5.2 10.6 4.7"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
