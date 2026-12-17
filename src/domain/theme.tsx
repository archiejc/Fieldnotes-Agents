import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'fieldnotes.themeMode';
export const DEFAULT_THEME_MODE: ThemeMode = 'system';

export interface DesktopThemeBridge {
  isDesktop?: boolean;
  platform?: string;
  initialThemeMode?: ThemeMode;
  getThemeModeSync?: () => ThemeMode | undefined;
  setThemeSource?: (mode: ThemeMode) => Promise<unknown> | unknown;
}

declare global {
  interface Window {
    fieldnotesDesktop?: DesktopThemeBridge;
  }
}

export interface ThemeContextValue {
  mode: ThemeMode;
  resolvedTheme: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
}

const DEFAULT_THEME_CONTEXT: ThemeContextValue = {
  mode: 'system',
  resolvedTheme: 'light',
  setMode: () => {},
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function normalizeThemeMode(raw: unknown): ThemeMode {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return raw;
  }
  return DEFAULT_THEME_MODE;
}

export function isValidThemeMode(raw: unknown): raw is ThemeMode {
  return raw === 'light' || raw === 'dark' || raw === 'system';
}

export function readDesktopInitialThemeMode(
  bridge?: DesktopThemeBridge | null,
): ThemeMode | null {
  const target =
    bridge !== undefined
      ? bridge
      : typeof window !== 'undefined'
        ? window.fieldnotesDesktop
        : null;
  if (!target) return null;
  if (typeof target.getThemeModeSync === 'function') {
    try {
      const liveMode = target.getThemeModeSync();
      if (isValidThemeMode(liveMode)) {
        return liveMode;
      }
    } catch {
      // Fall back to initialThemeMode when live sync IPC fails
    }
  }
  return isValidThemeMode(target.initialThemeMode)
    ? target.initialThemeMode
    : null;
}

export function readStoredThemeMode(
  storage?: (Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'setItem'>>) | null,
  bridge?: DesktopThemeBridge | null,
): ThemeMode {
  const desktopInitial = readDesktopInitialThemeMode(bridge);
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (desktopInitial) {
    if (target && typeof target.setItem === 'function') {
      try {
        target.setItem(THEME_STORAGE_KEY, desktopInitial);
      } catch {
        // Ignore restricted storage environments (private mode / sandboxed frames)
      }
    }
    return desktopInitial;
  }
  if (!target) return DEFAULT_THEME_MODE;
  try {
    return normalizeThemeMode(target.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME_MODE;
  }
}

export function writeStoredThemeMode(
  mode: ThemeMode,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!target) return;
  try {
    target.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted storage environments (private mode / sandboxed frames)
  }
}

export function getSystemPrefersDark(
  win?: { matchMedia?: (query: string) => { matches: boolean } } | null,
): boolean {
  const target =
    win !== undefined
      ? win
      : typeof window !== 'undefined'
        ? window
        : null;
  if (!target?.matchMedia) return false;
  try {
    return Boolean(target.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}

export function resolveTheme(
  mode: ThemeMode,
  systemDark: boolean,
): ResolvedTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return systemDark ? 'dark' : 'light';
}

export function applyThemeToDocument(
  mode: ThemeMode,
  resolved: ResolvedTheme,
  doc?: Document | null,
): void {
  const target =
    doc !== undefined
      ? doc
      : typeof document !== 'undefined'
        ? document
        : null;
  if (!target?.documentElement) return;
  const root = target.documentElement;
  root.setAttribute('data-theme', resolved);
  root.setAttribute('data-theme-mode', mode);
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
  const themeMeta = target.querySelector?.('meta[name="theme-color"]');
  themeMeta?.setAttribute('content', resolved === 'dark' ? '#0f1115' : '#ffffff');
}

export function syncDesktopThemeSource(
  mode: ThemeMode,
  bridge?: DesktopThemeBridge | null,
): void {
  const target =
    bridge !== undefined
      ? bridge
      : typeof window !== 'undefined'
        ? window.fieldnotesDesktop
        : null;
  if (!target?.setThemeSource) return;
  try {
    const res = target.setThemeSource(mode);
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      void (res as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Ignore preload bridge failures in non-Electron environments
  }
}

export function ThemeProvider({
  children,
  initialMode,
  initialSystemDark,
}: {
  children: React.ReactNode;
  initialMode?: ThemeMode;
  initialSystemDark?: boolean;
}) {
  const [mode, setModeState] = useState<ThemeMode>(() =>
    initialMode !== undefined ? normalizeThemeMode(initialMode) : readStoredThemeMode(),
  );
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    initialSystemDark !== undefined ? initialSystemDark : getSystemPrefersDark(),
  );

  const resolvedTheme = resolveTheme(mode, systemDark);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setSystemDark(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        setModeState(normalizeThemeMode(event.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    applyThemeToDocument(mode, resolvedTheme);
  }, [mode, resolvedTheme]);

  useEffect(() => {
    syncDesktopThemeSource(mode);
  }, [mode]);

  const setMode = useCallback((nextMode: ThemeMode) => {
    const normalized = normalizeThemeMode(nextMode);
    setModeState(normalized);
    writeStoredThemeMode(normalized);
    syncDesktopThemeSource(normalized);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      mode,
      resolvedTheme,
      setMode,
    }),
    [mode, resolvedTheme, setMode],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  return ctx ?? DEFAULT_THEME_CONTEXT;
}
