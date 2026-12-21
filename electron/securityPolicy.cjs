'use strict';

const fs = require('node:fs');
const path = require('node:path');

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

const RELEASE_PAGE_BASE_URL = 'https://github.com/archiejc/Fieldnotes-Agents/releases';
const RELEASE_PAGE_HOST = 'github.com';
const RELEASE_PAGE_PATH_PREFIX = '/archiejc/Fieldnotes-Agents/releases';
const RAW_HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#]+)/i;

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

/**
 * Strictly validates an external GitHub Releases URL for FieldNotes Desktop:
 * - Only `https:` scheme
 * - Hostname must be `github.com` (case-insensitive) with empty username, password, and port
 * - No control characters, backslashes, or `..` path traversal segments (raw or decoded)
 * - Pathname must equal `/archiejc/Fieldnotes-Agents/releases` or start with
 *   `/archiejc/Fieldnotes-Agents/releases/`
 */
function validateReleasePageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, normalizedUrl: null, reason: 'Invalid release URL argument type.' };
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Control characters are forbidden in release URLs.',
    };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, normalizedUrl: null, reason: 'Empty release URL.' };
  }
  if (trimmed.includes('\\')) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Backslashes are forbidden in release URLs.',
    };
  }

  const authorityMatch = RAW_HTTPS_AUTHORITY_RE.exec(trimmed);
  if (!authorityMatch) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL must use https://github.com.',
    };
  }
  const rawAuthority = authorityMatch[1];
  if (rawAuthority.toLowerCase() !== RELEASE_PAGE_HOST) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL authority must be exactly github.com with no credentials or port.',
    };
  }

  const afterAuthority = trimmed.slice(authorityMatch[0].length);
  const pathEndIndex = afterAuthority.search(/[?#]/);
  const rawPath = pathEndIndex === -1 ? afterAuthority : afterAuthority.slice(0, pathEndIndex);
  if (!rawPath) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL path is missing.',
    };
  }

  const rawSegments = rawPath.split('/');
  for (const segment of rawSegments) {
    if (segment === '..' || segment === '.') {
      return {
        ok: false,
        normalizedUrl: null,
        reason: 'Path traversal segments are forbidden in release URLs.',
      };
    }
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return {
        ok: false,
        normalizedUrl: null,
        reason: 'Malformed percent-encoding in release URL path.',
      };
    }
    if (
      decoded === '..' ||
      decoded === '.' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return {
        ok: false,
        normalizedUrl: null,
        reason: 'Forbidden traversal or separator sequence in release URL path.',
      };
    }
  }

  if (
    rawPath !== RELEASE_PAGE_PATH_PREFIX &&
    !rawPath.startsWith(`${RELEASE_PAGE_PATH_PREFIX}/`)
  ) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL must stay under /archiejc/Fieldnotes-Agents/releases.',
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, normalizedUrl: null, reason: 'Malformed release URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, normalizedUrl: null, reason: 'Release URL must use https: scheme.' };
  }
  if (parsed.hostname.toLowerCase() !== RELEASE_PAGE_HOST) {
    return { ok: false, normalizedUrl: null, reason: 'Release URL host must be github.com.' };
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL must not contain credentials or a port.',
    };
  }
  if (
    parsed.pathname !== RELEASE_PAGE_PATH_PREFIX &&
    !parsed.pathname.startsWith(`${RELEASE_PAGE_PATH_PREFIX}/`)
  ) {
    return {
      ok: false,
      normalizedUrl: null,
      reason: 'Release URL pathname must stay under /archiejc/Fieldnotes-Agents/releases.',
    };
  }

  return { ok: true, normalizedUrl: parsed.href, reason: null };
}

/**
 * Validates that a candidate directory path for OS file-manager reveal/open:
 * - Is a non-empty string with zero NUL or ASCII control characters
 * - Is an absolute path
 * - Exists on disk and resolves to an existing directory (following valid symlinks,
 *   rejecting missing paths, regular files, and broken symlinks)
 */
function validateOpenDirectoryPath(dirPath, fsMod = fs) {
  if (typeof dirPath !== 'string') {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory path must be a string.',
    };
  }
  if (CONTROL_CHAR_RE.test(dirPath)) {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory path must not contain control characters.',
    };
  }
  const trimmed = dirPath.trim();
  if (!trimmed) {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory path must not be empty.',
    };
  }
  if (!path.isAbsolute(trimmed)) {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory path must be absolute.',
    };
  }

  let realPath;
  try {
    realPath = fsMod.realpathSync(trimmed);
  } catch {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory does not exist or cannot be accessed.',
    };
  }

  let stat;
  try {
    stat = fsMod.statSync(realPath);
  } catch {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Directory does not exist or cannot be accessed.',
    };
  }

  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
    return {
      ok: false,
      normalizedPath: null,
      reason: 'Target path is not a directory.',
    };
  }

  return { ok: true, normalizedPath: realPath, reason: null };
}

/**
 * Verifies that an Electron IPC event originated from the trusted local loopback
 * FieldNotes renderer origin.
 */
function isTrustedDesktopIpcSender(event, allowedOrigin) {
  const senderUrl =
    event?.senderFrame?.url ||
    (typeof event?.sender?.getURL === 'function' ? event.sender.getURL() : '') ||
    '';
  if (typeof senderUrl !== 'string' || !senderUrl) {
    return false;
  }
  return evaluateDesktopNavigation(senderUrl, allowedOrigin).action === 'allow';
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
  RELEASE_PAGE_BASE_URL,
  buildSecureWebPreferences,
  evaluateDesktopNavigation,
  isStrictLoopbackHost,
  isTrustedDesktopIpcSender,
  validateOpenDirectoryPath,
  validateReleasePageUrl,
};
