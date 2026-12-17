'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const VALID_THEME_MODES = new Set(['light', 'dark', 'system']);

function readLiveThemeModeSync() {
  try {
    const mode = ipcRenderer.sendSync('fieldnotes:get-theme-mode-sync');
    return VALID_THEME_MODES.has(mode) ? mode : undefined;
  } catch {
    return undefined;
  }
}

contextBridge.exposeInMainWorld(
  'fieldnotesDesktop',
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
    initialThemeMode: readLiveThemeModeSync(),
    getThemeModeSync: readLiveThemeModeSync,
    setThemeSource: (mode) => {
      if (!VALID_THEME_MODES.has(mode)) {
        return Promise.reject(new Error(`Invalid theme mode: ${String(mode)}`));
      }
      return ipcRenderer.invoke('fieldnotes:set-theme-source', mode);
    },
  }),
);
