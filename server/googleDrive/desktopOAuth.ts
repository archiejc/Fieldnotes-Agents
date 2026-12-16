import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  type SecretCryptoOptions,
} from '../providers/crypto';

declare const __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__: string | undefined;
declare const __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__: string | undefined;

const BUNDLED_GOOGLE_OAUTH_CLIENT_ID =
  typeof __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__ === 'string'
    ? __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__.trim()
    : '';
const BUNDLED_GOOGLE_OAUTH_CLIENT_SECRET =
  typeof __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__ === 'string'
    ? __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__.trim()
    : '';

export const GOOGLE_DRIVE_OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive',
] as const;

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://oauth2.googleapis.com/oauth2/v3/userinfo';
const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

const CREDENTIALS_FILENAME = 'google-drive-credentials.enc.json';
const CLIENT_CONFIG_FILENAME = 'google-drive-oauth-client.json';
const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000;
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60_000;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

export interface GoogleDriveSecretProtector {
  isAvailable?: () => boolean;
  encryptString: (plaintext: string) => Buffer | string;
  decryptString: (payload: Buffer | string) => string;
}

export type GoogleDriveConfigSource = 'env' | 'bundled' | 'user_file' | 'none';

export interface GoogleDriveAuthUser {
  email: string | null;
  displayName: string | null;
  photoUrl: string | null;
}

export interface GoogleDriveAuthStatus {
  configured: boolean;
  connected: boolean;
  authInProgress: boolean;
  user: GoogleDriveAuthUser | null;
  scopes: string[];
  configSource: GoogleDriveConfigSource;
  clientIdHint?: string | null;
  error?: string | null;
}

export interface GoogleDriveStartAuthResult {
  authUrl: string;
  attemptId: string;
  redirectUri: string;
  expiresAt: number;
}

export interface GoogleDriveAccessTokenResult {
  accessToken: string;
  expiresAt: number;
}

export interface GoogleDriveCredentialsJsonShape {
  installed?: {
    client_id?: string;
    client_secret?: string;
  };
  web?: {
    client_id?: string;
    client_secret?: string;
  };
  client_id?: string;
  client_secret?: string;
}

export type GoogleDriveClientConfigInput =
  | { clear: true }
  | { clientId: string; clientSecret?: string }
  | { credentialsJson: string | GoogleDriveCredentialsJsonShape };

export interface GoogleDriveDesktopOAuthOptions {
  baseDataDir: string;
  env?: Record<string, string | undefined>;
  masterKey?: string | Buffer;
  secretKeyPath?: string;
  secretProtector?: GoogleDriveSecretProtector;
  onOAuthFocusMainWindow?: () => void;
  fetchFn?: typeof fetch;
  bundledClientId?: string;
  bundledClientSecret?: string;
  attemptTimeoutMs?: number;
}

export interface GoogleDriveDesktopOAuthService {
  getStatus(): GoogleDriveAuthStatus;
  startAuth(): Promise<GoogleDriveStartAuthResult>;
  getAccessToken(options?: { forceRefresh?: boolean }): Promise<GoogleDriveAccessTokenResult>;
  logout(): Promise<GoogleDriveAuthStatus>;
  setClientConfig(input: GoogleDriveClientConfigInput): Promise<GoogleDriveAuthStatus>;
  close(): Promise<void>;
}

export class GoogleDriveOAuthError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'GoogleDriveOAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface ResolvedOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  configSource: GoogleDriveConfigSource;
}

interface StoredCredentialsPayload {
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  scopes: string[];
  user: GoogleDriveAuthUser | null;
  clientId?: string;
}

interface PersistedCredentialsEnvelope {
  version: 1;
  scheme: 'protector' | 'aes-256-gcm';
  payloadEncoding?: 'base64' | 'utf8';
  payload: string;
  updatedAt: string;
}

interface PersistedClientConfigFile {
  version: 1;
  clientId: string;
  clientSecret?: string;
  updatedAt: string;
}

interface ActiveOAuthAttempt {
  attemptId: string;
  state: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  expiresAt: number;
  server: http.Server;
  timer: NodeJS.Timeout;
  settled: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function constantTimeEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function isProtectorAvailable(
  protector?: GoogleDriveSecretProtector,
): protector is GoogleDriveSecretProtector {
  if (!protector) return false;
  if (typeof protector.isAvailable === 'function') {
    try {
      return protector.isAvailable() === true;
    } catch {
      return false;
    }
  }
  return true;
}

function formatClientIdHint(clientId: string): string | null {
  const trimmed = clientId.trim();
  if (!trimmed) return null;
  const googleSuffix = '.apps.googleusercontent.com';
  if (trimmed.endsWith(googleSuffix) && trimmed.length > googleSuffix.length + 12) {
    return `${trimmed.slice(0, 12)}…${googleSuffix}`;
  }
  if (trimmed.length > 24) {
    return `${trimmed.slice(0, 10)}…${trimmed.slice(-8)}`;
  }
  return trimmed;
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }
}

function decodeJwtPayloadClaims(idToken: unknown): Record<string, unknown> | null {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseScopes(rawScope: unknown): string[] {
  if (typeof rawScope !== 'string' || !rawScope.trim()) {
    return [...GOOGLE_DRIVE_OAUTH_SCOPES];
  }
  const scopes = rawScope
    .trim()
    .split(/\s+/)
    .filter((s) => s.length > 0);
  return scopes.length > 0 ? scopes : [...GOOGLE_DRIVE_OAUTH_SCOPES];
}

function normalizeClientCredentialField(
  raw: unknown,
  fieldName: string,
  required: boolean,
): string {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new GoogleDriveOAuthError(
        400,
        'INVALID_CLIENT_CONFIG',
        `Field "${fieldName}" is required.`,
      );
    }
    return '';
  }
  if (typeof raw !== 'string') {
    throw new GoogleDriveOAuthError(
      400,
      'INVALID_CLIENT_CONFIG',
      `Field "${fieldName}" must be a string.`,
    );
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new GoogleDriveOAuthError(
      400,
      'INVALID_CLIENT_CONFIG',
      `Field "${fieldName}" must not contain control characters.`,
    );
  }
  const trimmed = raw.trim();
  if (required && !trimmed) {
    throw new GoogleDriveOAuthError(
      400,
      'INVALID_CLIENT_CONFIG',
      `Field "${fieldName}" must not be empty.`,
    );
  }
  if (trimmed.length > 512) {
    throw new GoogleDriveOAuthError(
      400,
      'INVALID_CLIENT_CONFIG',
      `Field "${fieldName}" is too long.`,
    );
  }
  if (fieldName === 'clientId' && /\s/.test(trimmed)) {
    throw new GoogleDriveOAuthError(
      400,
      'INVALID_CLIENT_CONFIG',
      'Field "clientId" must not contain whitespace.',
    );
  }
  return trimmed;
}

export function renderGoogleDriveOAuthCallbackHtml(params: {
  ok: boolean;
  userEmail?: string | null;
  errorMessage?: string | null;
}): string {
  const title = params.ok
    ? 'Google Drive Connected — FieldNotes'
    : 'Google Drive Authorization Failed — FieldNotes';
  const zhHeading = params.ok
    ? '已连接 Google 云端硬盘，请返回 FieldNotes 继续使用'
    : 'Google 云端硬盘授权未完成，请返回 FieldNotes 重试';
  const enSubheading = params.ok
    ? 'Google Drive connected — return to FieldNotes to continue'
    : 'Google Drive authorization did not complete — return to FieldNotes to try again';
  const detailText = params.ok
    ? params.userEmail
      ? `Signed in as ${params.userEmail}`
      : 'You may close this browser tab now.'
    : params.errorMessage || 'Authorization was declined or could not be verified.';

  const iconMarkup = params.ok
    ? `<div class="badge badge-ok" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      </div>`
    : `<div class="badge badge-err" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </div>`;

  // Strictly neutral surfaces + cobalt/green/crimson inks only (zero OKLCH 270°-330° purple, zero backdrop-filter)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #FFFFFF;
      --surface: #FAFAFB;
      --border: #E6E8EC;
      --ink: #111318;
      --ink-muted: #5A606D;
      --accent: #1A4BE0;
      --success: #16A34A;
      --success-tint: #ECFDF3;
      --success-border: #BBF7D0;
      --danger: #A63446;
      --danger-tint: #FDF2F4;
      --danger-border: #F5D0D6;
      --shadow: 0 10px 28px rgba(17, 19, 24, 0.08);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0F1115;
        --surface: #1A1E26;
        --border: #262B35;
        --ink: #F3F5F8;
        --ink-muted: #9AA3B2;
        --accent: #2E62E8;
        --success: #22C55E;
        --success-tint: #11281B;
        --success-border: #1E462E;
        --danger: #E05263;
        --danger-tint: #2D1519;
        --danger-border: #4D232B;
        --shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 28px 24px;
      box-shadow: var(--shadow);
      text-align: center;
    }
    .brand {
      display: inline-block;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--accent);
      margin-bottom: 16px;
    }
    .badge {
      width: 44px;
      height: 44px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 16px;
    }
    .badge-ok {
      color: var(--success);
      background: var(--success-tint);
      border: 1px solid var(--success-border);
    }
    .badge-err {
      color: var(--danger);
      background: var(--danger-tint);
      border: 1px solid var(--danger-border);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 600;
      line-height: 1.45;
      color: var(--ink);
    }
    .subtitle {
      margin: 0 0 14px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--ink-muted);
    }
    .detail {
      margin: 0;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-muted);
      word-break: break-word;
    }
  </style>
</head>
<body>
  <main class="card" role="main">
    <div class="brand">FieldNotes</div>
    <div>${iconMarkup}</div>
    <h1>${escapeHtml(zhHeading)}</h1>
    <p class="subtitle">${escapeHtml(enSubheading)}</p>
    <p class="detail">${escapeHtml(detailText)}</p>
  </main>
</body>
</html>
`;
}

async function closeHttpServerGracefully(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const fallbackTimer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, 1500);
    fallbackTimer.unref?.();

    try {
      server.close(() => {
        clearTimeout(fallbackTimer);
        finish();
      });
      server.closeIdleConnections?.();
    } catch {
      clearTimeout(fallbackTimer);
      finish();
    }
  });
}

export function createGoogleDriveDesktopOAuthService(
  options: GoogleDriveDesktopOAuthOptions,
): GoogleDriveDesktopOAuthService {
  const baseDataDir = path.resolve(options.baseDataDir);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const secretKeyPath = path.resolve(
    options.secretKeyPath?.trim() ||
      env.FIELDNOTES_SECRET_KEY_PATH?.trim() ||
      path.join(baseDataDir, '.secret.key'),
  );
  const cryptoOptions: SecretCryptoOptions = {
    masterKey: options.masterKey,
    secretKeyPath,
    env,
  };
  const credentialsPath = path.join(baseDataDir, CREDENTIALS_FILENAME);
  const clientConfigPath = path.join(baseDataDir, CLIENT_CONFIG_FILENAME);
  const attemptTimeoutMs = Math.max(100, options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS);

  const bundledClientId = (
    options.bundledClientId !== undefined
      ? options.bundledClientId
      : BUNDLED_GOOGLE_OAUTH_CLIENT_ID
  ).trim();
  const bundledClientSecret = (
    options.bundledClientSecret !== undefined
      ? options.bundledClientSecret
      : BUNDLED_GOOGLE_OAUTH_CLIENT_SECRET
  ).trim();

  let credentialsLoaded = false;
  let storedCredentials: StoredCredentialsPayload | null = null;
  let lastError: string | null = null;
  let activeAttempt: ActiveOAuthAttempt | null = null;
  let refreshInFlight: Promise<GoogleDriveAccessTokenResult> | null = null;
  let authGeneration = 0;
  let startAuthLock: Promise<void> = Promise.resolve();
  const pendingServerCloses = new Set<Promise<void>>();

  const trackServerClose = (server: http.Server): Promise<void> => {
    const p = closeHttpServerGracefully(server).finally(() => {
      pendingServerCloses.delete(p);
    });
    pendingServerCloses.add(p);
    return p;
  };

  const readUserClientConfigFile = (): { clientId: string; clientSecret: string } | null => {
    try {
      if (!fs.existsSync(clientConfigPath)) {
        return null;
      }
      const raw = fs.readFileSync(clientConfigPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      const clientId = typeof obj.clientId === 'string' ? obj.clientId.trim() : '';
      if (!clientId) {
        return null;
      }
      const clientSecret =
        typeof obj.clientSecret === 'string' ? obj.clientSecret.trim() : '';
      return { clientId, clientSecret };
    } catch {
      return null;
    }
  };

  const resolveClientConfig = (): ResolvedOAuthClientConfig => {
    const fieldnotesClientId = env.FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID?.trim() || '';
    if (fieldnotesClientId) {
      return {
        clientId: fieldnotesClientId,
        clientSecret: (env.FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim(),
        configSource: 'env',
      };
    }

    const googleClientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '';
    if (googleClientId) {
      return {
        clientId: googleClientId,
        clientSecret: (env.GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim(),
        configSource: 'env',
      };
    }

    if (bundledClientId) {
      return {
        clientId: bundledClientId,
        clientSecret: bundledClientSecret,
        configSource: 'bundled',
      };
    }

    const userConfig = readUserClientConfigFile();
    if (userConfig) {
      return {
        clientId: userConfig.clientId,
        clientSecret: userConfig.clientSecret,
        configSource: 'user_file',
      };
    }

    return {
      clientId: '',
      clientSecret: '',
      configSource: 'none',
    };
  };

  const encryptPayload = (plaintext: string): PersistedCredentialsEnvelope => {
    const nowIso = new Date().toISOString();
    if (isProtectorAvailable(options.secretProtector)) {
      const protectedOut = options.secretProtector.encryptString(plaintext);
      if (Buffer.isBuffer(protectedOut)) {
        return {
          version: 1,
          scheme: 'protector',
          payloadEncoding: 'base64',
          payload: protectedOut.toString('base64'),
          updatedAt: nowIso,
        };
      }
      return {
        version: 1,
        scheme: 'protector',
        payloadEncoding: 'utf8',
        payload: String(protectedOut),
        updatedAt: nowIso,
      };
    }

    return {
      version: 1,
      scheme: 'aes-256-gcm',
      payloadEncoding: 'utf8',
      payload: encryptSecret(plaintext, cryptoOptions),
      updatedAt: nowIso,
    };
  };

  const decryptEnvelope = (envelope: PersistedCredentialsEnvelope): string => {
    if (envelope.scheme === 'protector') {
      if (!isProtectorAvailable(options.secretProtector)) {
        throw new Error('Desktop secret protector is unavailable.');
      }
      const input: Buffer | string =
        envelope.payloadEncoding === 'base64'
          ? Buffer.from(envelope.payload, 'base64')
          : envelope.payload;
      return options.secretProtector.decryptString(input);
    }

    return decryptSecret(envelope.payload, cryptoOptions);
  };

  const persistCredentials = (creds: StoredCredentialsPayload): void => {
    const serialized = JSON.stringify(creds);
    const envelope = encryptPayload(serialized);
    writePrivateFileAtomic(credentialsPath, `${JSON.stringify(envelope, null, 2)}\n`);
  };

  const ensureCredentialsLoaded = (): void => {
    if (credentialsLoaded) return;
    if (!fs.existsSync(credentialsPath)) {
      credentialsLoaded = true;
      storedCredentials = null;
      return;
    }
    try {
      const raw = fs.readFileSync(credentialsPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        typeof (parsed as PersistedCredentialsEnvelope).payload !== 'string' ||
        ((parsed as PersistedCredentialsEnvelope).scheme !== 'protector' &&
          (parsed as PersistedCredentialsEnvelope).scheme !== 'aes-256-gcm')
      ) {
        credentialsLoaded = true;
        storedCredentials = null;
        lastError = 'Saved Google Drive credentials format was invalid.';
        return;
      }

      const plaintext = decryptEnvelope(parsed as PersistedCredentialsEnvelope);
      const credsUnknown: unknown = JSON.parse(plaintext);
      if (
        typeof credsUnknown !== 'object' ||
        credsUnknown === null ||
        Array.isArray(credsUnknown)
      ) {
        credentialsLoaded = true;
        storedCredentials = null;
        lastError = 'Decrypted Google Drive credentials were invalid.';
        return;
      }

      const obj = credsUnknown as Record<string, unknown>;
      const refreshToken = typeof obj.refreshToken === 'string' ? obj.refreshToken : '';
      const accessToken =
        typeof obj.accessToken === 'string' && obj.accessToken ? obj.accessToken : undefined;
      const expiresAt =
        typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt)
          ? obj.expiresAt
          : undefined;
      const scopes = Array.isArray(obj.scopes)
        ? obj.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : [...GOOGLE_DRIVE_OAUTH_SCOPES];
      const rawUser =
        typeof obj.user === 'object' && obj.user !== null && !Array.isArray(obj.user)
          ? (obj.user as Record<string, unknown>)
          : null;
      const user: GoogleDriveAuthUser | null = rawUser
        ? {
            email: typeof rawUser.email === 'string' ? rawUser.email : null,
            displayName: typeof rawUser.displayName === 'string' ? rawUser.displayName : null,
            photoUrl: typeof rawUser.photoUrl === 'string' ? rawUser.photoUrl : null,
          }
        : null;
      const clientId = typeof obj.clientId === 'string' ? obj.clientId : undefined;

      storedCredentials = {
        refreshToken,
        ...(accessToken ? { accessToken } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        scopes: scopes.length > 0 ? scopes : [...GOOGLE_DRIVE_OAUTH_SCOPES],
        user,
        ...(clientId ? { clientId } : {}),
      };
      credentialsLoaded = true;
    } catch (err) {
      storedCredentials = null;
      // If protector is simply not available yet, allow retrying later without locking out
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Desktop secret protector is unavailable')) {
        lastError = msg;
      } else {
        credentialsLoaded = true;
        lastError = 'Unable to decrypt saved Google Drive credentials.';
      }
    }
  };

  const closeActiveAttempt = async (): Promise<void> => {
    const attempt = activeAttempt;
    activeAttempt = null;
    if (!attempt) return;
    attempt.settled = true;
    clearTimeout(attempt.timer);
    await trackServerClose(attempt.server);
  };

  const hasActiveConnection = (creds: StoredCredentialsPayload | null): creds is StoredCredentialsPayload => {
    if (!creds) return false;
    if (creds.refreshToken) return true;
    if (creds.accessToken && (!creds.expiresAt || Date.now() < creds.expiresAt)) {
      return true;
    }
    return false;
  };

  const getStatus = (): GoogleDriveAuthStatus => {
    ensureCredentialsLoaded();
    const clientConfig = resolveClientConfig();
    const connected = hasActiveConnection(storedCredentials);
    return {
      configured: Boolean(clientConfig.clientId),
      connected,
      authInProgress: Boolean(activeAttempt && !activeAttempt.settled),
      user: connected ? storedCredentials?.user ?? null : null,
      scopes: connected
        ? [...(storedCredentials?.scopes.length ? storedCredentials.scopes : GOOGLE_DRIVE_OAUTH_SCOPES)]
        : [],
      configSource: clientConfig.configSource,
      clientIdHint: clientConfig.clientId ? formatClientIdHint(clientConfig.clientId) : null,
      error: lastError,
    };
  };

  const sendHtmlResponse = (
    res: http.ServerResponse,
    statusCode: number,
    html: string,
    onFlushed?: () => void,
  ): void => {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    res.end(html, () => {
      onFlushed?.();
    });
  };

  const handleOAuthCallback = async (
    attempt: ActiveOAuthAttempt,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Connection', 'close');
      res.end('Method Not Allowed');
      return;
    }

    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? '/', attempt.redirectUri);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Connection', 'close');
      res.end('Bad Request');
      return;
    }

    if (requestUrl.pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.setHeader('Connection', 'close');
      res.end();
      return;
    }

    if (requestUrl.pathname !== '/oauth2callback') {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Connection', 'close');
      res.end('Not Found');
      return;
    }

    if (attempt.settled || activeAttempt !== attempt) {
      sendHtmlResponse(
        res,
        409,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: 'This authorization session is no longer active.',
        }),
      );
      return;
    }

    const returnedState = requestUrl.searchParams.get('state');
    const oauthError = requestUrl.searchParams.get('error');
    const oauthErrorDescription = requestUrl.searchParams.get('error_description');
    const code = requestUrl.searchParams.get('code');

    if (returnedState !== null && !constantTimeEqual(attempt.state, returnedState)) {
      lastError = 'OAuth state mismatch. Please retry Google Drive sign-in.';
      sendHtmlResponse(
        res,
        400,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: 'OAuth state validation failed.',
        }),
      );
      return;
    }

    if (oauthError) {
      attempt.settled = true;
      clearTimeout(attempt.timer);
      if (activeAttempt === attempt) {
        activeAttempt = null;
      }
      const message =
        oauthError === 'access_denied'
          ? 'Google Drive authorization was cancelled (access_denied).'
          : `Google OAuth error: ${oauthError}${oauthErrorDescription ? ` — ${oauthErrorDescription}` : ''}`;
      lastError = message;
      sendHtmlResponse(
        res,
        400,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: message,
        }),
        () => {
          void trackServerClose(attempt.server);
        },
      );
      return;
    }

    if (returnedState === null || !constantTimeEqual(attempt.state, returnedState)) {
      lastError = 'OAuth state mismatch. Please retry Google Drive sign-in.';
      sendHtmlResponse(
        res,
        400,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: 'Missing or invalid OAuth state.',
        }),
      );
      return;
    }

    if (!code || !code.trim()) {
      attempt.settled = true;
      clearTimeout(attempt.timer);
      if (activeAttempt === attempt) {
        activeAttempt = null;
      }
      const message = 'Google did not return an authorization code.';
      lastError = message;
      sendHtmlResponse(
        res,
        400,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: message,
        }),
        () => {
          void trackServerClose(attempt.server);
        },
      );
      return;
    }

    attempt.settled = true;
    clearTimeout(attempt.timer);
    if (activeAttempt === attempt) {
      activeAttempt = null;
    }

    try {
      const tokenBody = new URLSearchParams({
        code: code.trim(),
        client_id: attempt.clientId,
        code_verifier: attempt.codeVerifier,
        redirect_uri: attempt.redirectUri,
        grant_type: 'authorization_code',
      });
      if (attempt.clientSecret) {
        tokenBody.set('client_secret', attempt.clientSecret);
      }

      const tokenRes = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: tokenBody.toString(),
      });

      const tokenJson = (await tokenRes.json().catch(() => null)) as
        | Record<string, unknown>
        | null;

      if (!tokenRes.ok || !tokenJson || typeof tokenJson.access_token !== 'string' || !tokenJson.access_token) {
        const errCode = typeof tokenJson?.error === 'string' ? tokenJson.error : `HTTP ${tokenRes.status}`;
        const errDesc = typeof tokenJson?.error_description === 'string' ? tokenJson.error_description : '';
        const errMsg = `Failed to exchange authorization code (${errCode}${errDesc ? `: ${errDesc}` : ''}).`;
        lastError = errMsg;
        sendHtmlResponse(
          res,
          502,
          renderGoogleDriveOAuthCallbackHtml({
            ok: false,
            errorMessage: errMsg,
          }),
          () => {
            void trackServerClose(attempt.server);
          },
        );
        return;
      }

      const accessToken = tokenJson.access_token;
      const refreshToken =
        typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token
          ? tokenJson.refresh_token
          : '';
      const expiresInSec =
        typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
          ? tokenJson.expires_in
          : 3600;
      const expiresAt = Date.now() + expiresInSec * 1000;
      const scopes = parseScopes(tokenJson.scope);

      let user: GoogleDriveAuthUser = {
        email: null,
        displayName: null,
        photoUrl: null,
      };
      try {
        const userinfoRes = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        });
        if (userinfoRes.ok) {
          const info = (await userinfoRes.json().catch(() => null)) as Record<string, unknown> | null;
          if (info) {
            user = {
              email: typeof info.email === 'string' ? info.email : null,
              displayName: typeof info.name === 'string' ? info.name : null,
              photoUrl: typeof info.picture === 'string' ? info.picture : null,
            };
          }
        }
      } catch {
        // Non-fatal fallback to id_token claims below
      }

      if (!user.email && !user.displayName) {
        const claims = decodeJwtPayloadClaims(tokenJson.id_token);
        if (claims) {
          user = {
            email: typeof claims.email === 'string' ? claims.email : null,
            displayName: typeof claims.name === 'string' ? claims.name : null,
            photoUrl: typeof claims.picture === 'string' ? claims.picture : null,
          };
        }
      }

      const nextCreds: StoredCredentialsPayload = {
        refreshToken,
        accessToken,
        expiresAt,
        scopes,
        user,
        clientId: attempt.clientId,
      };

      persistCredentials(nextCreds);
      storedCredentials = nextCreds;
      credentialsLoaded = true;
      lastError = null;
      authGeneration += 1;

      try {
        options.onOAuthFocusMainWindow?.();
      } catch {
        // Main window focus hook must never fail the OAuth callback response
      }

      sendHtmlResponse(
        res,
        200,
        renderGoogleDriveOAuthCallbackHtml({
          ok: true,
          userEmail: user.email,
        }),
        () => {
          void trackServerClose(attempt.server);
        },
      );
    } catch {
      const errMsg = 'Failed to complete Google OAuth token exchange.';
      lastError = errMsg;
      sendHtmlResponse(
        res,
        502,
        renderGoogleDriveOAuthCallbackHtml({
          ok: false,
          errorMessage: errMsg,
        }),
        () => {
          void trackServerClose(attempt.server);
        },
      );
    }
  };

  const startAuth = async (): Promise<GoogleDriveStartAuthResult> => {
    const prevLock = startAuthLock;
    let releaseLock!: () => void;
    startAuthLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;

    try {
      const clientConfig = resolveClientConfig();
      if (!clientConfig.clientId) {
        throw new GoogleDriveOAuthError(
          400,
          'GOOGLE_DRIVE_NOT_CONFIGURED',
          'Google Drive OAuth Client ID is not configured.',
        );
      }

      await closeActiveAttempt();
      lastError = null;

      const attemptId = crypto.randomUUID();
      const state = crypto.randomBytes(32).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'ascii')
        .digest('base64url');

      let attemptRef: ActiveOAuthAttempt | null = null;
      const server = http.createServer((req, res) => {
        if (!attemptRef) {
          res.statusCode = 503;
          res.setHeader('Connection', 'close');
          res.end('OAuth server initializing');
          return;
        }
        void handleOAuthCallback(attemptRef, req, res);
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          reject(err);
        };
        server.once('error', onError);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', onError);
          resolve();
        });
      });

      const address = server.address() as AddressInfo | null;
      if (!address || typeof address.port !== 'number') {
        await trackServerClose(server);
        throw new GoogleDriveOAuthError(
          500,
          'GOOGLE_DRIVE_LOOPBACK_BIND_FAILED',
          'Failed to bind loopback OAuth callback port.',
        );
      }

      const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
      const expiresAt = Date.now() + attemptTimeoutMs;

      const timer = setTimeout(() => {
        if (attemptRef && activeAttempt === attemptRef) {
          activeAttempt = null;
          attemptRef.settled = true;
          lastError = 'Google Drive sign-in timed out. Please try again.';
          void trackServerClose(attemptRef.server);
        }
      }, attemptTimeoutMs);
      timer.unref?.();

      attemptRef = {
        attemptId,
        state,
        codeVerifier,
        clientId: clientConfig.clientId,
        clientSecret: clientConfig.clientSecret,
        redirectUri,
        expiresAt,
        server,
        timer,
        settled: false,
      };
      activeAttempt = attemptRef;

      const authUrl = new URL(GOOGLE_AUTH_ENDPOINT);
      authUrl.searchParams.set('client_id', clientConfig.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', GOOGLE_DRIVE_OAUTH_SCOPES.join(' '));
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');

      return {
        authUrl: authUrl.toString(),
        attemptId,
        redirectUri,
        expiresAt,
      };
    } finally {
      releaseLock();
    }
  };

  const performTokenRefresh = async (
    credsSnapshot: StoredCredentialsPayload,
    generationSnapshot: number,
  ): Promise<GoogleDriveAccessTokenResult> => {
    if (!credsSnapshot.refreshToken) {
      throw new GoogleDriveOAuthError(
        401,
        'GOOGLE_DRIVE_NOT_CONNECTED',
        'Google Drive refresh token is missing. Please sign in again.',
      );
    }

    const clientConfig = resolveClientConfig();
    const effectiveClientId = clientConfig.clientId || credsSnapshot.clientId || '';
    const effectiveClientSecret = clientConfig.clientId ? clientConfig.clientSecret : '';

    if (!effectiveClientId) {
      throw new GoogleDriveOAuthError(
        401,
        'GOOGLE_DRIVE_NOT_CONNECTED',
        'Google Drive OAuth Client ID is not configured.',
      );
    }

    const bodyParams = new URLSearchParams({
      client_id: effectiveClientId,
      refresh_token: credsSnapshot.refreshToken,
      grant_type: 'refresh_token',
    });
    if (effectiveClientSecret) {
      bodyParams.set('client_secret', effectiveClientSecret);
    }

    let tokenRes: globalThis.Response;
    try {
      tokenRes = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: bodyParams.toString(),
      });
    } catch {
      throw new GoogleDriveOAuthError(
        503,
        'GOOGLE_DRIVE_TOKEN_REFRESH_UNAVAILABLE',
        'Unable to reach Google OAuth token service.',
      );
    }

    const tokenJson = (await tokenRes.json().catch(() => null)) as
      | Record<string, unknown>
      | null;

    if (!tokenRes.ok) {
      const oauthErr = typeof tokenJson?.error === 'string' ? tokenJson.error : '';
      if (oauthErr === 'invalid_grant') {
        if (generationSnapshot === authGeneration) {
          storedCredentials = null;
          credentialsLoaded = true;
          lastError = 'Google Drive authorization expired or was revoked. Please sign in again.';
          unlinkIfExists(credentialsPath);
        }
        throw new GoogleDriveOAuthError(
          401,
          'GOOGLE_DRIVE_TOKEN_REVOKED',
          'Google Drive authorization was revoked or expired (invalid_grant).',
        );
      }

      const upstreamStatus = tokenRes.status === 503 ? 503 : 502;
      throw new GoogleDriveOAuthError(
        upstreamStatus,
        'GOOGLE_DRIVE_TOKEN_REFRESH_FAILED',
        `Google OAuth token refresh failed with HTTP ${tokenRes.status}.`,
      );
    }

    if (!tokenJson || typeof tokenJson.access_token !== 'string' || !tokenJson.access_token) {
      throw new GoogleDriveOAuthError(
        502,
        'GOOGLE_DRIVE_TOKEN_REFRESH_FAILED',
        'Google OAuth token endpoint returned an invalid payload.',
      );
    }

    const accessToken = tokenJson.access_token;
    const expiresInSec =
      typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
        ? tokenJson.expires_in
        : 3600;
    const expiresAt = Date.now() + expiresInSec * 1000;

    if (generationSnapshot !== authGeneration) {
      throw new GoogleDriveOAuthError(
        401,
        'GOOGLE_DRIVE_NOT_CONNECTED',
        'Google Drive session changed during token refresh.',
      );
    }

    const updatedCreds: StoredCredentialsPayload = {
      refreshToken:
        typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token
          ? tokenJson.refresh_token
          : credsSnapshot.refreshToken,
      accessToken,
      expiresAt,
      scopes:
        typeof tokenJson.scope === 'string' && tokenJson.scope.trim()
          ? parseScopes(tokenJson.scope)
          : credsSnapshot.scopes,
      user: credsSnapshot.user,
      clientId: effectiveClientId,
    };

    persistCredentials(updatedCreds);
    storedCredentials = updatedCreds;
    credentialsLoaded = true;
    lastError = null;

    return { accessToken, expiresAt };
  };

  const getAccessToken = async (
    opts?: { forceRefresh?: boolean },
  ): Promise<GoogleDriveAccessTokenResult> => {
    ensureCredentialsLoaded();
    const creds = storedCredentials;
    if (!hasActiveConnection(creds)) {
      throw new GoogleDriveOAuthError(
        401,
        'GOOGLE_DRIVE_NOT_CONNECTED',
        'Google Drive is not connected.',
      );
    }

    const forceRefresh = opts?.forceRefresh === true;
    if (
      !forceRefresh &&
      creds.accessToken &&
      typeof creds.expiresAt === 'number' &&
      Date.now() < creds.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER_MS
    ) {
      return {
        accessToken: creds.accessToken,
        expiresAt: creds.expiresAt,
      };
    }

    if (!refreshInFlight) {
      const generationSnapshot = authGeneration;
      refreshInFlight = performTokenRefresh(creds, generationSnapshot).finally(() => {
        refreshInFlight = null;
      });
    }

    return refreshInFlight;
  };

  const logout = async (): Promise<GoogleDriveAuthStatus> => {
    ensureCredentialsLoaded();
    const tokenToRevoke =
      storedCredentials?.refreshToken || storedCredentials?.accessToken || null;

    authGeneration += 1;
    storedCredentials = null;
    credentialsLoaded = true;
    lastError = null;
    refreshInFlight = null;

    await closeActiveAttempt();
    unlinkIfExists(credentialsPath);

    if (tokenToRevoke) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      timeout.unref?.();
      try {
        await fetchImpl(GOOGLE_REVOKE_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ token: tokenToRevoke }).toString(),
          signal: controller.signal,
        });
      } catch {
        // Best-effort revocation must never fail local logout
      } finally {
        clearTimeout(timeout);
      }
    }

    return getStatus();
  };

  const setClientConfig = async (
    input: GoogleDriveClientConfigInput,
  ): Promise<GoogleDriveAuthStatus> => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new GoogleDriveOAuthError(
        400,
        'INVALID_CLIENT_CONFIG',
        'Client configuration request body must be a JSON object.',
      );
    }

    if ('clear' in input && input.clear === true) {
      await closeActiveAttempt();
      unlinkIfExists(clientConfigPath);
      lastError = null;
      return getStatus();
    }

    let clientId = '';
    let clientSecret = '';

    if ('credentialsJson' in input && input.credentialsJson !== undefined) {
      let parsed: unknown = input.credentialsJson;
      if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) {
          throw new GoogleDriveOAuthError(
            400,
            'INVALID_CLIENT_CONFIG',
            'Field "credentialsJson" must not be empty.',
          );
        }
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new GoogleDriveOAuthError(
            400,
            'INVALID_CLIENT_CONFIG',
            'Field "credentialsJson" is not valid JSON.',
          );
        }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new GoogleDriveOAuthError(
          400,
          'INVALID_CLIENT_CONFIG',
          'Field "credentialsJson" must be a JSON object.',
        );
      }
      const rootObj = parsed as GoogleDriveCredentialsJsonShape;
      const section =
        typeof rootObj.installed === 'object' && rootObj.installed !== null && !Array.isArray(rootObj.installed)
          ? rootObj.installed
          : typeof rootObj.web === 'object' && rootObj.web !== null && !Array.isArray(rootObj.web)
            ? rootObj.web
            : rootObj;
      clientId = normalizeClientCredentialField(section.client_id, 'client_id', true);
      clientSecret = normalizeClientCredentialField(section.client_secret, 'client_secret', false);
    } else if ('clientId' in input && input.clientId !== undefined) {
      clientId = normalizeClientCredentialField(input.clientId, 'clientId', true);
      clientSecret = normalizeClientCredentialField(input.clientSecret, 'clientSecret', false);
    } else {
      throw new GoogleDriveOAuthError(
        400,
        'INVALID_CLIENT_CONFIG',
        'Provide "{ clear: true }", "{ clientId, clientSecret? }", or "{ credentialsJson }".',
      );
    }

    await closeActiveAttempt();

    const filePayload: PersistedClientConfigFile = {
      version: 1,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      updatedAt: new Date().toISOString(),
    };
    writePrivateFileAtomic(clientConfigPath, `${JSON.stringify(filePayload, null, 2)}\n`);
    lastError = null;
    return getStatus();
  };

  const close = async (): Promise<void> => {
    authGeneration += 1;
    await closeActiveAttempt();
    if (pendingServerCloses.size > 0) {
      await Promise.allSettled(Array.from(pendingServerCloses));
    }
  };

  return {
    getStatus,
    startAuth,
    getAccessToken,
    logout,
    setClientConfig,
    close,
  };
}
