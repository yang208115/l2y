import { useCallback, useEffect, useState } from 'react';
import type { AgentKind } from '@l2y/shared';
import { queueUiPreferencesPatch } from '../app/ui-preferences-sync.js';
import { BUILTIN_SPECIES_MAP, isBuiltinSpeciesId } from './sprites.js';

export type PetSize = 'sm' | 'md' | 'lg' | 'xl';

export interface CustomPetTemplate {
  id: string;
  name: string;
  tagline: string;
  imageDataUrl: string;
  createdAt: number;
}

export interface PetInstanceConfig {
  id: string;
  speciesId: string;
  name: string;
  linkedAgent?: AgentKind;
}

export interface PetsSettings {
  enabled: boolean;
  paused: boolean;
  size: PetSize;
  showBubbles: boolean;
  reactToSession: boolean;
  followCursor: boolean;
  showVortexOrb: boolean;
  activePets: PetInstanceConfig[];
  customTemplates: CustomPetTemplate[];
}

export type PetSessionMood =
  | 'idle'
  | 'working'
  | 'waiting_approval'
  | 'question'
  | 'celebrate'
  | 'error';

export interface PetSessionSignal {
  mood: PetSessionMood;
  agent?: AgentKind;
  label?: string;
  approvalCount: number;
  eventId: number;
}

export type PetCommand =
  | { type: 'throw_ball'; originX?: number; originY?: number }
  | { type: 'nap_all' }
  | { type: 'wake_all' };

export const PETS_STORAGE_KEY = 'l2y.pets.v1';
export const MAX_ACTIVE_PETS = 8;
export const MAX_CUSTOM_TEMPLATES = 6;
export const PET_SIZE_PX: Record<PetSize, number> = {
  sm: 44,
  md: 56,
  lg: 68,
  xl: 128,
};

export const DEFAULT_PETS_SETTINGS: PetsSettings = {
  enabled: true,
  paused: false,
  size: 'md',
  showBubbles: true,
  reactToSession: true,
  followCursor: true,
  showVortexOrb: true,
  activePets: [
    {
      id: 'starter-shiori',
      speciesId: 'shiori',
      name: '栞',
    },
    {
      id: 'starter-ema',
      speciesId: 'ema',
      name: '樱羽艾玛',
    },
  ],
  customTemplates: [],
};

const settingsListeners = new Set<(next: PetsSettings) => void>();
const commandListeners = new Set<(cmd: PetCommand) => void>();
let cachedSettings: PetsSettings | undefined;

function cloneDefaultSettings(): PetsSettings {
  return {
    ...DEFAULT_PETS_SETTINGS,
    activePets: DEFAULT_PETS_SETTINGS.activePets.map((p) => ({ ...p })),
    customTemplates: [],
  };
}

function isAgentKind(value: unknown): value is AgentKind {
  return value === 'personal' || value === 'codex' || value === 'agy';
}

function isPetSize(value: unknown): value is PetSize {
  return typeof value === 'string' && Object.hasOwn(PET_SIZE_PX, value);
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function sanitizeCustomTemplates(raw: unknown): CustomPetTemplate[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomPetTemplate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 24) : '';
    const imageDataUrl =
      typeof obj.imageDataUrl === 'string' && obj.imageDataUrl.startsWith('data:image/')
        ? obj.imageDataUrl
        : '';
    if (!id || !name || !imageDataUrl || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      tagline:
        typeof obj.tagline === 'string' && obj.tagline.trim()
          ? obj.tagline.trim().slice(0, 60)
          : '自定义像素伙伴',
      imageDataUrl,
      createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now(),
    });
    if (out.length >= MAX_CUSTOM_TEMPLATES) break;
  }
  return out;
}

function sanitizeActivePets(
  raw: unknown,
  customTemplates: ReadonlyArray<CustomPetTemplate>,
): PetInstanceConfig[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_PETS_SETTINGS.activePets.map((p) => ({ ...p }));
  }
  const customIds = new Set(customTemplates.map((t) => t.id));
  const out: PetInstanceConfig[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const speciesId = typeof obj.speciesId === 'string' ? obj.speciesId : '';
    if (!isBuiltinSpeciesId(speciesId) && !customIds.has(speciesId)) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim() && !seenIds.has(obj.id.trim())
        ? obj.id.trim()
        : makeId('pet');
    seenIds.add(id);
    const fallbackName = isBuiltinSpeciesId(speciesId)
      ? BUILTIN_SPECIES_MAP[speciesId].name
      : (customTemplates.find((t) => t.id === speciesId)?.name ?? '伙伴');
    const name =
      typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 24) : fallbackName;
    const linkedAgent = isAgentKind(obj.linkedAgent)
      ? obj.linkedAgent
      : isBuiltinSpeciesId(speciesId)
        ? BUILTIN_SPECIES_MAP[speciesId].defaultAgent
        : undefined;
    out.push({ id, speciesId, name, linkedAgent });
    if (out.length >= MAX_ACTIVE_PETS) break;
  }
  // If a previously saved roster only referenced removed legacy mascots, restore starter characters.
  if (raw.length > 0 && out.length === 0) {
    return DEFAULT_PETS_SETTINGS.activePets.map((p) => ({ ...p }));
  }
  return out;
}

function sanitizePetsSettingsObject(parsed: unknown): PetsSettings {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return cloneDefaultSettings();
  }
  const obj = parsed as Record<string, unknown>;
  const customTemplates = sanitizeCustomTemplates(obj.customTemplates);
  const activePets = sanitizeActivePets(obj.activePets, customTemplates);
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PETS_SETTINGS.enabled,
    paused: typeof obj.paused === 'boolean' ? obj.paused : DEFAULT_PETS_SETTINGS.paused,
    size: isPetSize(obj.size) ? obj.size : DEFAULT_PETS_SETTINGS.size,
    showBubbles:
      typeof obj.showBubbles === 'boolean' ? obj.showBubbles : DEFAULT_PETS_SETTINGS.showBubbles,
    reactToSession:
      typeof obj.reactToSession === 'boolean'
        ? obj.reactToSession
        : DEFAULT_PETS_SETTINGS.reactToSession,
    followCursor:
      typeof obj.followCursor === 'boolean'
        ? obj.followCursor
        : DEFAULT_PETS_SETTINGS.followCursor,
    showVortexOrb:
      typeof obj.showVortexOrb === 'boolean'
        ? obj.showVortexOrb
        : DEFAULT_PETS_SETTINGS.showVortexOrb,
    activePets,
    customTemplates,
  };
}

export function readRawStoredPetsSettings(): PetsSettings | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(PETS_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    return sanitizePetsSettingsObject(parsed);
  } catch {
    return null;
  }
}

export function readStoredPetsSettings(): PetsSettings {
  if (cachedSettings !== undefined) return cachedSettings;
  if (typeof window === 'undefined') return cloneDefaultSettings();
  const fromStorage = readRawStoredPetsSettings();
  cachedSettings = fromStorage ?? cloneDefaultSettings();
  return cachedSettings;
}

export function hydratePetsSettings(raw: unknown): void {
  const next = sanitizePetsSettingsObject(raw);
  cachedSettings = next;
  writeStoredPetsSettings(next);
  broadcastPetsSettings(next);
}

export function writeStoredPetsSettings(
  next: PetsSettings,
): { ok: boolean; error?: string } {
  try {
    localStorage.setItem(PETS_STORAGE_KEY, JSON.stringify(next));
    return { ok: true };
  } catch (err) {
    const msg =
      err instanceof DOMException && err.name === 'QuotaExceededError'
        ? '浏览器本地存储空间已满，无法保存更多自定义图片'
        : '无法写入浏览器本地存储';
    return { ok: false, error: msg };
  }
}

function broadcastPetsSettings(next: PetsSettings): void {
  for (const listener of settingsListeners) {
    listener(next);
  }
}

export function isPetsSettingsDefault(settings: PetsSettings): boolean {
  if (
    settings.enabled !== DEFAULT_PETS_SETTINGS.enabled ||
    settings.paused !== DEFAULT_PETS_SETTINGS.paused ||
    settings.size !== DEFAULT_PETS_SETTINGS.size ||
    settings.showBubbles !== DEFAULT_PETS_SETTINGS.showBubbles ||
    settings.reactToSession !== DEFAULT_PETS_SETTINGS.reactToSession ||
    settings.followCursor !== DEFAULT_PETS_SETTINGS.followCursor ||
    settings.showVortexOrb !== DEFAULT_PETS_SETTINGS.showVortexOrb ||
    settings.customTemplates.length > 0 ||
    settings.activePets.length !== DEFAULT_PETS_SETTINGS.activePets.length
  ) {
    return false;
  }
  return settings.activePets.every((pet, idx) => {
    const def = DEFAULT_PETS_SETTINGS.activePets[idx];
    return pet.id === def.id && pet.speciesId === def.speciesId && pet.name === def.name;
  });
}

export function subscribePetCommands(listener: (cmd: PetCommand) => void): () => void {
  commandListeners.add(listener);
  return () => {
    commandListeners.delete(listener);
  };
}

export function dispatchPetCommand(cmd: PetCommand): void {
  for (const listener of commandListeners) {
    listener(cmd);
  }
}

/**
 * Manages persisted pixel pet roster, display preferences, and custom uploaded companions
 * synchronized across all components and browser tabs.
 */
export function usePetsSettings() {
  const [settings, setSettingsState] = useState<PetsSettings>(readStoredPetsSettings);
  const [lastStorageError, setLastStorageError] = useState('');

  useEffect(() => {
    const onSync = (next: PetsSettings) => {
      setSettingsState(next);
    };
    settingsListeners.add(onSync);

    const onStorage = (event: StorageEvent) => {
      if (event.key === PETS_STORAGE_KEY || event.key === null) {
        cachedSettings = undefined;
        const next = readStoredPetsSettings();
        broadcastPetsSettings(next);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      settingsListeners.delete(onSync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const commit = useCallback((updater: (prev: PetsSettings) => PetsSettings): boolean => {
    const prev = readStoredPetsSettings();
    const next = updater(prev);
    cachedSettings = next;
    writeStoredPetsSettings(next);
    queueUiPreferencesPatch({ pets: next });
    setLastStorageError('');
    broadcastPetsSettings(next);
    return true;
  }, []);

  const clearStorageError = useCallback(() => setLastStorageError(''), []);

  const setEnabled = useCallback(
    (enabled: boolean) => {
      commit((prev) => ({
        ...prev,
        enabled,
        activePets:
          enabled && prev.activePets.length === 0
            ? DEFAULT_PETS_SETTINGS.activePets.map((p) => ({ ...p }))
            : prev.activePets,
      }));
    },
    [commit],
  );

  const toggleEnabled = useCallback(() => {
    const current = readStoredPetsSettings();
    setEnabled(!current.enabled);
  }, [setEnabled]);

  const setPaused = useCallback(
    (paused: boolean) => {
      commit((prev) => ({ ...prev, paused }));
    },
    [commit],
  );

  const togglePaused = useCallback(() => {
    commit((prev) => ({ ...prev, paused: !prev.paused }));
  }, [commit]);

  const setSize = useCallback(
    (size: PetSize) => {
      commit((prev) => ({ ...prev, size }));
    },
    [commit],
  );

  const updateOptions = useCallback(
    (
      patch: Partial<
        Pick<PetsSettings, 'showBubbles' | 'reactToSession' | 'followCursor' | 'showVortexOrb'>
      >,
    ) => {
      commit((prev) => ({ ...prev, ...patch }));
    },
    [commit],
  );

  const addPet = useCallback(
    (speciesId: string, customName?: string): boolean => {
      return commit((prev) => {
        if (prev.activePets.length >= MAX_ACTIVE_PETS) return prev;
        const builtin = isBuiltinSpeciesId(speciesId) ? BUILTIN_SPECIES_MAP[speciesId] : undefined;
        const custom = prev.customTemplates.find((t) => t.id === speciesId);
        if (!builtin && !custom) return prev;
        const baseName = customName?.trim() || builtin?.name || custom?.name || '像素伙伴';
        const existingCount = prev.activePets.filter((p) => p.speciesId === speciesId).length;
        const name = existingCount > 0 ? `${baseName} #${existingCount + 1}` : baseName;
        return {
          ...prev,
          enabled: true,
          activePets: [
            ...prev.activePets,
            {
              id: makeId('pet'),
              speciesId,
              name,
              linkedAgent: builtin?.defaultAgent,
            },
          ],
        };
      });
    },
    [commit],
  );

  const removePet = useCallback(
    (petId: string) => {
      commit((prev) => ({
        ...prev,
        activePets: prev.activePets.filter((p) => p.id !== petId),
      }));
    },
    [commit],
  );

  const addCustomTemplate = useCallback(
    (input: { name: string; tagline: string; imageDataUrl: string; summonImmediately?: boolean }): CustomPetTemplate | null => {
      const template: CustomPetTemplate = {
        id: makeId('custom'),
        name: input.name.trim().slice(0, 24) || '自定义伙伴',
        tagline: input.tagline.trim().slice(0, 60) || '我的专属像素小伙伴',
        imageDataUrl: input.imageDataUrl,
        createdAt: Date.now(),
      };
      const ok = commit((prev) => {
        const nextTemplates = [template, ...prev.customTemplates].slice(0, MAX_CUSTOM_TEMPLATES);
        const shouldSummon =
          input.summonImmediately !== false && prev.activePets.length < MAX_ACTIVE_PETS;
        const nextActive = shouldSummon
          ? [
              ...prev.activePets,
              {
                id: makeId('pet'),
                speciesId: template.id,
                name: template.name,
              },
            ]
          : prev.activePets;
        return {
          ...prev,
          enabled: shouldSummon ? true : prev.enabled,
          customTemplates: nextTemplates,
          activePets: nextActive,
        };
      });
      return ok ? template : null;
    },
    [commit],
  );

  const removeCustomTemplate = useCallback(
    (templateId: string) => {
      commit((prev) => ({
        ...prev,
        customTemplates: prev.customTemplates.filter((t) => t.id !== templateId),
        activePets: prev.activePets.filter((p) => p.speciesId !== templateId),
      }));
    },
    [commit],
  );

  const resetDefaults = useCallback(() => {
    commit(() => cloneDefaultSettings());
  }, [commit]);

  return {
    settings,
    lastStorageError,
    clearStorageError,
    setEnabled,
    toggleEnabled,
    setPaused,
    togglePaused,
    setSize,
    updateOptions,
    addPet,
    removePet,
    addCustomTemplate,
    removeCustomTemplate,
    resetDefaults,
  };
}

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/webp', 'image/gif', 'image/jpeg']);
const MAX_IMAGE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIRECT_GIF_BYTES = 260_000;
const CUSTOM_SPRITE_TARGET_PX = 96;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取图片文件'));
      }
    };
    reader.onerror = () => reject(new Error('读取图片文件失败'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片格式无效或已损坏'));
    img.src = src;
  });
}

/**
 * Validates and normalizes an uploaded custom companion image into a compact Data URL.
 * Small animated GIFs are preserved directly; static images are normalized into a 96x96 PNG.
 */
export async function processCustomPetImage(file: File): Promise<string> {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('仅支持 PNG、WebP、GIF 或 JPEG 图片');
  }
  if (file.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error('图片体积不能超过 5 MB');
  }

  if (file.type === 'image/gif' && file.size <= MAX_DIRECT_GIF_BYTES) {
    return readFileAsDataUrl(file);
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error('未能识别图片尺寸');
    }

    const canvas = document.createElement('canvas');
    canvas.width = CUSTOM_SPRITE_TARGET_PX;
    canvas.height = CUSTOM_SPRITE_TARGET_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器不支持 Canvas 2D 图像处理');
    }

    const scale = Math.min(CUSTOM_SPRITE_TARGET_PX / width, CUSTOM_SPRITE_TARGET_PX / height);
    const drawW = Math.max(1, Math.round(width * scale));
    const drawH = Math.max(1, Math.round(height * scale));
    const dx = Math.floor((CUSTOM_SPRITE_TARGET_PX - drawW) / 2);
    const dy = CUSTOM_SPRITE_TARGET_PX - drawH;

    // Preserve sharp pixel edges when scaling up small pixel art; smooth downscaling photos/art.
    ctx.imageSmoothingEnabled = width > CUSTOM_SPRITE_TARGET_PX || height > CUSTOM_SPRITE_TARGET_PX;
    ctx.clearRect(0, 0, CUSTOM_SPRITE_TARGET_PX, CUSTOM_SPRITE_TARGET_PX);
    ctx.drawImage(img, dx, dy, drawW, drawH);

    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
