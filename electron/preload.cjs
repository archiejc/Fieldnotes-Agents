'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const VALID_THEME_MODES = new Set(['light', 'dark', 'system']);
const THEME_MODE_ARG_PREFIX = '--fieldnotes-theme-mode=';

function parseInitialThemeMode(argv) {
  if (!Array.isArray(argv)) return undefined;
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.startsWith(THEME_MODE_ARG_PREFIX)) {
      const raw = arg.slice(THEME_MODE_ARG_PREFIX.length);
      if (VALID_THEME_MODES.has(raw)) {
        return raw;
      }
    }
  }
  return undefined;
}

const initialThemeMode = parseInitialThemeMode(process.argv);

contextBridge.exposeInMainWorld(
  'fieldnotesDesktop',
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
    initialThemeMode,
    setThemeSource: (mode) => {
      if (!VALID_THEME_MODES.has(mode)) {
        return Promise.reject(new Error(`Invalid theme mode: ${String(mode)}`));
      }
      return ipcRenderer.invoke('fieldnotes:set-theme-source', mode);
    },
  }),
);
