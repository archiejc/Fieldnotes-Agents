'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, shell } = require('electron');
const {
  buildSecureWebPreferences,
  evaluateDesktopNavigation,
} = require('./securityPolicy.cjs');
const { resolveMainWindowIconPath } = require('./windowIcon.cjs');

const LIGHT_WINDOW_BG = '#FFFFFF';
const DARK_WINDOW_BG = '#0F1115';
const VALID_THEME_SOURCES = new Set(['light', 'dark', 'system']);

let mainWindow = null;
let backendController = null;
let isShuttingDown = false;

function resolveWindowBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? DARK_WINDOW_BG : LIGHT_WINDOW_BG;
}

function applyMainWindowBackground() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(resolveWindowBackgroundColor());
  }
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function createGoogleDriveSecretProtector() {
  try {
    if (
      !safeStorage ||
      typeof safeStorage.isEncryptionAvailable !== 'function' ||
      !safeStorage.isEncryptionAvailable()
    ) {
      return undefined;
    }
    return {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (plaintext) => safeStorage.encryptString(String(plaintext)),
      decryptString: (payload) => {
        const buf = Buffer.isBuffer(payload)
          ? payload
          : Buffer.from(String(payload), 'base64');
        return safeStorage.decryptString(buf);
      },
    };
  } catch {
    return undefined;
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    focusMainWindow();
  });
}

const guardedWebContents = new WeakSet();

function getPreloadPath() {
  return path.join(__dirname, 'preload.cjs');
}

function attachWebContentsNavigationGuards(contents) {
  if (!contents || guardedWebContents.has(contents)) {
    return;
  }
  guardedWebContents.add(contents);

  const getAllowedOrigin = () =>
    backendController ? backendController.getOrigin() : '';

  const handleNavigationDecision = (targetUrl, preventDefault) => {
    const decision = evaluateDesktopNavigation(targetUrl, getAllowedOrigin());
    if (decision.action === 'allow') {
      return;
    }
    preventDefault();
    if (decision.action === 'open_external' && decision.normalizedUrl) {
      void shell.openExternal(decision.normalizedUrl).catch(() => undefined);
    }
  };

  contents.on('will-navigate', (event, url) => {
    handleNavigationDecision(url, () => event.preventDefault());
  });

  contents.on('will-redirect', (event, url) => {
    handleNavigationDecision(url, () => event.preventDefault());
  });

  contents.setWindowOpenHandler(({ url }) => {
    const decision = evaluateDesktopNavigation(url, getAllowedOrigin());
    if (decision.action === 'allow') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: buildSecureWebPreferences(getPreloadPath()),
        },
      };
    }
    if (decision.action === 'open_external' && decision.normalizedUrl) {
      void shell.openExternal(decision.normalizedUrl).catch(() => undefined);
    }
    return { action: 'deny' };
  });

  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

function createMainWindow(startUrl) {
  const preloadPath = getPreloadPath();
  const iconPath = resolveMainWindowIconPath();
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    title: 'FieldNotes',
    backgroundColor: resolveWindowBackgroundColor(),
    ...(iconPath ? { icon: iconPath } : {}),
    show: true,
    webPreferences: buildSecureWebPreferences(preloadPath),
  });

  attachWebContentsNavigationGuards(win.webContents);
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(startUrl);
  return win;
}

function resolveDesktopRuntimeModulePath() {
  const appRoot = app.getAppPath();
  const unpackedCandidate = path.join(
    appRoot.replace(/([^/\\]+\.asar)([/\\]|$)/i, '$1.unpacked$2'),
    'dist-cli',
    'desktop-runtime.mjs',
  );
  // Load from app.asar so Node resolves external dependencies inside app.asar/node_modules;
  // fall back to unpacked if running outside ASAR.
  const asarCandidate = path.join(appRoot, 'dist-cli', 'desktop-runtime.mjs');
  if (fs.existsSync(asarCandidate)) {
    return asarCandidate;
  }
  return unpackedCandidate;
}

async function bootDesktopApp() {
  process.env.FIELDNOTES_APP_ROOT =
    process.env.FIELDNOTES_APP_ROOT || app.getAppPath();
  process.env.FIELDNOTES_ELECTRON_EXEC_PATH = process.execPath;
  if (app.isPackaged) {
    process.env.FIELDNOTES_DESKTOP_PACKAGED = '1';
  }
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';

  const runtimeModulePath = resolveDesktopRuntimeModulePath();
  const runtimeMod = await import(pathToFileURL(runtimeModulePath).href);

  backendController = await runtimeMod.createDesktopBackendController({
    onOriginChanged: (newOrigin) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.loadURL(newOrigin);
      }
    },
    onOAuthFocusMainWindow: focusMainWindow,
    googleDriveSecretProtector: createGoogleDriveSecretProtector(),
  });

  mainWindow = createMainWindow(backendController.getOrigin());
}

if (gotLock) {
  app.on('web-contents-created', (_event, contents) => {
    attachWebContentsNavigationGuards(contents);
  });

  ipcMain.handle('fieldnotes:set-theme-source', (_event, mode) => {
    const nextSource = VALID_THEME_SOURCES.has(mode) ? mode : 'system';
    nativeTheme.themeSource = nextSource;
    applyMainWindowBackground();
    return {
      themeSource: nativeTheme.themeSource,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    };
  });

  nativeTheme.on('updated', () => {
    applyMainWindowBackground();
  });

  app.whenReady().then(async () => {
    try {
      await bootDesktopApp();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[fieldnotes-desktop] Startup failed: ${msg}\n`);
      dialog.showErrorBox('FieldNotes Startup Failed', msg);
      app.quit();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && backendController) {
      mainWindow = createMainWindow(backendController.getOrigin());
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (isShuttingDown || !backendController) {
      return;
    }
    event.preventDefault();
    isShuttingDown = true;
    const ctrl = backendController;
    backendController = null;
    void ctrl
      .stop()
      .catch(() => undefined)
      .finally(() => {
        app.quit();
      });
  });
}
