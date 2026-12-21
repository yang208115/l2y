import { useRef, useState } from 'react';
import {
  CircleDot,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { PixelSpriteCanvas } from '../../pets/PixelSpriteCanvas.js';
import {
  BUILTIN_SPECIES,
  isBuiltinSpeciesId,
  isSticker,
  SPRITE_DEFINITIONS,
} from '../../pets/sprites.js';
import {
  dispatchPetCommand,
  isPetsSettingsDefault,
  MAX_ACTIVE_PETS,
  MAX_CUSTOM_TEMPLATES,
  processCustomPetImage,
  usePetsSettings,
  type PetSize,
} from '../../pets/store.js';
import { Switch } from '@/components/ui/switch';

const SIZE_OPTIONS: ReadonlyArray<{ value: PetSize; label: string }> = [
  { value: 'sm', label: '小' },
  { value: 'md', label: '中' },
  { value: 'lg', label: '大' },
  { value: 'xl', label: '128 px' },
];

export function PetSettingsControl({ compact = false }: { compact?: boolean }) {
  const {
    settings,
    lastStorageError,
    clearStorageError,
    setEnabled,
    togglePaused,
    setSize,
    updateOptions,
    addPet,
    removePet,
    addCustomTemplate,
    removeCustomTemplate,
    resetDefaults,
  } = usePetsSettings();

  const [showUpload, setShowUpload] = useState(false);
  const [uploadName, setUploadName] = useState('');
  const [uploadTagline, setUploadTagline] = useState('');
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isNonDefault = !isPetsSettingsDefault(settings);
  const rosterFull = settings.activePets.length >= MAX_ACTIVE_PETS;
  const customTemplatesFull = settings.customTemplates.length >= MAX_CUSTOM_TEMPLATES;
  const customTemplateMap = new Map(settings.customTemplates.map((t) => [t.id, t]));

  async function handleFileSelect(file: File | undefined) {
    if (!file) return;
    setUploadBusy(true);
    setUploadError('');
    clearStorageError();
    try {
      const dataUrl = await processCustomPetImage(file);
      setUploadPreviewUrl(dataUrl);
      if (!uploadName.trim()) {
        const stem = file.name.replace(/\.[^.]+$/, '').slice(0, 18);
        setUploadName(stem || '我的小宠');
      }
    } catch (err) {
      setUploadPreviewUrl('');
      setUploadError(err instanceof Error ? err.message : '图片处理失败');
    } finally {
      setUploadBusy(false);
    }
  }

  function handleSaveCustomTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!uploadPreviewUrl) {
      setUploadError('请先选择一张像素形象或透明贴纸图片');
      return;
    }
    const created = addCustomTemplate({
      name: uploadName.trim() || '自定义伙伴',
      tagline: uploadTagline.trim() || '我的专属像素小伙伴',
      imageDataUrl: uploadPreviewUrl,
      summonImmediately: !rosterFull,
    });
    if (!created) return;
    setUploadName('');
    setUploadTagline('');
    setUploadPreviewUrl('');
    setUploadError('');
    setShowUpload(false);
  }

  if (compact) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <Switch
              aria-label="开启网页像素伙伴"
              checked={settings.enabled}
              onCheckedChange={(checked) => setEnabled(checked)}
            />
            <span className="text-[13px] font-medium text-ink-primary">
              {settings.enabled ? `已开启 (${settings.activePets.length} 只)` : '已收起'}
            </span>
          </label>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[12px]"
            disabled={!settings.enabled}
            onClick={togglePaused}
          >
            {settings.paused ? <Play size={12} /> : <Pause size={12} />}
            <span>{settings.paused ? '继续移动' : '暂停移动'}</span>
          </button>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[12px]"
            disabled={!settings.enabled || settings.paused}
            onClick={() => dispatchPetCommand({ type: 'throw_ball' })}
          >
            <CircleDot size={12} />
            <span>丢个玩具球</span>
          </button>
        </div>
        {isNonDefault && (
          <button
            type="button"
            className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
            onClick={resetDefaults}
          >
            <RotateCcw size={12} />
            <span>恢复默认</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5">
      {/* Top master switch & quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2.5">
            <Switch
              aria-label="开启网页像素伙伴"
              checked={settings.enabled}
              onCheckedChange={(checked) => setEnabled(checked)}
            />
            <span className="text-[13px] font-medium text-ink-primary">
              {settings.enabled ? '已开启网页伙伴' : '已暂时收起'}
            </span>
          </label>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[12px]"
            disabled={!settings.enabled}
            onClick={togglePaused}
          >
            {settings.paused ? <Play size={13} /> : <Pause size={13} />}
            <span>{settings.paused ? '继续移动' : '暂停移动'}</span>
          </button>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[12px]"
            disabled={!settings.enabled || settings.paused}
            onClick={() => dispatchPetCommand({ type: 'throw_ball' })}
          >
            <CircleDot size={13} />
            <span>丢个玩具球</span>
          </button>
        </div>
        {isNonDefault && (
          <button
            type="button"
            className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
            onClick={resetDefaults}
          >
            <RotateCcw size={12} />
            <span>恢复默认</span>
          </button>
        )}
      </div>

      {/* Size & behavior preferences */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-[10px] border border-border bg-canvas px-3 py-[9px]">
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-ink-muted">体型</span>
          <div
            className="inline-flex rounded-[8px] border border-border bg-subtle p-0.5"
            role="group"
            aria-label="伙伴体型"
          >
            {SIZE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="rounded-[6px] px-[9px] py-0.5 text-[12px] font-medium text-ink-secondary aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-ink-primary aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                aria-pressed={settings.size === opt.value}
                onClick={() => setSize(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-secondary select-none">
          <input
            type="checkbox"
            className="cursor-pointer accent-brand"
            checked={settings.reactToSession}
            onChange={(e) => updateOptions({ reactToSession: e.target.checked })}
          />
          <span>联动 AI 状态</span>
        </label>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-secondary select-none">
          <input
            type="checkbox"
            className="cursor-pointer accent-brand"
            checked={settings.showBubbles}
            onChange={(e) => updateOptions({ showBubbles: e.target.checked })}
          />
          <span>显示对话气泡</span>
        </label>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-secondary select-none">
          <input
            type="checkbox"
            className="cursor-pointer accent-brand"
            checked={settings.followCursor}
            onChange={(e) => updateOptions({ followCursor: e.target.checked })}
          />
          <span>好奇追随鼠标</span>
        </label>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] text-ink-secondary select-none">
          <input
            type="checkbox"
            className="cursor-pointer accent-brand"
            checked={settings.showVortexOrb}
            onChange={(e) => updateOptions({ showVortexOrb: e.target.checked })}
          />
          <span>引力崩飞球</span>
        </label>
      </div>

      {/* Active roster */}
      <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-canvas px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-semibold text-ink-secondary">
            已召唤的伙伴 ({settings.activePets.length}/{MAX_ACTIVE_PETS})
          </span>
          <span className="text-[11.5px] text-ink-muted">
            点击互动 · 拖拽移动 · 双击丢球 · 右键菜单
          </span>
        </div>
        {settings.activePets.length === 0 ? (
          <div className="py-2 text-[12px] text-ink-muted">
            当前没有上场伙伴，在下方图鉴点击「召唤」即可放出小宠~
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {settings.activePets.map((pet) => {
              const custom = customTemplateMap.get(pet.speciesId);
              return (
                <div
                  key={pet.id}
                  className="inline-flex items-center gap-1.5 rounded-[9px] border border-border bg-surface py-1 pr-1.5 pl-2"
                >
                  {isBuiltinSpeciesId(pet.speciesId) ? (
                    <PixelSpriteCanvas speciesId={pet.speciesId} pose="idle" size={24} animate={false} />
                  ) : custom ? (
                    <img
                      src={custom.imageDataUrl}
                      alt=""
                      className="pet-custom-img"
                      style={{ width: 24, height: 24 }}
                    />
                  ) : null}
                  <span className="max-w-[112px] truncate text-[12px] font-medium text-ink-primary">
                    {pet.name}
                  </span>
                  <button
                    type="button"
                    className="h-5 w-5 rounded-[6px] text-ink-muted hover:bg-danger-soft hover:text-danger"
                    title={`送回 ${pet.name}`}
                    aria-label={`送回 ${pet.name}`}
                    onClick={() => removePet(pet.id)}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Companion gallery header & upload trigger */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink-primary">
          <Sparkles size={14} className="text-brand-ink" />
          <span>智能伙伴图鉴</span>
        </div>
        <button
          type="button"
          className="btn-secondary px-2.5 py-1 text-[12px]"
          disabled={customTemplatesFull && !showUpload}
          onClick={() => {
            setShowUpload((prev) => !prev);
            setUploadError('');
          }}
        >
          <Upload size={13} />
          <span>{showUpload ? '收起上传' : '上传自定义形象'}</span>
        </button>
      </div>

      {showUpload && (
        <form
          className="flex flex-col gap-2.5 rounded-[11px] border border-dashed border-border-strong bg-canvas p-3"
          onSubmit={handleSaveCustomTemplate}
        >
          <div className="flex flex-wrap items-start gap-3">
            <div className="grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-[12px] border border-border bg-[light-dark(#24201c,#181512)]">
              {uploadPreviewUrl ? (
                <img
                  src={uploadPreviewUrl}
                  alt="自定义伙伴预览"
                  className="pet-custom-img"
                  style={{ width: 52, height: 52 }}
                />
              ) : (
                <Upload size={18} className="text-ink-muted" />
              )}
            </div>
            <div className="flex min-w-[200px] flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/webp,image/gif,image/jpeg"
                  className="sr-only"
                  aria-label="选择自定义伙伴图片"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.currentTarget.value = '';
                    void handleFileSelect(file);
                  }}
                />
                <button
                  type="button"
                  className="btn-secondary px-2.5 py-1 text-[12px]"
                  disabled={uploadBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploadBusy ? '处理中...' : '选择图片 (PNG / GIF / WebP)'}
                </button>
                <span className="text-[11.5px] text-ink-muted">
                  建议透明背景像素图，≤ 5 MB
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  className="settings-text-input"
                  placeholder="伙伴昵称（如：Sakuraba Ema）"
                  maxLength={24}
                  value={uploadName}
                  onChange={(e) => setUploadName(e.target.value)}
                />
                <input
                  type="text"
                  className="settings-text-input"
                  placeholder="简介标语（可选）"
                  maxLength={60}
                  value={uploadTagline}
                  onChange={(e) => setUploadTagline(e.target.value)}
                />
              </div>
            </div>
          </div>

          {uploadError && (
            <div role="alert" className="text-[12px]">
              {uploadError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[12px]"
              onClick={() => setShowUpload(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn-primary px-3 py-1 text-[12px]"
              disabled={!uploadPreviewUrl || uploadBusy}
            >
              <Plus size={13} />
              <span>保存并召唤</span>
            </button>
          </div>
        </form>
      )}

      {lastStorageError && (
        <div role="alert" className="text-[12px]">
          {lastStorageError}
        </div>
      )}

      {/* Codex-style companion card gallery */}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-2.5">
        {settings.customTemplates.map((tpl) => {
          const count = settings.activePets.filter((p) => p.speciesId === tpl.id).length;
          return (
            <div
              key={tpl.id}
              className="flex flex-col gap-2 rounded-[12px] border border-border bg-canvas p-2.5 transition-[border-color,background-color] duration-150 hover:border-border-strong data-[summoned=true]:border-[color-mix(in_srgb,var(--accent)_48%,var(--border-subtle))] data-[summoned=true]:bg-[color-mix(in_srgb,var(--accent-soft)_28%,var(--bg-canvas))]"
              data-summoned={count > 0 ? 'true' : undefined}
            >
              <div className="relative grid min-h-[78px] place-items-center overflow-hidden rounded-[9px] border border-[light-dark(#e5dccd,#312b25)] bg-[radial-gradient(circle_at_50%_62%,#efe7d8_0%,#e5dccb_100%)] py-1.5 dark:bg-[radial-gradient(circle_at_50%_62%,#292420_0%,#1c1815_100%)]">
                <img
                  src={tpl.imageDataUrl}
                  alt=""
                  className="pet-custom-img"
                  style={{ width: 52, height: 52 }}
                />
                {count > 0 && (
                  <span className="absolute top-1.5 left-1.5 rounded-full bg-brand px-1.5 py-px text-[10.5px] font-bold text-on-brand">
                    ×{count}
                  </span>
                )}
                <button
                  type="button"
                  className="absolute top-[5px] right-[5px] h-[22px] w-[22px] rounded-[6px] bg-[light-dark(rgba(255,253,249,0.8),rgba(26,23,20,0.8))] text-ink-muted hover:bg-danger-soft hover:text-danger"
                  title={`删除自定义模板 ${tpl.name}`}
                  aria-label={`删除 ${tpl.name}`}
                  onClick={() => removeCustomTemplate(tpl.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-center text-[13px] font-[650] text-ink-primary">
                  {tpl.name}
                </div>
                <p className="mt-0.5 mb-0 line-clamp-2 text-center text-[11.5px] leading-[1.35] text-ink-muted">
                  {tpl.tagline}
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary w-full py-1.5 text-[12px]"
                disabled={rosterFull}
                onClick={() => addPet(tpl.id, tpl.name)}
              >
                <Plus size={13} />
                <span>{rosterFull ? '已满 8 只' : '召唤'}</span>
              </button>
            </div>
          );
        })}

        {BUILTIN_SPECIES.map((species) => {
          const count = settings.activePets.filter((p) => p.speciesId === species.id).length;
          return (
            <div
              key={species.id}
              className="flex flex-col gap-2 rounded-[12px] border border-border bg-canvas p-2.5 transition-[border-color,background-color] duration-150 hover:border-border-strong data-[summoned=true]:border-[color-mix(in_srgb,var(--accent)_48%,var(--border-subtle))] data-[summoned=true]:bg-[color-mix(in_srgb,var(--accent-soft)_28%,var(--bg-canvas))]"
              data-summoned={count > 0 ? 'true' : undefined}
            >
              <div className="relative grid min-h-[78px] place-items-center overflow-hidden rounded-[9px] border border-[light-dark(#e5dccd,#312b25)] bg-[radial-gradient(circle_at_50%_62%,#efe7d8_0%,#e5dccb_100%)] py-1.5 dark:bg-[radial-gradient(circle_at_50%_62%,#292420_0%,#1c1815_100%)]">
                <PixelSpriteCanvas
                  speciesId={species.id}
                  pose="idle"
                  size={Math.max(52, SPRITE_DEFINITIONS[species.id].size)}
                />
                {count > 0 && (
                  <span className="absolute top-1.5 left-1.5 rounded-full bg-brand px-1.5 py-px text-[10.5px] font-bold text-on-brand">
                    ×{count}
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-center text-[13px] font-[650] text-ink-primary">
                  {species.name}
                </div>
                <p className="mt-0.5 mb-0 line-clamp-2 text-center text-[11.5px] leading-[1.35] text-ink-muted">
                  {isSticker(species.id) && '静态贴纸 · '}{species.tagline}
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary w-full py-1.5 text-[12px]"
                aria-label={`召唤${species.name}`}
                disabled={rosterFull}
                onClick={() => addPet(species.id)}
              >
                <Plus size={13} />
                <span>{rosterFull ? '已满 8 只' : '召唤'}</span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
