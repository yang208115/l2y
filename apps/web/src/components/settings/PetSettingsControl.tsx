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
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch"
              aria-label="开启网页像素伙伴"
              checked={settings.enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span className="text-[13px] font-medium text-[var(--ink-primary)]">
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
          <button type="button" className="settings-reset-btn" onClick={resetDefaults}>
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
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch"
              aria-label="开启网页像素伙伴"
              checked={settings.enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span className="text-[13px] font-medium text-[var(--ink-primary)]">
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
          <button type="button" className="settings-reset-btn" onClick={resetDefaults}>
            <RotateCcw size={12} />
            <span>恢复默认</span>
          </button>
        )}
      </div>

      {/* Size & behavior preferences */}
      <div className="pet-prefs-bar">
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-[var(--ink-muted)]">体型</span>
          <div className="pet-size-pills" role="group" aria-label="伙伴体型">
            {SIZE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="pet-size-pill"
                aria-pressed={settings.size === opt.value}
                onClick={() => setSize(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <label className="pet-pref-check">
          <input
            type="checkbox"
            checked={settings.reactToSession}
            onChange={(e) => updateOptions({ reactToSession: e.target.checked })}
          />
          <span>联动 AI 状态</span>
        </label>

        <label className="pet-pref-check">
          <input
            type="checkbox"
            checked={settings.showBubbles}
            onChange={(e) => updateOptions({ showBubbles: e.target.checked })}
          />
          <span>显示对话气泡</span>
        </label>

        <label className="pet-pref-check">
          <input
            type="checkbox"
            checked={settings.followCursor}
            onChange={(e) => updateOptions({ followCursor: e.target.checked })}
          />
          <span>好奇追随鼠标</span>
        </label>

        <label className="pet-pref-check">
          <input
            type="checkbox"
            checked={settings.showVortexOrb}
            onChange={(e) => updateOptions({ showVortexOrb: e.target.checked })}
          />
          <span>引力崩飞球</span>
        </label>
      </div>

      {/* Active roster */}
      <div className="pet-roster-box">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-semibold text-[var(--ink-secondary)]">
            已召唤的伙伴 ({settings.activePets.length}/{MAX_ACTIVE_PETS})
          </span>
          <span className="text-[11.5px] text-[var(--ink-muted)]">
            点击互动 · 拖拽移动 · 双击丢球 · 右键菜单
          </span>
        </div>
        {settings.activePets.length === 0 ? (
          <div className="py-2 text-[12px] text-[var(--ink-muted)]">
            当前没有上场伙伴，在下方图鉴点击「召唤」即可放出小宠~
          </div>
        ) : (
          <div className="pet-roster-list">
            {settings.activePets.map((pet) => {
              const custom = customTemplateMap.get(pet.speciesId);
              return (
                <div key={pet.id} className="pet-roster-chip">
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
                  <span className="max-w-[112px] truncate text-[12px] font-medium text-[var(--ink-primary)]">
                    {pet.name}
                  </span>
                  <button
                    type="button"
                    className="pet-roster-remove"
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
        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--ink-primary)]">
          <Sparkles size={14} className="text-[var(--accent-ink)]" />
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
        <form className="pet-upload-panel" onSubmit={handleSaveCustomTemplate}>
          <div className="flex flex-wrap items-start gap-3">
            <div className="pet-upload-preview">
              {uploadPreviewUrl ? (
                <img
                  src={uploadPreviewUrl}
                  alt="自定义伙伴预览"
                  className="pet-custom-img"
                  style={{ width: 52, height: 52 }}
                />
              ) : (
                <Upload size={18} className="text-[var(--ink-muted)]" />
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
                <span className="text-[11.5px] text-[var(--ink-muted)]">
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
      <div className="pet-gallery-grid">
        {settings.customTemplates.map((tpl) => {
          const count = settings.activePets.filter((p) => p.speciesId === tpl.id).length;
          return (
            <div
              key={tpl.id}
              className="pet-gallery-card"
              data-summoned={count > 0 ? 'true' : undefined}
            >
              <div className="pet-gallery-stage">
                <img
                  src={tpl.imageDataUrl}
                  alt=""
                  className="pet-custom-img"
                  style={{ width: 52, height: 52 }}
                />
                {count > 0 && <span className="pet-gallery-badge">×{count}</span>}
                <button
                  type="button"
                  className="pet-gallery-delete"
                  title={`删除自定义模板 ${tpl.name}`}
                  aria-label={`删除 ${tpl.name}`}
                  onClick={() => removeCustomTemplate(tpl.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="pet-gallery-meta">
                <div className="pet-gallery-name">{tpl.name}</div>
                <p className="pet-gallery-tagline">{tpl.tagline}</p>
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
              className="pet-gallery-card"
              data-summoned={count > 0 ? 'true' : undefined}
            >
              <div className="pet-gallery-stage">
                <PixelSpriteCanvas
                  speciesId={species.id}
                  pose="idle"
                  size={Math.max(52, SPRITE_DEFINITIONS[species.id].size)}
                />
                {count > 0 && <span className="pet-gallery-badge">×{count}</span>}
              </div>
              <div className="pet-gallery-meta">
                <div className="pet-gallery-name">{species.name}</div>
                <p className="pet-gallery-tagline">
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
