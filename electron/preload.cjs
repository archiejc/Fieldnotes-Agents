'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const VALID_THEME_MODES = new Set(['light', 'dark', 'system']);
const UPDATER_STATE_CHANGED_CHANNEL = 'fieldnotes:updater:state-changed';

function readLiveThemeModeSync() {
  try {
    const mode = ipcRenderer.sendSync('fieldnotes:get-theme-mode-sync');
    return VALID_THEME_MODES.has(mode) ? mode : undefined;
  } catch {
    return undefined;
  }
}

const updater = Object.freeze({
  getState: () => ipcRenderer.invoke('fieldnotes:updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('fieldnotes:updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('fieldnotes:updater:download'),
  quitAndInstall: () => ipcRenderer.invoke('fieldnotes:updater:quit-and-install'),
  dismissVersion: (version) => {
    if (version !== null && typeof version !== 'string') {
      return Promise.reject(new Error('Invalid dismissed version argument.'));
    }
    return ipcRenderer.invoke('fieldnotes:updater:dismiss-version', version);
  },
  openReleasePage: (url) => {
    if (url !== undefined && url !== null && typeof url !== 'string') {
      return Promise.reject(new Error('Invalid release page URL argument.'));
    }
    return ipcRenderer.invoke('fieldnotes:updater:open-release-page', url);
  },
  onStateChange: (listener) => {
    if (typeof listener !== 'function') {
      throw new TypeError('Updater state change listener must be a function.');
    }
    if (typeof ipcRenderer.on !== 'function') {
      return () => {};
    }
    let active = true;
    const wrapped = (_event, state) => {
      listener(state);
    };
    ipcRenderer.on(UPDATER_STATE_CHANGED_CHANNEL, wrapped);
    return () => {
      if (!active) return;
      active = false;
      if (typeof ipcRenderer.removeListener === 'function') {
        ipcRenderer.removeListener(UPDATER_STATE_CHANGED_CHANNEL, wrapped);
      }
    };
  },
});

const projectFolder = Object.freeze({
  selectDirectory: (options) => {
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        return Promise.reject(new Error('Invalid selectDirectory options.'));
      }
      if (options.defaultPath !== undefined && (typeof options.defaultPath !== 'string' || options.defaultPath.includes('\0'))) {
        return Promise.reject(new Error('Invalid defaultPath argument.'));
      }
      if (options.title !== undefined && (typeof options.title !== 'string' || options.title.includes('\0'))) {
        return Promise.reject(new Error('Invalid title argument.'));
      }
    }
    return ipcRenderer.invoke('fieldnotes:project-folder:select-directory', options ?? {});
  },
  openDirectory: (dirPath) => {
    if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) {
      return Promise.reject(new Error('Invalid directory path argument.'));
    }
    return ipcRenderer.invoke('fieldnotes:project-folder:open-directory', dirPath);
  },
});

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
    updater,
    projectFolder,
  }),
);
