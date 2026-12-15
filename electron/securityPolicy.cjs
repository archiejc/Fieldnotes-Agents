'use strict';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

function isStrictLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false;
  const h = hostname.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Evaluates a navigation / window-open target URL inside Electron BrowserWindow:
 * - Only `http:` / `https:` schemes may proceed past scheme pre-validation
 * - Same origin as the active local loopback FieldNotes origin -> 'allow'
 * - External http:// or https:// URL -> 'open_external' (caller uses shell.openExternal)
 * - Dangerous/unsupported schemes (blob:, file:, javascript:, data:, vbscript:, etc.) -> 'deny'
 */
function evaluateDesktopNavigation(targetUrl, allowedOrigin) {
  if (typeof targetUrl !== 'string' || typeof allowedOrigin !== 'string') {
    return { action: 'deny', normalizedUrl: null, reason: 'Invalid URL argument type.' };
  }

  const trimmedTarget = targetUrl.trim();
  const trimmedAllowed = allowedOrigin.trim();
  if (!trimmedTarget || !trimmedAllowed) {
    return { action: 'deny', normalizedUrl: null, reason: 'Empty navigation URL.' };
  }
  if (CONTROL_CHAR_RE.test(trimmedTarget) || CONTROL_CHAR_RE.test(trimmedAllowed)) {
    return {
      action: 'deny',
      normalizedUrl: null,
      reason: 'Control characters are forbidden in navigation URLs.',
    };
  }

  let parsedAllowed;
  try {
    parsedAllowed = new URL(trimmedAllowed);
  } catch {
    return { action: 'deny', normalizedUrl: null, reason: 'Invalid allowed origin.' };
  }
  if (
    parsedAllowed.protocol !== 'http:' ||
    !isStrictLoopbackHost(parsedAllowed.hostname)
  ) {
    return {
      action: 'deny',
      normalizedUrl: null,
      reason: 'Allowed desktop origin must be a local http:// loopback URL.',
    };
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(trimmedTarget);
  } catch {
    return { action: 'deny', normalizedUrl: null, reason: 'Malformed target URL.' };
  }

  // Strictly enforce scheme allowlist BEFORE checking `.origin`, because
  // `new URL('blob:http://127.0.0.1:3000/abc').origin` inherits `'http://127.0.0.1:3000'`.
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return {
      action: 'deny',
      normalizedUrl: null,
      reason: `Blocked unsupported navigation scheme "${parsedTarget.protocol}".`,
    };
  }

  if (parsedTarget.origin === parsedAllowed.origin) {
    return { action: 'allow', normalizedUrl: parsedTarget.href };
  }

  if (parsedTarget.hostname) {
    return { action: 'open_external', normalizedUrl: parsedTarget.href };
  }

  return {
    action: 'deny',
    normalizedUrl: null,
    reason: 'Missing target hostname.',
  };
}

function buildSecureWebPreferences(preloadPath) {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
  };
}

module.exports = {
  buildSecureWebPreferences,
  evaluateDesktopNavigation,
  isStrictLoopbackHost,
};
