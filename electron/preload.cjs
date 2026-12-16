'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const VALID_THEME_MODES = new Set(['light', 'dark', 'system']);

contextBridge.exposeInMainWorld(
  'fieldnotesDesktop',
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
    setThemeSource: (mode) => {
      if (!VALID_THEME_MODES.has(mode)) {
        return Promise.reject(new Error(`Invalid theme mode: ${String(mode)}`));
      }
      return ipcRenderer.invoke('fieldnotes:set-theme-source', mode);
    },
  }),
);
