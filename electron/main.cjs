'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  safeStorage,
  shell,
} = require('electron');
const {
  buildSecureWebPreferences,
  evaluateDesktopNavigation,
} = require('./securityPolicy.cjs');
const { createDesktopUpdater, normalizeVersionString } = require('./updater.cjs');
const { resolveMainWindowIconPath } = require('./windowIcon.cjs');

const LIGHT_WINDOW_BG = '#FFFFFF';
const DARK_WINDOW_BG = '#0F1115';
const VALID_THEME_SOURCES = new Set(['light', 'dark', 'system']);
const UI_PREFERENCES_FILENAME = 'ui-preferences.json';
const SHOW_FALLBACK_TIMEOUT_MS = 1500;
const UPDATER_STATE_CHANGED_CHANNEL = 'fieldnotes:updater:state-changed';

let mainWindow = null;
let backendController = null;
let updaterController = null;
let shutdownPromise = null;
let isShuttingDown = false;
let persistedThemeMode = 'system';

function normalizeThemeMode(mode) {
  return VALID_THEME_SOURCES.has(mode) ? mode : 'system';
}

function normalizeDismissedVersion(version) {
  return normalizeVersionString(version);
}

function getUiPreferencesPath() {
  return path.join(app.getPath('userData'), UI_PREFERENCES_FILENAME);
}

function readRawUiPreferencesObjectSync() {
  try {
    const raw = fs.readFileSync(getUiPreferencesPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Missing or malformed ui-preferences.json defaults safely
  }
  return {};
}

function readUiPreferencesSync() {
  const parsed = readRawUiPreferencesObjectSync();
  return {
    ...parsed,
    themeMode: normalizeThemeMode(parsed.themeMode),
    dismissedVersion: normalizeDismissedVersion(parsed.dismissedVersion),
  };
}

function writeUiPreferencesPatchSync(patch) {
  const existing = readRawUiPreferencesObjectSync();
  const next = { ...existing };

  if (patch && typeof patch === 'object') {
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'themeMode') {
        next.themeMode = normalizeThemeMode(value);
      } else if (key === 'dismissedVersion') {
        next.dismissedVersion = normalizeDismissedVersion(value);
      } else if (value !== undefined) {
        next[key] = value;
      }
    }
  }

  next.themeMode = normalizeThemeMode(next.themeMode);
  next.dismissedVersion = normalizeDismissedVersion(next.dismissedVersion);

  const prefsPath = getUiPreferencesPath();
  const dir = path.dirname(prefsPath);
  const tmpPath = `${prefsPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      tmpPath,
      `${JSON.stringify(next, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, prefsPath);
    fs.chmodSync(prefsPath, 0o600);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temporary file cleanup errors
    }
  }
  return next;
}

function readPersistedThemeModeSync() {
  return readUiPreferencesSync().themeMode;
}

function writePersistedThemeModeSync(mode) {
  const normalized = normalizeThemeMode(mode);
  writeUiPreferencesPatchSync({ themeMode: normalized });
  return normalized;
}

function readPersistedDismissedVersionSync() {
  return readUiPreferencesSync().dismissedVersion;
}

function writePersistedDismissedVersionSync(version) {
  const normalized = normalizeDismissedVersion(version);
  writeUiPreferencesPatchSync({ dismissedVersion: normalized });
  return normalized;
}

function getAppVersionSafe() {
  try {
    if (typeof app.getVersion === 'function') {
      const v = app.getVersion();
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  } catch {
    // Ignore version lookup failures under minimal test mocks
  }
  return '0.0.0';
}

function getAppNameSafe() {
  try {
    if (typeof app.name === 'string' && app.name.trim()) {
      return app.name.trim();
    }
  } catch {
    // Ignore app.name lookup failures under minimal test mocks
  }
  return 'FieldNotes';
}

function getAppLocaleSafe() {
  try {
    if (typeof app.getLocale === 'function') {
      const loc = app.getLocale();
      if (typeof loc === 'string' && loc.trim()) return loc.trim();
    }
  } catch {
    // Ignore locale lookup failures under minimal test mocks
  }
  return 'en-US';
}

function isZhLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

function broadcastUpdaterState(state) {
  if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') {
    return;
  }
  let windows = [];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch {
    return;
  }
  for (const win of windows) {
    if (
      win &&
      !win.isDestroyed() &&
      win.webContents &&
      typeof win.webContents.send === 'function' &&
      !(typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed())
    ) {
      win.webContents.send(UPDATER_STATE_CHANGED_CHANNEL, state);
    }
  }
}

function stopBackendBeforeQuit({ forInstall = false } = {}) {
  updaterController?.stopTimers?.();
  if (shutdownPromise) {
    return shutdownPromise;
  }
  const ctrl = backendController;
  // Keep before-quit guarded until PGlite has finished flushing.
  shutdownPromise = Promise.resolve()
    .then(() => ctrl?.stop(forInstall ? { propagateErrors: true } : undefined))
    .then(() => {
      isShuttingDown = true;
      backendController = null;
    })
    .catch((error) => {
      if (forInstall) {
        isShuttingDown = false;
        shutdownPromise = null;
        backendController = ctrl;
        throw error;
      }
      isShuttingDown = true;
      backendController = null;
    });
  return shutdownPromise;
}

function relaunchCurrentApp() {
  if (typeof app.relaunch === 'function') {
    app.relaunch();
  }
  if (typeof app.quit === 'function') {
    app.quit();
  }
}

function getOrCreateUpdaterController() {
  if (updaterController) {
    return updaterController;
  }
  updaterController = createDesktopUpdater({
    currentVersion: getAppVersionSafe(),
    isPackaged: Boolean(app.isPackaged),
    shell,
    readDismissedVersion: readPersistedDismissedVersionSync,
    writeDismissedVersion: writePersistedDismissedVersionSync,
    onStateChange: broadcastUpdaterState,
    stopBackendBeforeQuit,
    relaunchCurrentApp,
  });
  return updaterController;
}

function resolveIsDarkTheme(mode = persistedThemeMode) {
  const normalized = normalizeThemeMode(mode);
  return (
    normalized === 'dark' ||
    (normalized === 'system' && Boolean(nativeTheme.shouldUseDarkColors))
  );
}

function resolveWindowBackgroundColor(mode = persistedThemeMode) {
  return resolveIsDarkTheme(mode) ? DARK_WINDOW_BG : LIGHT_WINDOW_BG;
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
  if (mainWindow.isMinimized?.()) {
    mainWindow.restore?.();
  }
  mainWindow.show?.();
  mainWindow.focus?.();
}

function buildApplicationMenuTemplate({
  appName = 'FieldNotes',
  platform = process.platform,
  locale = 'en-US',
  onCheckForUpdates,
} = {}) {
  const resolvedAppName =
    typeof appName === 'string' && appName.trim() ? appName.trim() : 'FieldNotes';
  const checkLabel = isZhLocale(locale) ? '检查更新…' : 'Check for Updates…';
  const checkForUpdatesItem = {
    label: checkLabel,
    click: () => {
      if (typeof onCheckForUpdates === 'function') {
        onCheckForUpdates();
      }
    },
  };

  if (platform === 'darwin') {
    return [
      {
        label: resolvedAppName,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          checkForUpdatesItem,
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'File',
        submenu: [{ role: 'close' }],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { type: 'separator' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          { role: 'front' },
          { type: 'separator' },
          { role: 'close' },
        ],
      },
    ];
  }

  return [
    {
      label: 'File',
      submenu: [{ role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' },
      ],
    },
    {
      label: 'Help',
      submenu: [checkForUpdatesItem],
    },
  ];
}

function handleMenuCheckForUpdates() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow();
  } else if (backendController) {
    mainWindow = createMainWindow(backendController.getOrigin());
  }
  return getOrCreateUpdaterController().requestMenuCheck();
}

function installApplicationMenu() {
  if (
    !Menu ||
    typeof Menu.buildFromTemplate !== 'function' ||
    typeof Menu.setApplicationMenu !== 'function'
  ) {
    return null;
  }
  const template = buildApplicationMenuTemplate({
    appName: getAppNameSafe(),
    platform: process.platform,
    locale: getAppLocaleSafe(),
    onCheckForUpdates: () => {
      void handleMenuCheckForUpdates();
    },
  });
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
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
          backgroundColor: resolveWindowBackgroundColor(),
          webPreferences: {
            ...buildSecureWebPreferences(getPreloadPath()),
          },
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
  persistedThemeMode = readPersistedThemeModeSync();
  nativeTheme.themeSource = persistedThemeMode;
  const isDark = resolveIsDarkTheme(persistedThemeMode);
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    title: 'FieldNotes',
    backgroundColor: isDark ? DARK_WINDOW_BG : LIGHT_WINDOW_BG,
    ...(iconPath ? { icon: iconPath } : {}),
    show: false,
    webPreferences: {
      ...buildSecureWebPreferences(preloadPath),
    },
  });

  let shown = false;
  let showFallbackTimer = null;
  const showMainWindowOnce = () => {
    if (showFallbackTimer !== null) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    if (shown || win.isDestroyed()) {
      return;
    }
    shown = true;
    win.show();
  };

  win.once('ready-to-show', showMainWindowOnce);
  showFallbackTimer = setTimeout(showMainWindowOnce, SHOW_FALLBACK_TIMEOUT_MS);
  showFallbackTimer.unref?.();

  attachWebContentsNavigationGuards(win.webContents);
  win.on('closed', () => {
    if (showFallbackTimer !== null) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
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

  persistedThemeMode = readPersistedThemeModeSync();
  nativeTheme.themeSource = persistedThemeMode;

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
  installApplicationMenu();
  getOrCreateUpdaterController().start();
}

if (gotLock) {
  app.on('web-contents-created', (_event, contents) => {
    attachWebContentsNavigationGuards(contents);
  });

  ipcMain.on('fieldnotes:get-theme-mode-sync', (event) => {
    event.returnValue = persistedThemeMode;
  });

  ipcMain.handle('fieldnotes:set-theme-source', (_event, mode) => {
    const nextSource = normalizeThemeMode(mode);
    persistedThemeMode = writePersistedThemeModeSync(nextSource);
    nativeTheme.themeSource = persistedThemeMode;
    applyMainWindowBackground();
    return {
      themeSource: nativeTheme.themeSource,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    };
  });

  ipcMain.handle('fieldnotes:updater:get-state', () => {
    return getOrCreateUpdaterController().getState();
  });

  ipcMain.handle('fieldnotes:updater:check', () => {
    return getOrCreateUpdaterController().checkForUpdates({ manual: true });
  });

  ipcMain.handle('fieldnotes:updater:download', () => {
    return getOrCreateUpdaterController().downloadUpdate();
  });

  ipcMain.handle('fieldnotes:updater:quit-and-install', () => {
    return getOrCreateUpdaterController().quitAndInstall();
  });

  ipcMain.handle('fieldnotes:updater:dismiss-version', (_event, version) => {
    return getOrCreateUpdaterController().dismissVersion(version);
  });

  ipcMain.handle('fieldnotes:updater:open-release-page', (_event, url) => {
    return getOrCreateUpdaterController().openReleasePage(url);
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
    if (shutdownPromise) return;
    void stopBackendBeforeQuit().then(() => app.quit()).catch(() => {
      process.stderr.write('[fieldnotes-desktop] Backend shutdown failed. Quit cancelled.\n');
    });
  });

  app.on('will-quit', () => {
    updaterController?.dispose();
  });
}

module.exports = {
  LIGHT_WINDOW_BG,
  DARK_WINDOW_BG,
  UI_PREFERENCES_FILENAME,
  SHOW_FALLBACK_TIMEOUT_MS,
  UPDATER_STATE_CHANGED_CHANNEL,
  normalizeThemeMode,
  normalizeDismissedVersion,
  getUiPreferencesPath,
  readUiPreferencesSync,
  writeUiPreferencesPatchSync,
  readPersistedThemeModeSync,
  writePersistedThemeModeSync,
  readPersistedDismissedVersionSync,
  writePersistedDismissedVersionSync,
  resolveIsDarkTheme,
  resolveWindowBackgroundColor,
  buildApplicationMenuTemplate,
  installApplicationMenu,
  handleMenuCheckForUpdates,
  stopBackendBeforeQuit,
  getOrCreateUpdaterController,
  createMainWindow,
};
