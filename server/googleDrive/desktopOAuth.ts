import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { decryptSecret, encryptSecret, type SecretCryptoOptions } from '../providers/crypto';

declare const __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__: string | undefined;
declare const __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__: string | undefined;

const BUNDLED_GOOGLE_OAUTH_CLIENT_ID =
  typeof __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__ === 'string' ? __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__.trim() : '';
const BUNDLED_GOOGLE_OAUTH_CLIENT_SECRET =
  typeof __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__ === 'string' ? __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__.trim() : '';

export const GOOGLE_DRIVE_OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive',
] as const;

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const CREDENTIALS_FILENAME = 'google-drive-credentials.enc.json';
const CLIENT_CONFIG_FILENAME = 'google-drive-oauth-client.json';
const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000;
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60_000;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface GoogleDriveSecretProtector {
  isAvailable?: () => boolean;
  encryptString: (plaintext: string) => Buffer | string;
  decryptString: (payload: Buffer | string) => string;
}

export type GoogleDriveConfigSource = 'env' | 'bundled' | 'user_file' | 'none';
export type GoogleDriveAuthStage =
  | 'idle' | 'waiting_callback' | 'exchanging_token' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

export interface GoogleDriveAuthUser {
  email: string | null;
  displayName: string | null;
  photoUrl: string | null;
}
export interface GoogleDriveAuthStatus {
  configured: boolean;
  connected: boolean;
  authInProgress: boolean;
  attemptId?: string | null;
  authStage?: GoogleDriveAuthStage;
  user: GoogleDriveAuthUser | null;
  scopes: string[];
  configSource: GoogleDriveConfigSource;
  clientIdHint?: string | null;
  error?: string | null;
  errorCode?: string | null;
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
  installed?: { client_id?: string; client_secret?: string };
  web?: { client_id?: string; client_secret?: string };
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
interface ActiveOAuthAttempt {
  attemptId: string;
  generation: number;
  stage: Exclude<GoogleDriveAuthStage, 'idle'>;
  state: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  expiresAt: number;
  server: http.Server;
  timer: NodeJS.Timeout;
  abortController: AbortController;
  settled: boolean;
}

const SAFE_CALLBACK_MESSAGES = {
  access_denied:
    'Google 云端硬盘授权已取消（access_denied），请返回 FieldNotes 重试。 / Google Drive authorization was cancelled (access_denied). Return to FieldNotes to try again.',
  state_mismatch:
    'OAuth 状态校验未通过（state_mismatch），请返回 FieldNotes 重新发起授权。 / OAuth state validation failed (state_mismatch). Return to FieldNotes and start sign-in again.',
  missing_code:
    'Google 未返回授权码（missing_code），请返回 FieldNotes 重试。 / Google did not return an authorization code (missing_code). Return to FieldNotes to try again.',
  token_exchange_failed:
    'Google 授权令牌交换失败（token_exchange_failed），请检查 OAuth 客户端配置后重试。 / Failed to complete Google token exchange (token_exchange_failed). Check your OAuth client configuration and try again.',
  timeout:
    'Google 云端硬盘授权已超时（timeout），请返回 FieldNotes 重试。 / Google Drive sign-in timed out (timeout). Return to FieldNotes to try again.',
  session_cancelled:
    '当前授权会话已取消或已失效（session_cancelled），请返回 FieldNotes 重试。 / This authorization session was cancelled or is no longer active (session_cancelled). Return to FieldNotes to try again.',
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const cleanStr = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sanitizeOAuthErrorCode = (raw: unknown): string => {
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return /^[a-z0-9_]{1,48}$/.test(t) ? t : 'oauth_error';
};
const mapProviderCallbackError = (raw: string) => {
  const errorCode = sanitizeOAuthErrorCode(raw);
  return {
    errorCode,
    message:
      errorCode === 'access_denied'
        ? SAFE_CALLBACK_MESSAGES.access_denied
        : `Google 授权未完成（${errorCode}），请返回 FieldNotes 重试。 / Google authorization could not be completed (${errorCode}). Return to FieldNotes to try again.`,
  };
};
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function constantTimeEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function isProtectorAvailable(p?: GoogleDriveSecretProtector): p is GoogleDriveSecretProtector {
  if (!p) return false;
  if (typeof p.isAvailable !== 'function') return true;
  try { return p.isAvailable() === true; } catch { return false; }
}

function formatClientIdHint(clientId: string): string | null {
  const t = clientId.trim();
  if (!t) return null;
  const suffix = '.apps.googleusercontent.com';
  if (t.endsWith(suffix) && t.length > suffix.length + 12) return `${t.slice(0, 12)}…${suffix}`;
  return t.length > 24 ? `${t.slice(0, 10)}…${t.slice(-8)}` : t;
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

function unlinkIfExists(filePath: string): void {
  try { fs.unlinkSync(filePath); } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
  }
}

function decodeJwtPayloadClaims(idToken: unknown): Record<string, unknown> | null {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch { return null; }
}

function parseScopes(rawScope: unknown): string[] {
  const scopes = typeof rawScope === 'string' ? rawScope.trim().split(/\s+/).filter(Boolean) : [];
  return scopes.length > 0 ? scopes : [...GOOGLE_DRIVE_OAUTH_SCOPES];
}

function normalizeClientCredentialField(raw: unknown, fieldName: string, required: boolean): string {
  const invalid = (msg: string): never => { throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', msg); };
  if (raw === undefined || raw === null) {
    if (required) invalid(`Field "${fieldName}" is required.`);
    return '';
  }
  if (typeof raw !== 'string') invalid(`Field "${fieldName}" must be a string.`);
  const rawStr = raw as string;
  if (CONTROL_CHAR_RE.test(rawStr)) invalid(`Field "${fieldName}" must not contain control characters.`);
  const trimmed = rawStr.trim();
  if (required && !trimmed) invalid(`Field "${fieldName}" must not be empty.`);
  if (trimmed.length > 512) invalid(`Field "${fieldName}" is too long.`);
  if (fieldName === 'clientId' && /\s/.test(trimmed)) invalid('Field "clientId" must not contain whitespace.');
  return trimmed;
}

export function renderGoogleDriveOAuthCallbackHtml(params: {
  ok: boolean;
  userEmail?: string | null;
  errorMessage?: string | null;
}): string {
  const title = params.ok ? 'Google Drive Connected — FieldNotes' : 'Google Drive Authorization Failed — FieldNotes';
  const zh = params.ok ? '已连接 Google 云端硬盘，请返回 FieldNotes 继续使用' : 'Google 云端硬盘授权未完成，请返回 FieldNotes 重试';
  const en = params.ok
    ? 'Google Drive connected — return to FieldNotes to continue'
    : 'Google Drive authorization did not complete — return to FieldNotes to try again';
  const detail = params.ok
    ? params.userEmail ? `Signed in as ${params.userEmail}` : 'You may close this browser tab now.'
    : params.errorMessage || 'Authorization was declined or could not be verified.';
  const svg = params.ok
    ? '<polyline points="20 6 9 17 4 12"></polyline>'
    : '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>';
  // Neutral surfaces + cobalt/green/crimson inks only (zero OKLCH 270°-330° purple, zero backdrop-filter/gradients)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root{color-scheme:light dark;--bg: #FFFFFF;--surface: #FAFAFB;--border: #E6E8EC;--ink: #111318;--ink-muted: #585C64;--accent: #1258DC;--success: #16A34A;--success-tint: #ECFDF3;--success-border: #BBF7D0;--danger: #A63446;--danger-tint: #FDF2F4;--danger-border: #F5D0D6;--shadow: 0 10px 28px rgba(17,19,24,0.08)}
    @media (prefers-color-scheme: dark){:root{--bg: #0F1115;--surface: #1A1D22;--border: #26292E;--ink: #F3F5F8;--ink-muted: #9CA0A6;--accent: #60A5FA;--success: #22C55E;--success-tint: #11281B;--success-border: #1E462E;--danger: #F87171;--danger-tint: #2B1717;--danger-border: #5C2828;--shadow: 0 14px 36px rgba(0,0,0,0.45)}}
    *{box-sizing:border-box}
    html,body{margin:0;padding:0;min-height:100%;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
    body{display:flex;align-items:center;justify-content:center;padding:24px}
    .card{width:100%;max-width:460px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:28px 24px;box-shadow:var(--shadow);text-align:center}
    .brand{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--accent);margin-bottom:16px}
    .badge{width:44px;height:44px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;margin:0 auto 16px}
    .badge-ok{color:var(--success);background:var(--success-tint);border:1px solid var(--success-border)}
    .badge-err{color:var(--danger);background:var(--danger-tint);border:1px solid var(--danger-border)}
    h1{margin:0 0 8px;font-size:18px;font-weight:600;line-height:1.45;color:var(--ink)}
    .subtitle{margin:0 0 14px;font-size:14px;line-height:1.5;color:var(--ink-muted)}
    .detail{margin:0;padding-top:14px;border-top:1px solid var(--border);font-size:13px;line-height:1.5;color:var(--ink-muted);word-break:break-word}
  </style>
</head>
<body>
  <main class="card" role="main">
    <div class="brand">FieldNotes</div>
    <div><div class="badge ${params.ok ? 'badge-ok' : 'badge-err'}" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${svg}</svg></div></div>
    <h1>${escapeHtml(zh)}</h1>
    <p class="subtitle">${escapeHtml(en)}</p>
    <p class="detail">${escapeHtml(detail)}</p>
  </main>
</body>
</html>
`;
}

const closeHttpServerGracefully = (server: http.Server): Promise<void> => new Promise((resolve) => {
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      resolve();
    }
  };
  const timer = setTimeout(() => {
    server.closeAllConnections?.();
    finish();
  }, 1500);
  timer.unref?.();
  try {
    server.close(() => {
      clearTimeout(timer);
      finish();
    });
    server.closeIdleConnections?.();
  } catch {
    clearTimeout(timer);
    finish();
  }
});
const sendPlain = (res: http.ServerResponse, status: number, text?: string): void => {
  res.statusCode = status;
  if (text !== undefined) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Connection', 'close');
  res.end(text);
};

export function createGoogleDriveDesktopOAuthService(
  options: GoogleDriveDesktopOAuthOptions,
): GoogleDriveDesktopOAuthService {
  const baseDataDir = path.resolve(options.baseDataDir);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const secretKeyPath = path.resolve(
    options.secretKeyPath?.trim() || env.FIELDNOTES_SECRET_KEY_PATH?.trim() || path.join(baseDataDir, '.secret.key'),
  );
  const cryptoOptions: SecretCryptoOptions = { masterKey: options.masterKey, secretKeyPath, env };
  const credentialsPath = path.join(baseDataDir, CREDENTIALS_FILENAME);
  const clientConfigPath = path.join(baseDataDir, CLIENT_CONFIG_FILENAME);
  const attemptTimeoutMs = Math.max(100, options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS);
  const bundledClientId = (options.bundledClientId ?? BUNDLED_GOOGLE_OAUTH_CLIENT_ID).trim();
  const bundledClientSecret = (options.bundledClientSecret ?? BUNDLED_GOOGLE_OAUTH_CLIENT_SECRET).trim();

  let credentialsLoaded = false;
  let storedCredentials: StoredCredentialsPayload | null = null;
  let lastError: string | null = null;
  let lastErrorCode: string | null = null;
  let lastAttemptId: string | null = null;
  let lastAttemptStage: GoogleDriveAuthStage = 'idle';
  let activeAttempt: ActiveOAuthAttempt | null = null;
  let refreshInFlight: Promise<GoogleDriveAccessTokenResult> | null = null;
  let authGeneration = 0;
  let sessionGeneration = 0;
  let startAuthLock: Promise<void> = Promise.resolve();
  const pendingServerCloses = new Set<Promise<void>>();

  const trackServerClose = (server: http.Server): Promise<void> => {
    const p = closeHttpServerGracefully(server).finally(() => pendingServerCloses.delete(p));
    pendingServerCloses.add(p);
    return p;
  };

  const resolveClientConfig = (): { clientId: string; clientSecret: string; configSource: GoogleDriveConfigSource } => {
    const envPairs: Array<[string | undefined, string | undefined]> = [
      [env.FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID, env.FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET],
      [env.GOOGLE_OAUTH_CLIENT_ID, env.GOOGLE_OAUTH_CLIENT_SECRET],
    ];
    for (const [id, secret] of envPairs) {
      if (id?.trim()) return { clientId: id.trim(), clientSecret: (secret ?? '').trim(), configSource: 'env' };
    }
    if (bundledClientId) return { clientId: bundledClientId, clientSecret: bundledClientSecret, configSource: 'bundled' };
    try {
      if (fs.existsSync(clientConfigPath)) {
        const parsed: unknown = JSON.parse(fs.readFileSync(clientConfigPath, 'utf8'));
        const clientId = isRecord(parsed) ? cleanStr(parsed.clientId) : null;
        if (clientId) {
          return { clientId, clientSecret: isRecord(parsed) ? cleanStr(parsed.clientSecret) ?? '' : '', configSource: 'user_file' };
        }
      }
    } catch { /* ignore unreadable config */ }
    return { clientId: '', clientSecret: '', configSource: 'none' };
  };

  const encryptPayload = (plaintext: string): PersistedCredentialsEnvelope => {
    const updatedAt = new Date().toISOString();
    if (isProtectorAvailable(options.secretProtector)) {
      const out = options.secretProtector.encryptString(plaintext);
      return Buffer.isBuffer(out)
        ? { version: 1, scheme: 'protector', payloadEncoding: 'base64', payload: out.toString('base64'), updatedAt }
        : { version: 1, scheme: 'protector', payloadEncoding: 'utf8', payload: String(out), updatedAt };
    }
    return { version: 1, scheme: 'aes-256-gcm', payloadEncoding: 'utf8', payload: encryptSecret(plaintext, cryptoOptions), updatedAt };
  };

  const decryptEnvelope = (envObj: PersistedCredentialsEnvelope): string => {
    if (envObj.scheme !== 'protector') return decryptSecret(envObj.payload, cryptoOptions);
    if (!isProtectorAvailable(options.secretProtector)) throw new Error('Desktop secret protector is unavailable.');
    return options.secretProtector.decryptString(
      envObj.payloadEncoding === 'base64' ? Buffer.from(envObj.payload, 'base64') : envObj.payload,
    );
  };

  const persistCredentials = (creds: StoredCredentialsPayload): void => {
    writePrivateFileAtomic(credentialsPath, `${JSON.stringify(encryptPayload(JSON.stringify(creds)), null, 2)}\n`);
  };

  const ensureCredentialsLoaded = (): void => {
    if (credentialsLoaded) return;
    if (!fs.existsSync(credentialsPath)) {
      credentialsLoaded = true;
      storedCredentials = null;
      return;
    }
    const failLoad = (msg: string) => {
      credentialsLoaded = true;
      storedCredentials = null;
      lastError = msg;
      lastErrorCode = 'credentials_load_failed';
    };
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
      if (
        !isRecord(parsed) || typeof parsed.payload !== 'string' ||
        (parsed.scheme !== 'protector' && parsed.scheme !== 'aes-256-gcm')
      ) return failLoad('Saved Google Drive credentials format was invalid.');

      const obj: unknown = JSON.parse(decryptEnvelope(parsed as unknown as PersistedCredentialsEnvelope));
      if (!isRecord(obj)) return failLoad('Decrypted Google Drive credentials were invalid.');

      const scopes = Array.isArray(obj.scopes)
        ? obj.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : [...GOOGLE_DRIVE_OAUTH_SCOPES];
      const user: GoogleDriveAuthUser | null = isRecord(obj.user)
        ? {
            email: typeof obj.user.email === 'string' ? obj.user.email : null,
            displayName: typeof obj.user.displayName === 'string' ? obj.user.displayName : null,
            photoUrl: typeof obj.user.photoUrl === 'string' ? obj.user.photoUrl : null,
          }
        : null;
      storedCredentials = {
        refreshToken: typeof obj.refreshToken === 'string' ? obj.refreshToken : '',
        ...(typeof obj.accessToken === 'string' && obj.accessToken ? { accessToken: obj.accessToken } : {}),
        ...(typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? { expiresAt: obj.expiresAt } : {}),
        scopes: scopes.length > 0 ? scopes : [...GOOGLE_DRIVE_OAUTH_SCOPES],
        user,
        ...(typeof obj.clientId === 'string' ? { clientId: obj.clientId } : {}),
      };
      credentialsLoaded = true;
    } catch (err) {
      storedCredentials = null;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Desktop secret protector is unavailable')) lastError = msg;
      else {
        credentialsLoaded = true;
        lastError = 'Unable to decrypt saved Google Drive credentials.';
      }
      lastErrorCode = 'credentials_load_failed';
    }
  };

  const isAttemptCurrent = (a: ActiveOAuthAttempt): boolean =>
    sessionGeneration === a.generation && activeAttempt === a && !a.abortController.signal.aborted;

  const hasActiveConnection = (c: StoredCredentialsPayload | null): c is StoredCredentialsPayload =>
    Boolean(c && (c.refreshToken || (c.accessToken && (!c.expiresAt || Date.now() < c.expiresAt))));

  const finishAttempt = (a: ActiveOAuthAttempt, stage: 'succeeded' | 'failed', errCode: string | null, errMsg: string | null) => {
    a.stage = stage;
    a.settled = true;
    clearTimeout(a.timer);
    if (activeAttempt === a) activeAttempt = null;
    lastAttemptId = a.attemptId;
    lastAttemptStage = stage;
    lastErrorCode = errCode;
    lastError = errMsg;
  };

  const closeActiveAttempt = async (reasonStage: 'cancelled' | 'timed_out' | 'failed' = 'cancelled'): Promise<void> => {
    const attempt = activeAttempt;
    activeAttempt = null;
    if (!attempt) return;
    const prevStage = attempt.stage;
    if (prevStage === 'waiting_callback' || prevStage === 'exchanging_token') {
      attempt.stage = reasonStage;
      lastAttemptId = attempt.attemptId;
      lastAttemptStage = reasonStage;
    }
    attempt.settled = true;
    clearTimeout(attempt.timer);
    attempt.abortController.abort();
    const closePromise = trackServerClose(attempt.server);
    if (prevStage === 'exchanging_token') {
      await Promise.race([
        closePromise,
        new Promise<void>((r) => {
          const t = setTimeout(r, 25);
          t.unref?.();
        }),
      ]);
    } else {
      await closePromise;
    }
  };

  const getStatus = (): GoogleDriveAuthStatus => {
    ensureCredentialsLoaded();
    const cfg = resolveClientConfig();
    const connected = hasActiveConnection(storedCredentials);
    return {
      configured: Boolean(cfg.clientId),
      connected,
      authInProgress: Boolean(activeAttempt && (activeAttempt.stage === 'waiting_callback' || activeAttempt.stage === 'exchanging_token')),
      attemptId: activeAttempt?.attemptId ?? lastAttemptId,
      authStage: activeAttempt?.stage ?? (connected ? 'succeeded' : lastAttemptStage),
      user: connected ? storedCredentials?.user ?? null : null,
      scopes: connected ? [...(storedCredentials?.scopes.length ? storedCredentials.scopes : GOOGLE_DRIVE_OAUTH_SCOPES)] : [],
      configSource: cfg.configSource,
      clientIdHint: cfg.clientId ? formatClientIdHint(cfg.clientId) : null,
      error: lastError,
      errorCode: lastErrorCode,
    };
  };

  const sendHtmlResponse = (res: http.ServerResponse, statusCode: number, html: string, onFlushed?: () => void): void => {
    if (res.writableEnded || res.destroyed) return void onFlushed?.();
    res.statusCode = statusCode;
    for (const [k, v] of [['Content-Type', 'text/html; charset=utf-8'], ['Content-Security-Policy', CSP_HEADER], ['X-Content-Type-Options', 'nosniff'], ['Referrer-Policy', 'no-referrer'], ['Cache-Control', 'no-store'], ['Connection', 'close']] as const) res.setHeader(k, v);
    res.end(html, () => onFlushed?.());
  };

  const sendCallbackHtml = (
    res: http.ServerResponse,
    status: number,
    ok: boolean,
    opts: { userEmail?: string | null; errorMessage?: string | null },
    closeServerOf?: ActiveOAuthAttempt,
  ) => sendHtmlResponse(res, status, renderGoogleDriveOAuthCallbackHtml({ ok, ...opts }), closeServerOf ? () => { void trackServerClose(closeServerOf.server); } : undefined);

  const respondCancelledAndClose = (a: ActiveOAuthAttempt, res: http.ServerResponse): void => {
    clearTimeout(a.timer);
    sendCallbackHtml(
      res, 409, false,
      { errorMessage: a.stage === 'timed_out' ? SAFE_CALLBACK_MESSAGES.timeout : SAFE_CALLBACK_MESSAGES.session_cancelled },
      a,
    );
  };

  const failCallback = (a: ActiveOAuthAttempt, res: http.ServerResponse, status: number, code: string, message: string) => {
    finishAttempt(a, 'failed', code, message);
    sendCallbackHtml(res, status, false, { errorMessage: message }, a);
  };

  const postTokenForm = (params: Record<string, string>, clientSecret: string, signal?: AbortSignal) => {
    const body = new URLSearchParams(params);
    if (clientSecret) body.set('client_secret', clientSecret);
    return fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      ...(signal ? { signal } : {}),
    });
  };

  const handleOAuthCallback = async (attempt: ActiveOAuthAttempt, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (req.method !== 'GET') return sendPlain(res, 405, 'Method Not Allowed');
    let requestUrl: URL;
    try { requestUrl = new URL(req.url ?? '/', attempt.redirectUri); } catch { return sendPlain(res, 400, 'Bad Request'); }
    if (requestUrl.pathname === '/favicon.ico') return sendPlain(res, 204);
    if (requestUrl.pathname !== '/oauth2callback') return sendPlain(res, 404, 'Not Found');

    if (attempt.stage !== 'waiting_callback' || attempt.settled || !isAttemptCurrent(attempt)) {
      return sendCallbackHtml(res, 409, false, {
        errorMessage: attempt.stage === 'timed_out' ? SAFE_CALLBACK_MESSAGES.timeout : SAFE_CALLBACK_MESSAGES.session_cancelled,
      });
    }

    const returnedState = requestUrl.searchParams.get('state');
    const oauthError = requestUrl.searchParams.get('error');
    const code = requestUrl.searchParams.get('code');

    if (returnedState === null || !constantTimeEqual(attempt.state, returnedState)) {
      if (oauthError && returnedState === null) {
        const mapped = mapProviderCallbackError(oauthError);
        return failCallback(attempt, res, 400, mapped.errorCode, mapped.message);
      }
      lastError = SAFE_CALLBACK_MESSAGES.state_mismatch;
      lastErrorCode = 'state_mismatch';
      return sendCallbackHtml(res, 400, false, { errorMessage: SAFE_CALLBACK_MESSAGES.state_mismatch });
    }
    if (oauthError) {
      const mapped = mapProviderCallbackError(oauthError);
      return failCallback(attempt, res, 400, mapped.errorCode, mapped.message);
    }
    if (!code || !code.trim()) {
      return failCallback(attempt, res, 400, 'missing_code', SAFE_CALLBACK_MESSAGES.missing_code);
    }

    attempt.stage = 'exchanging_token';
    lastAttemptId = attempt.attemptId;
    lastAttemptStage = 'exchanging_token';

    try {
      const tokenRes = await postTokenForm(
        { code: code.trim(), client_id: attempt.clientId, code_verifier: attempt.codeVerifier, redirect_uri: attempt.redirectUri, grant_type: 'authorization_code' },
        attempt.clientSecret,
        attempt.abortController.signal,
      );
      const tokenJson = (await tokenRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!isAttemptCurrent(attempt)) return respondCancelledAndClose(attempt, res);
      if (!tokenRes.ok || !tokenJson || typeof tokenJson.access_token !== 'string' || !tokenJson.access_token) {
        return failCallback(attempt, res, 502, 'token_exchange_failed', SAFE_CALLBACK_MESSAGES.token_exchange_failed);
      }

      const accessToken = tokenJson.access_token;
      const expiresInSec = typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0 ? tokenJson.expires_in : 3600;
      let user: GoogleDriveAuthUser = { email: null, displayName: null, photoUrl: null };
      try {
        const uiRes = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: attempt.abortController.signal,
        });
        if (uiRes.ok) {
          const info = (await uiRes.json().catch(() => null)) as Record<string, unknown> | null;
          if (isRecord(info)) user = { email: cleanStr(info.email), displayName: cleanStr(info.name), photoUrl: cleanStr(info.picture) };
        }
      } catch { /* non-fatal fallback to id_token claims */ }

      if (!user.email || !user.displayName || !user.photoUrl) {
        const claims = decodeJwtPayloadClaims(tokenJson.id_token);
        if (claims) {
          user = {
            email: user.email ?? cleanStr(claims.email),
            displayName: user.displayName ?? cleanStr(claims.name),
            photoUrl: user.photoUrl ?? cleanStr(claims.picture),
          };
        }
      }
      if (!isAttemptCurrent(attempt)) return respondCancelledAndClose(attempt, res);

      const nextCreds: StoredCredentialsPayload = {
        refreshToken: typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token ? tokenJson.refresh_token : '',
        accessToken,
        expiresAt: Date.now() + expiresInSec * 1000,
        scopes: parseScopes(tokenJson.scope),
        user,
        clientId: attempt.clientId,
      };
      if (!isAttemptCurrent(attempt)) return respondCancelledAndClose(attempt, res);

      persistCredentials(nextCreds);
      storedCredentials = nextCreds;
      credentialsLoaded = true;
      authGeneration += 1;
      finishAttempt(attempt, 'succeeded', null, null);
      try { options.onOAuthFocusMainWindow?.(); } catch { /* ignore focus hook failure */ }
      sendCallbackHtml(res, 200, true, { userEmail: user.email }, attempt);
    } catch {
      if (!isAttemptCurrent(attempt)) return respondCancelledAndClose(attempt, res);
      failCallback(attempt, res, 502, 'token_exchange_failed', SAFE_CALLBACK_MESSAGES.token_exchange_failed);
    }
  };

  const startAuth = async (): Promise<GoogleDriveStartAuthResult> => {
    const prevLock = startAuthLock;
    let releaseLock!: () => void;
    startAuthLock = new Promise<void>((r) => { releaseLock = r; });
    await prevLock;

    try {
      const cfg = resolveClientConfig();
      if (!cfg.clientId) throw new GoogleDriveOAuthError(400, 'GOOGLE_DRIVE_NOT_CONFIGURED', 'Google Drive OAuth Client ID is not configured.');
      const generation = ++sessionGeneration;
      await closeActiveAttempt('cancelled');
      lastError = null;
      lastErrorCode = null;

      const attemptId = crypto.randomUUID();
      const state = crypto.randomBytes(32).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
      const abortController = new AbortController();

      let attemptRef: ActiveOAuthAttempt | null = null;
      const server = http.createServer((req, res) => {
        if (!attemptRef) return sendPlain(res, 503);
        void handleOAuthCallback(attemptRef, req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });

      if (generation !== sessionGeneration) {
        await trackServerClose(server);
        throw new GoogleDriveOAuthError(409, 'GOOGLE_DRIVE_AUTH_CANCELLED', 'Google Drive authorization was superseded before starting.');
      }
      const address = server.address() as AddressInfo | null;
      if (!address || typeof address.port !== 'number') {
        await trackServerClose(server);
        throw new GoogleDriveOAuthError(500, 'GOOGLE_DRIVE_LOOPBACK_BIND_FAILED', 'Failed to bind loopback OAuth callback port.');
      }

      const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
      const expiresAt = Date.now() + attemptTimeoutMs;
      const timer = setTimeout(() => {
        if (attemptRef && activeAttempt === attemptRef && !attemptRef.abortController.signal.aborted) {
          attemptRef.abortController.abort();
          attemptRef.stage = 'timed_out';
          attemptRef.settled = true;
          activeAttempt = null;
          lastAttemptId = attemptRef.attemptId;
          lastAttemptStage = 'timed_out';
          lastErrorCode = 'timeout';
          lastError = SAFE_CALLBACK_MESSAGES.timeout;
          void trackServerClose(attemptRef.server);
        }
      }, attemptTimeoutMs);
      timer.unref?.();

      attemptRef = {
        attemptId, generation, stage: 'waiting_callback', state, codeVerifier,
        clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri, expiresAt,
        server, timer, abortController, settled: false,
      };
      activeAttempt = attemptRef;
      lastAttemptId = attemptId;
      lastAttemptStage = 'waiting_callback';

      const authUrl = new URL(GOOGLE_AUTH_ENDPOINT);
      for (const [k, v] of Object.entries({
        client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code',
        scope: GOOGLE_DRIVE_OAUTH_SCOPES.join(' '), code_challenge: codeChallenge,
        code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent',
      })) authUrl.searchParams.set(k, v);
      return { authUrl: authUrl.toString(), attemptId, redirectUri, expiresAt };
    } finally {
      releaseLock();
    }
  };

  const performTokenRefresh = async (creds: StoredCredentialsPayload, genSnapshot: number): Promise<GoogleDriveAccessTokenResult> => {
    if (!creds.refreshToken) throw new GoogleDriveOAuthError(401, 'GOOGLE_DRIVE_NOT_CONNECTED', 'Google Drive refresh token is missing. Please sign in again.');
    const cfg = resolveClientConfig();
    const effectiveClientId = cfg.clientId || creds.clientId || '';
    if (!effectiveClientId) throw new GoogleDriveOAuthError(401, 'GOOGLE_DRIVE_NOT_CONNECTED', 'Google Drive OAuth Client ID is not configured.');

    let tokenRes: globalThis.Response;
    try {
      tokenRes = await postTokenForm(
        { client_id: effectiveClientId, refresh_token: creds.refreshToken, grant_type: 'refresh_token' },
        cfg.clientId ? cfg.clientSecret : '',
      );
    } catch {
      throw new GoogleDriveOAuthError(503, 'GOOGLE_DRIVE_TOKEN_REFRESH_UNAVAILABLE', 'Unable to reach Google OAuth token service.');
    }
    const tokenJson = (await tokenRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (!tokenRes.ok) {
      if (tokenJson?.error === 'invalid_grant') {
        if (genSnapshot === authGeneration) {
          storedCredentials = null;
          credentialsLoaded = true;
          lastError = 'Google Drive authorization expired or was revoked. Please sign in again.';
          lastErrorCode = 'invalid_grant';
          lastAttemptStage = 'failed';
          unlinkIfExists(credentialsPath);
        }
        throw new GoogleDriveOAuthError(401, 'GOOGLE_DRIVE_TOKEN_REVOKED', 'Google Drive authorization was revoked or expired (invalid_grant).');
      }
      throw new GoogleDriveOAuthError(tokenRes.status === 503 ? 503 : 502, 'GOOGLE_DRIVE_TOKEN_REFRESH_FAILED', `Google OAuth token refresh failed with HTTP ${tokenRes.status}.`);
    }
    if (!tokenJson || typeof tokenJson.access_token !== 'string' || !tokenJson.access_token) {
      throw new GoogleDriveOAuthError(502, 'GOOGLE_DRIVE_TOKEN_REFRESH_FAILED', 'Google OAuth token endpoint returned an invalid payload.');
    }
    if (genSnapshot !== authGeneration) {
      throw new GoogleDriveOAuthError(401, 'GOOGLE_DRIVE_NOT_CONNECTED', 'Google Drive session changed during token refresh.');
    }
    const expiresInSec = typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0 ? tokenJson.expires_in : 3600;
    const expiresAt = Date.now() + expiresInSec * 1000;
    const updatedCreds: StoredCredentialsPayload = {
      refreshToken: typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token ? tokenJson.refresh_token : creds.refreshToken,
      accessToken: tokenJson.access_token,
      expiresAt,
      scopes: typeof tokenJson.scope === 'string' && tokenJson.scope.trim() ? parseScopes(tokenJson.scope) : creds.scopes,
      user: creds.user,
      clientId: effectiveClientId,
    };
    persistCredentials(updatedCreds);
    storedCredentials = updatedCreds;
    credentialsLoaded = true;
    lastError = null;
    lastErrorCode = null;
    return { accessToken: tokenJson.access_token, expiresAt };
  };

  const getAccessToken = async (opts?: { forceRefresh?: boolean }): Promise<GoogleDriveAccessTokenResult> => {
    ensureCredentialsLoaded();
    const creds = storedCredentials;
    if (!hasActiveConnection(creds)) throw new GoogleDriveOAuthError(401, 'GOOGLE_DRIVE_NOT_CONNECTED', 'Google Drive is not connected.');
    if (opts?.forceRefresh !== true && creds.accessToken && typeof creds.expiresAt === 'number' && Date.now() < creds.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER_MS) {
      return { accessToken: creds.accessToken, expiresAt: creds.expiresAt };
    }
    if (!refreshInFlight) {
      const genSnapshot = authGeneration;
      refreshInFlight = performTokenRefresh(creds, genSnapshot).finally(() => { refreshInFlight = null; });
    }
    return refreshInFlight;
  };

  const logout = async (): Promise<GoogleDriveAuthStatus> => {
    ensureCredentialsLoaded();
    const tokenToRevoke = storedCredentials?.refreshToken || storedCredentials?.accessToken || null;
    const hadActive = activeAttempt !== null;
    authGeneration += 1;
    sessionGeneration += 1;
    storedCredentials = null;
    credentialsLoaded = true;
    lastError = null;
    refreshInFlight = null;
    await closeActiveAttempt('cancelled');
    if (hadActive) lastErrorCode = 'session_cancelled';
    else {
      lastAttemptId = null;
      lastAttemptStage = 'idle';
      lastErrorCode = null;
    }
    unlinkIfExists(credentialsPath);

    if (tokenToRevoke) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      timeout.unref?.();
      try {
        await fetchImpl(GOOGLE_REVOKE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: tokenToRevoke }).toString(),
          signal: controller.signal,
        });
      } catch { /* best-effort revocation */ } finally { clearTimeout(timeout); }
    }
    return getStatus();
  };

  const setClientConfig = async (input: GoogleDriveClientConfigInput): Promise<GoogleDriveAuthStatus> => {
    if (!isRecord(input)) {
      throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', 'Client configuration request body must be a JSON object.');
    }
    const cancelAndReset = async () => {
      const hadActive = activeAttempt !== null;
      sessionGeneration += 1;
      await closeActiveAttempt('cancelled');
      lastError = null;
      lastErrorCode = hadActive ? 'session_cancelled' : null;
    };
    if ('clear' in input && input.clear === true) {
      await cancelAndReset();
      unlinkIfExists(clientConfigPath);
      return getStatus();
    }

    let clientId = '';
    let clientSecret = '';
    if ('credentialsJson' in input && input.credentialsJson !== undefined) {
      let parsed: unknown = input.credentialsJson;
      if (typeof parsed === 'string') {
        if (!parsed.trim()) throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', 'Field "credentialsJson" must not be empty.');
        try { parsed = JSON.parse(parsed.trim()); } catch {
          throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', 'Field "credentialsJson" is not valid JSON.');
        }
      }
      if (!isRecord(parsed)) throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', 'Field "credentialsJson" must be a JSON object.');
      const section = (isRecord(parsed.installed) ? parsed.installed : isRecord(parsed.web) ? parsed.web : parsed) as Record<string, unknown>;
      clientId = normalizeClientCredentialField(section.client_id, 'client_id', true);
      clientSecret = normalizeClientCredentialField(section.client_secret, 'client_secret', false);
    } else if ('clientId' in input && input.clientId !== undefined) {
      clientId = normalizeClientCredentialField(input.clientId, 'clientId', true);
      clientSecret = normalizeClientCredentialField(input.clientSecret, 'clientSecret', false);
    } else {
      throw new GoogleDriveOAuthError(400, 'INVALID_CLIENT_CONFIG', 'Provide "{ clear: true }", "{ clientId, clientSecret? }", or "{ credentialsJson }".');
    }

    await cancelAndReset();
    writePrivateFileAtomic(
      clientConfigPath,
      `${JSON.stringify({ version: 1, clientId, ...(clientSecret ? { clientSecret } : {}), updatedAt: new Date().toISOString() }, null, 2)}\n`,
    );
    return getStatus();
  };

  const close = async (): Promise<void> => {
    authGeneration += 1;
    sessionGeneration += 1;
    await closeActiveAttempt('cancelled');
    if (pendingServerCloses.size > 0) await Promise.allSettled(Array.from(pendingServerCloses));
  };

  return { getStatus, startAuth, getAccessToken, logout, setClientConfig, close };
}
