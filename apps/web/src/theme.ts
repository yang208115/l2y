import { useCallback, useEffect, useState } from 'react';
import { queueUiPreferencesPatch } from './app/ui-preferences-sync.js';

export type ColorScheme = 'light' | 'dark';
export const DEFAULT_COLOR_SCHEME: ColorScheme = 'light';

const STORAGE_KEY = 'l2y.color-scheme';
const schemeListeners = new Set<(scheme: ColorScheme) => void>();

function readStoredScheme(): ColorScheme {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function writeStoredScheme(next: ColorScheme): void {
  try {
    if (next === 'light') {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, 'dark');
    }
  } catch {
    // Ignore storage errors when site data is blocked.
  }
}

function syncMeta(scheme: ColorScheme): void {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute('content', scheme);
  }
  document.documentElement.classList.toggle('dark', scheme === 'dark');
}

export function readRawStoredColorScheme(): ColorScheme | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : undefined;
  } catch {
    return undefined;
  }
}

export function hydrateColorScheme(next: ColorScheme): void {
  writeStoredScheme(next);
  syncMeta(next);
  for (const listener of schemeListeners) {
    listener(next);
  }
}

function applyScheme(next: ColorScheme): void {
  writeStoredScheme(next);
  syncMeta(next);
  queueUiPreferencesPatch({ colorScheme: next });
  for (const listener of schemeListeners) {
    listener(next);
  }
}

/**
 * Manages the document's warm rice-white default theme and optional dark espresso toggle,
 * synchronizing changes across all components in the current tab and across storage events.
 */
export function useColorScheme(): {
  dark: boolean;
  override: ColorScheme;
  setScheme: (next: ColorScheme) => void;
  toggle: () => void;
} {
  const [scheme, setSchemeState] = useState<ColorScheme>(readStoredScheme);

  useEffect(() => {
    syncMeta(scheme);
  }, [scheme]);

  useEffect(() => {
    const onSync = (next: ColorScheme) => {
      setSchemeState(next);
    };
    schemeListeners.add(onSync);

    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        const next = readStoredScheme();
        syncMeta(next);
        for (const listener of schemeListeners) {
          listener(next);
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      schemeListeners.delete(onSync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setScheme = useCallback((next: ColorScheme) => {
    applyScheme(next);
  }, []);

  const toggle = useCallback(() => {
    const current = readStoredScheme();
    applyScheme(current === 'dark' ? 'light' : 'dark');
  }, []);

  return { dark: scheme === 'dark', override: scheme, setScheme, toggle };
}
