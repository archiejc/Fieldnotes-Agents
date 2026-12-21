'use strict';

const {
  RELEASE_PAGE_BASE_URL,
  validateReleasePageUrl,
} = require('./securityPolicy.cjs');

const INITIAL_CHECK_DELAY_MS = 5000;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MAX_RELEASE_NOTES_LENGTH = 2000;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_VERSION_LENGTH = 64;
const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const DISALLOWED_NOTE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const SCRIPT_STYLE_BLOCK_RE = /<(script|style|noscript|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_DANGEROUS_TAG_RE = /<(script|style|noscript|iframe|object|embed)\b[\s\S]*$/gi;
const HTML_TAG_RE = /<[^>]*>/g;
const NAMED_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g;
const SECRET_PATTERN_RE = /\b(bearer\s+\S+|token=[^\s&]+|authorization:\s*\S+|gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)/gi;

function clampNonNegative(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 100) return 100;
  return n;
}

function normalizeVersionString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VERSION_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizeIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function decodeEntities(text) {
  return text.replace(ENTITY_RE, (full, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return '';
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && (code === 0x09 || code === 0x0a || (code >= 0x20 && code <= 0x10ffff))) {
        return String.fromCodePoint(code);
      }
      return '';
    }
    return NAMED_ENTITY_MAP[entity] ?? full;
  });
}

function sanitizeReleaseNotes(raw) {
  let source = '';
  if (typeof raw === 'string') {
    source = raw;
  } else if (Array.isArray(raw)) {
    source = raw
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object' && typeof entry.note === 'string') {
          return entry.note;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  } else {
    return null;
  }

  if (!source.trim()) return null;

  let cleaned = source.replace(/\r\n?/g, '\n');

  // Remove dangerous blocks repeatedly to defend against nested fragments like <scr<script>ipt>
  let prev;
  let iterations = 0;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(SCRIPT_STYLE_BLOCK_RE, '');
    iterations += 1;
  } while (cleaned !== prev && iterations < 5);

  cleaned = cleaned.replace(UNCLOSED_DANGEROUS_TAG_RE, '');
  cleaned = cleaned
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n');

  iterations = 0;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(HTML_TAG_RE, '');
    iterations += 1;
  } while (cleaned !== prev && iterations < 5);

  // Decode entities once AFTER stripping tags so escaped HTML remains inert plain text.
  cleaned = decodeEntities(cleaned);
  cleaned = cleaned
    .replace(DISALLOWED_NOTE_CTRL_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned) return null;
  if (cleaned.length > MAX_RELEASE_NOTES_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_RELEASE_NOTES_LENGTH - 1).trimEnd()}…`;
  }
  return cleaned;
}

function buildReleaseUrlForVersion(version) {
  const normalized = normalizeVersionString(version);
  if (!normalized) return RELEASE_PAGE_BASE_URL;
  const clean = /^v\d/i.test(normalized) ? normalized.slice(1) : normalized;
  if (!clean || !SAFE_VERSION_RE.test(clean) || clean.includes('..')) {
    return RELEASE_PAGE_BASE_URL;
  }
  const candidate = `${RELEASE_PAGE_BASE_URL}/tag/v${encodeURIComponent(clean)}`;
  const check = validateReleasePageUrl(candidate);
  return check.ok ? check.normalizedUrl : RELEASE_PAGE_BASE_URL;
}

function sanitizeErrorMessage(err, manual) {
  const fallback = manual
    ? 'Could not check for updates. Please try again or open the releases page.'
    : 'Automatic update check failed.';
  if (!err) return fallback;

  const raw = err instanceof Error ? err.message : String(err);
  if (!raw || typeof raw !== 'string') return fallback;

  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('at '));

  if (!firstLine) return fallback;

  let sanitized = firstLine
    .replace(SECRET_PATTERN_RE, '[redacted]')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!sanitized) return fallback;
  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
  }
  return sanitized;
}

function cloneState(state) {
  return {
    ...state,
    progress: state.progress ? { ...state.progress } : null,
  };
}

function createDesktopUpdater(options = {}) {
  const {
    currentVersion = '0.0.0',
    isPackaged = false,
    loadAutoUpdater = () => require('electron-updater').autoUpdater,
    shell = null,
    readDismissedVersion = () => null,
    writeDismissedVersion = (v) => v,
    onStateChange = () => {},
    stopBackendBeforeQuit = async () => {},
    relaunchCurrentApp = () => {},
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    now = () => new Date(),
  } = options;

  let initialDismissed = null;
  try {
    initialDismissed = normalizeVersionString(readDismissedVersion());
  } catch {
    initialDismissed = null;
  }

  const state = {
    status: 'idle',
    currentVersion: normalizeVersionString(currentVersion) || '0.0.0',
    availableVersion: null,
    releaseDate: null,
    releaseNotes: null,
    releaseUrl: RELEASE_PAGE_BASE_URL,
    dismissedVersion: initialDismissed,
    progress: null,
    lastCheckedAt: null,
    errorMessage: null,
    errorSource: null,
    errorPhase: null,
    canRelaunchApp: false,
    isPackaged: Boolean(isPackaged),
    menuRequestId: 0,
  };

  let autoUpdater = null;
  let listeners = null;
  let started = false;
  let disposed = false;
  let initialTimer = null;
  let periodicTimer = null;
  let activeCheckPromise = null;
  let activeCheckIsManual = false;
  let stateBeforeAutoCheck = 'idle';
  let checkFailureHandled = false;
  let downloadPromise = null;
  let downloadFailureHandled = false;
  let installInProgress = false;
  let backendStoppedForInstall = false;
  let relaunchInProgress = false;

  function emitState() {
    try {
      onStateChange(cloneState(state));
    } catch {
      // Never let listener errors destabilize updater lifecycle
    }
  }

  function getState() {
    return cloneState(state);
  }

  function applyFailure({ err, manual, duringDownload }) {
    if (duringDownload) {
      if (state.status === 'downloaded' || downloadFailureHandled) return;
      downloadFailureHandled = true;
      state.status = 'error';
      state.errorSource = 'manual';
      state.errorPhase = 'download';
      state.canRelaunchApp = false;
      state.errorMessage = sanitizeErrorMessage(err, true);
      state.progress = null;
      emitState();
      return;
    }

    if (checkFailureHandled) return;
    checkFailureHandled = true;
    state.lastCheckedAt = now().toISOString();

    if (manual) {
      state.status = 'error';
      state.errorSource = 'manual';
      state.errorPhase = 'check';
      state.canRelaunchApp = false;
      state.errorMessage = sanitizeErrorMessage(err, true);
      state.progress = null;
      if (!validateReleasePageUrl(state.releaseUrl).ok) {
        state.releaseUrl = RELEASE_PAGE_BASE_URL;
      }
    } else {
      // Silent auto check failure MUST NOT flip status to 'error'
      state.status =
        stateBeforeAutoCheck && stateBeforeAutoCheck !== 'checking'
          ? stateBeforeAutoCheck
          : 'idle';
      state.errorSource = 'auto';
      state.errorPhase = null;
      state.canRelaunchApp = false;
      state.errorMessage = sanitizeErrorMessage(err, false);
    }
    emitState();
  }

  function detachListeners() {
    if (!autoUpdater || !listeners) return;
    for (const [event, fn] of Object.entries(listeners)) {
      if (typeof autoUpdater.removeListener === 'function') {
        autoUpdater.removeListener(event, fn);
      } else if (typeof autoUpdater.off === 'function') {
        autoUpdater.off(event, fn);
      }
    }
    listeners = null;
  }

  function ensureAutoUpdater() {
    if (autoUpdater) return autoUpdater;
    const loaded = loadAutoUpdater();
    if (!loaded) return null;

    loaded.autoDownload = false;
    loaded.autoInstallOnAppQuit = false;
    loaded.allowPrerelease = false;

    listeners = {
      'checking-for-update': () => {
        if (state.status === 'downloading' || state.status === 'downloaded') return;
        if (state.status !== 'checking') {
          stateBeforeAutoCheck = state.status;
          state.status = 'checking';
          state.errorPhase = null;
          state.canRelaunchApp = false;
          emitState();
        }
      },
      'update-available': (info) => {
        if (state.status === 'downloading' || state.status === 'downloaded') return;
        const nextVersion = normalizeVersionString(info?.version);
        state.status = 'available';
        state.availableVersion = nextVersion;
        state.releaseDate = normalizeIsoDate(info?.releaseDate);
        state.releaseNotes = sanitizeReleaseNotes(info?.releaseNotes);
        state.releaseUrl = buildReleaseUrlForVersion(nextVersion);
        state.progress = null;
        state.lastCheckedAt = now().toISOString();
        state.errorMessage = null;
        state.errorSource = null;
        state.errorPhase = null;
        state.canRelaunchApp = false;
        emitState();
      },
      'update-not-available': () => {
        if (state.status === 'downloading' || state.status === 'downloaded') return;
        state.status = 'not-available';
        state.availableVersion = null;
        state.releaseDate = null;
        state.releaseNotes = null;
        state.releaseUrl = RELEASE_PAGE_BASE_URL;
        state.progress = null;
        state.lastCheckedAt = now().toISOString();
        state.errorMessage = null;
        state.errorSource = null;
        state.errorPhase = null;
        state.canRelaunchApp = false;
        emitState();
      },
      'download-progress': (progressInfo) => {
        if (state.status === 'downloaded') return;
        state.status = 'downloading';
        state.progress = {
          percent: clampPercent(progressInfo?.percent),
          transferred: clampNonNegative(progressInfo?.transferred),
          total: clampNonNegative(progressInfo?.total),
          bytesPerSecond: clampNonNegative(progressInfo?.bytesPerSecond),
        };
        state.errorMessage = null;
        state.errorSource = null;
        state.errorPhase = null;
        state.canRelaunchApp = false;
        emitState();
      },
      'update-downloaded': (info) => {
        const nextVersion = normalizeVersionString(info?.version);
        if (nextVersion) {
          state.availableVersion = nextVersion;
          state.releaseUrl = buildReleaseUrlForVersion(nextVersion);
        }
        if (info?.releaseDate) {
          state.releaseDate = normalizeIsoDate(info.releaseDate) ?? state.releaseDate;
        }
        if (info?.releaseNotes !== undefined) {
          const sanitized = sanitizeReleaseNotes(info.releaseNotes);
          if (sanitized !== null) {
            state.releaseNotes = sanitized;
          }
        }
        const prevTotal = state.progress ? state.progress.total : 0;
        const prevTransferred = state.progress ? state.progress.transferred : 0;
        const finalBytes = Math.max(prevTotal, prevTransferred);
        state.status = 'downloaded';
        state.progress = {
          percent: 100,
          transferred: finalBytes,
          total: finalBytes,
          bytesPerSecond: 0,
        };
        state.errorMessage = null;
        state.errorSource = null;
        state.errorPhase = null;
        state.canRelaunchApp = false;
        emitState();
      },
      error: (err) => {
        if (installInProgress || (state.status === 'downloaded' && backendStoppedForInstall)) {
          installInProgress = false;
          state.status = 'error';
          state.errorSource = 'manual';
          state.errorPhase = 'install';
          state.canRelaunchApp = Boolean(backendStoppedForInstall);
          state.errorMessage = sanitizeErrorMessage(err, true);
          emitState();
          return;
        }
        if (downloadPromise) {
          applyFailure({ err, manual: true, duringDownload: true });
          return;
        }
        if (activeCheckPromise) {
          applyFailure({ err, manual: activeCheckIsManual, duringDownload: false });
          return;
        }
        if (state.status === 'downloading' || state.status === 'downloaded') {
          return;
        }
        // Unsolicited error outside active manual request: keep non-error status
        state.errorSource = 'auto';
        state.errorPhase = null;
        state.canRelaunchApp = false;
        state.errorMessage = sanitizeErrorMessage(err, false);
        emitState();
      },
    };

    if (typeof loaded.on === 'function') {
      for (const [event, fn] of Object.entries(listeners)) {
        loaded.on(event, fn);
      }
    }

    autoUpdater = loaded;
    return autoUpdater;
  }

  function stopTimers() {
    if (initialTimer !== null) {
      clearTimeoutFn(initialTimer);
      initialTimer = null;
    }
    if (periodicTimer !== null) {
      clearIntervalFn(periodicTimer);
      periodicTimer = null;
    }
  }

  function start() {
    if (started || disposed || !state.isPackaged) {
      return;
    }
    started = true;
    initialTimer = setTimeoutFn(() => {
      initialTimer = null;
      if (!disposed) {
        void checkForUpdates({ manual: false });
      }
    }, INITIAL_CHECK_DELAY_MS);
    initialTimer?.unref?.();

    periodicTimer = setIntervalFn(() => {
      if (!disposed) {
        void checkForUpdates({ manual: false });
      }
    }, PERIODIC_CHECK_INTERVAL_MS);
    periodicTimer?.unref?.();
  }

  function dispose() {
    disposed = true;
    stopTimers();
    detachListeners();
  }

  async function checkForUpdates(opts = {}) {
    const manual = Boolean(opts && opts.manual);
    if (disposed) {
      return getState();
    }

    if (!state.isPackaged) {
      if (manual) {
        state.status = 'unsupported';
        state.errorSource = null;
        state.errorPhase = null;
        state.canRelaunchApp = false;
        state.errorMessage = null;
        state.progress = null;
        emitState();
      }
      return getState();
    }

    // Never let any check clobber an active download, ready-to-install update, or stopped-backend install recovery state
    if (
      state.status === 'downloading' ||
      state.status === 'downloaded' ||
      downloadPromise ||
      backendStoppedForInstall
    ) {
      return getState();
    }

    if (activeCheckPromise) {
      if (manual && !activeCheckIsManual) {
        activeCheckIsManual = true;
      }
      return activeCheckPromise;
    }

    activeCheckIsManual = manual;
    checkFailureHandled = false;
    if (state.status !== 'checking') {
      stateBeforeAutoCheck = state.status;
    }
    state.status = 'checking';
    state.errorPhase = null;
    state.canRelaunchApp = false;
    if (manual) {
      state.errorMessage = null;
      state.errorSource = null;
    }
    emitState();

    activeCheckPromise = (async () => {
      try {
        const updater = ensureAutoUpdater();
        if (!updater || typeof updater.checkForUpdates !== 'function') {
          throw new Error('Desktop updater backend is unavailable.');
        }
        await updater.checkForUpdates();
      } catch (err) {
        applyFailure({ err, manual: activeCheckIsManual, duringDownload: false });
      } finally {
        activeCheckPromise = null;
        activeCheckIsManual = false;
      }
      return getState();
    })();

    return activeCheckPromise;
  }

  async function downloadUpdate() {
    if (disposed || !state.isPackaged) {
      return getState();
    }
    if (state.status === 'downloaded') {
      return getState();
    }
    if (downloadPromise) {
      return downloadPromise;
    }
    if (state.status === 'error' && state.errorPhase === 'install' && state.canRelaunchApp) {
      return getState();
    }
    if (!state.availableVersion || (state.status !== 'available' && state.status !== 'error')) {
      return getState();
    }

    downloadFailureHandled = false;
    state.status = 'downloading';
    state.progress = {
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
    };
    state.errorMessage = null;
    state.errorSource = null;
    state.errorPhase = null;
    state.canRelaunchApp = false;
    emitState();

    downloadPromise = (async () => {
      try {
        const updater = ensureAutoUpdater();
        if (!updater || typeof updater.downloadUpdate !== 'function') {
          throw new Error('Desktop updater download API is unavailable.');
        }
        await updater.downloadUpdate();
      } catch (err) {
        applyFailure({ err, manual: true, duringDownload: true });
      } finally {
        downloadPromise = null;
      }
      return getState();
    })();

    return downloadPromise;
  }

  async function quitAndInstall() {
    if (
      state.status === 'error' &&
      state.errorPhase === 'install' &&
      state.canRelaunchApp &&
      backendStoppedForInstall
    ) {
      if (relaunchInProgress) {
        return { ok: true, action: 'relaunch', reason: 'already_relaunching' };
      }
      relaunchInProgress = true;
      try {
        await relaunchCurrentApp();
        return { ok: true, action: 'relaunch' };
      } catch (err) {
        relaunchInProgress = false;
        state.errorMessage = sanitizeErrorMessage(err, true);
        emitState();
        return { ok: false, reason: 'relaunch_failed', errorMessage: state.errorMessage };
      }
    }

    if (installInProgress) {
      return { ok: true, reason: 'already_installing' };
    }
    const isShutdownRetry =
      state.status === 'error' &&
      state.errorPhase === 'shutdown' &&
      Boolean(state.availableVersion);
    if (state.status !== 'downloaded' && !isShutdownRetry) {
      return { ok: false, reason: 'not_downloaded' };
    }

    installInProgress = true;
    stopTimers();

    if (!backendStoppedForInstall) {
      try {
        await stopBackendBeforeQuit({ forInstall: true });
        backendStoppedForInstall = true;
      } catch (err) {
        installInProgress = false;
        backendStoppedForInstall = false;
        state.status = 'error';
        state.errorSource = 'manual';
        state.errorPhase = 'shutdown';
        state.canRelaunchApp = false;
        state.errorMessage = sanitizeErrorMessage(err, true);
        emitState();
        return { ok: false, reason: 'shutdown_failed', errorMessage: state.errorMessage };
      }
    }

    try {
      const updater = ensureAutoUpdater();
      if (!updater || typeof updater.quitAndInstall !== 'function') {
        throw new Error('Desktop updater install API is unavailable.');
      }
      updater.quitAndInstall(false, true);
      if (state.status === 'error' && state.errorPhase === 'install') {
        return { ok: false, reason: 'install_failed', errorMessage: state.errorMessage };
      }
      return { ok: true };
    } catch (err) {
      installInProgress = false;
      state.status = 'error';
      state.errorSource = 'manual';
      state.errorPhase = 'install';
      state.canRelaunchApp = Boolean(backendStoppedForInstall);
      state.errorMessage = sanitizeErrorMessage(err, true);
      emitState();
      return { ok: false, reason: 'install_failed', errorMessage: state.errorMessage };
    }
  }

  function dismissVersion(version) {
    const normalized =
      version === null || version === undefined ? null : normalizeVersionString(version);
    let persisted = normalized;
    try {
      persisted = normalizeVersionString(writeDismissedVersion(normalized));
    } catch {
      persisted = normalized;
    }
    state.dismissedVersion = persisted;
    emitState();
    return getState();
  }

  async function openReleasePage(url) {
    let targetUrl;
    if (url !== undefined && url !== null && !(typeof url === 'string' && url.trim() === '')) {
      if (typeof url !== 'string') {
        return { ok: false, reason: 'Invalid release URL argument type.' };
      }
      const check = validateReleasePageUrl(url);
      if (!check.ok) {
        return { ok: false, reason: check.reason };
      }
      targetUrl = check.normalizedUrl;
    } else {
      const check = validateReleasePageUrl(state.releaseUrl);
      targetUrl = check.ok ? check.normalizedUrl : RELEASE_PAGE_BASE_URL;
    }

    if (!shell || typeof shell.openExternal !== 'function') {
      return { ok: false, reason: 'External shell handler is unavailable.' };
    }

    try {
      await shell.openExternal(targetUrl);
      return { ok: true, url: targetUrl };
    } catch (err) {
      return { ok: false, reason: sanitizeErrorMessage(err, true) };
    }
  }

  async function requestMenuCheck() {
    state.menuRequestId += 1;
    emitState();
    await checkForUpdates({ manual: true });
    return getState();
  }

  return {
    start,
    stopTimers,
    dispose,
    getState,
    checkForUpdates,
    downloadUpdate,
    quitAndInstall,
    dismissVersion,
    openReleasePage,
    requestMenuCheck,
  };
}

module.exports = {
  createDesktopUpdater,
  sanitizeReleaseNotes,
  buildReleaseUrlForVersion,
  normalizeVersionString,
  INITIAL_CHECK_DELAY_MS,
  PERIODIC_CHECK_INTERVAL_MS,
};
