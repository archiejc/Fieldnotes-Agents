import { getApiBaseUrl } from '../api/client';

/**
 * Google Drive Desktop OAuth 2.0 scopes requested by the FieldNotes local loopback flow.
 */
export const GOOGLE_DRIVE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive',
] as const;

export type DriveConfigSource = 'env' | 'bundled' | 'user_file' | 'none';

export type DriveAuthStage =
  | 'idle'
  | 'waiting_callback'
  | 'exchanging_token'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export interface DriveAuthUserSummary {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export interface DriveAuthStatusResponse {
  configured: boolean;
  connected: boolean;
  authInProgress: boolean;
  attemptId?: string | null;
  authStage?: DriveAuthStage;
  errorCode?: string | null;
  user: {
    email: string | null;
    displayName: string | null;
    photoUrl: string | null;
  } | null;
  scopes: string[];
  configSource: DriveConfigSource;
  clientIdHint?: string | null;
  error?: string | null;
}

export interface DriveAuthSnapshot {
  configured: boolean;
  connected: boolean;
  authInProgress: boolean;
  attemptId?: string | null;
  authStage?: DriveAuthStage;
  errorCode?: string | null;
  statusLoaded: boolean;
  user: DriveAuthUserSummary | null;
  scopes: string[];
  configSource: DriveConfigSource;
  clientIdHint: string | null;
  hasAccessToken: boolean;
  needsAuth: boolean;
  error: string | null;
  authUrl: string | null;
}

export type SaveGoogleDriveClientConfigPayload =
  | {
      clientId: string;
      clientSecret?: string;
    }
  | {
      credentialsJson:
        | string
        | {
            installed?: { client_id?: string; client_secret?: string };
            web?: { client_id?: string; client_secret?: string };
          };
    };

const ACCESS_TOKEN_REFRESH_BUFFER_MS = 30_000;
const DEFAULT_BROWSER_POLL_INTERVAL_MS = 800;
const DEFAULT_NODE_POLL_INTERVAL_MS = 10;
const DEFAULT_SIGN_IN_TIMEOUT_MS = 190_000;

// Strictly in-memory OAuth access token & session snapshot cache (NEVER written to localStorage/sessionStorage).
let cachedAccessToken: string | null = null;
let cachedAccessTokenExpiresAt = 0;

let configuredState = true;
let connectedState = false;
let authInProgressState = false;
let statusLoadedState = false;
let cachedAttemptId: string | null = null;
let cachedAuthStage: DriveAuthStage = 'idle';
let cachedErrorCode: string | null = null;
let cachedUser: DriveAuthUserSummary | null = null;
let cachedScopes: string[] = [];
let cachedConfigSource: DriveConfigSource = 'none';
let cachedClientIdHint: string | null = null;
let cachedError: string | null = null;
let cachedAuthUrl: string | null = null;

let activeSignInAttemptGen = 0;
let inFlightStatusPromise: Promise<DriveAuthSnapshot> | null = null;
let inFlightTokenPromise: Promise<string | null> | null = null;
let inFlightForceRefreshPromise: Promise<string | null> | null = null;

let customFetchOverride: typeof fetch | null = null;
let pollIntervalOverrideMs: number | null = null;

const subscribers = new Set<(snapshot: DriveAuthSnapshot) => void>();

function driveFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const fn = customFetchOverride ?? globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Fetch implementation is unavailable for Google Drive auth.');
  }
  return fn(input, init);
}

function canFetchDriveApi(): boolean {
  return (
    typeof window !== 'undefined' ||
    customFetchOverride !== null ||
    getApiBaseUrl().length > 0
  );
}

function authEndpoint(pathname: string): string {
  return `${getApiBaseUrl()}${pathname}`;
}

function hasValidCachedAccessToken(): boolean {
  if (!cachedAccessToken) return false;
  return Date.now() < cachedAccessTokenExpiresAt - ACCESS_TOKEN_REFRESH_BUFFER_MS;
}

function toUserSummary(
  user: DriveAuthStatusResponse['user'] | null | undefined,
): DriveAuthUserSummary | null {
  if (!user) return null;
  const uid = (user.email || user.displayName || 'google-drive-user').trim();
  return {
    uid,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    photoURL: user.photoUrl ?? null,
  };
}

function getSnapshot(): DriveAuthSnapshot {
  const hasAccessToken = hasValidCachedAccessToken();
  return {
    configured: configuredState,
    connected: connectedState,
    authInProgress: authInProgressState,
    attemptId: cachedAttemptId,
    authStage: cachedAuthStage,
    errorCode: cachedErrorCode,
    statusLoaded: statusLoadedState,
    user: cachedUser,
    scopes: [...cachedScopes],
    configSource: cachedConfigSource,
    clientIdHint: cachedClientIdHint,
    hasAccessToken,
    needsAuth: !connectedState,
    error: cachedError,
    authUrl: cachedAuthUrl,
  };
}

function notifySubscribers(): void {
  const snap = getSnapshot();
  for (const listener of subscribers) {
    listener(snap);
  }
}

function isPendingAuthStage(stage: DriveAuthStage | undefined): boolean {
  return stage === 'waiting_callback' || stage === 'exchanging_token';
}

function applyStatusResponse(status: DriveAuthStatusResponse): void {
  configuredState = Boolean(status.configured);
  connectedState = Boolean(status.connected);
  authInProgressState = Boolean(
    status.authInProgress || (!connectedState && isPendingAuthStage(status.authStage)),
  );
  statusLoadedState = true;
  cachedAttemptId =
    status.attemptId !== undefined ? (status.attemptId ?? null) : null;
  if (status.authStage !== undefined) {
    cachedAuthStage = status.authStage;
  } else if (connectedState) {
    cachedAuthStage = 'succeeded';
  } else if (authInProgressState) {
    cachedAuthStage = 'waiting_callback';
  } else if (status.error) {
    cachedAuthStage = 'failed';
  } else {
    cachedAuthStage = 'idle';
  }
  cachedErrorCode = status.errorCode ?? null;
  cachedUser = toUserSummary(status.user);
  cachedScopes = Array.isArray(status.scopes) ? [...status.scopes] : [];
  cachedConfigSource = status.configSource ?? 'none';
  cachedClientIdHint = status.clientIdHint ?? null;
  cachedError = status.error ?? null;

  if (!connectedState) {
    cachedAccessToken = null;
    cachedAccessTokenExpiresAt = 0;
  }
  if (!authInProgressState) {
    cachedAuthUrl = null;
  }
}

async function parseAuthError(
  res: Response,
  fallback: string,
): Promise<{ message: string; errorCode?: string }> {
  let message = fallback;
  let errorCode: string | undefined;
  try {
    const body = (await res.json()) as {
      message?: string;
      error?: string;
      errorCode?: string;
      code?: string;
    };
    if (typeof body?.message === 'string' && body.message.trim()) {
      message = body.message;
    } else if (typeof body?.error === 'string' && body.error.trim()) {
      message = body.error;
    }
    errorCode = body?.errorCode ?? body?.code ?? (typeof body?.error === 'string' ? body.error : undefined);
  } catch {
    // Ignore non-JSON error bodies
  }
  return { message, errorCode };
}

async function fetchStatusPayload(): Promise<DriveAuthStatusResponse> {
  const res = await driveFetch(authEndpoint('/api/google-drive/auth/status'), {
    method: 'GET',
  });
  if (!res.ok) {
    const parsed = await parseAuthError(
      res,
      `Failed to read Google Drive status (${res.status})`,
    );
    throw new Error(parsed.message);
  }
  return (await res.json()) as DriveAuthStatusResponse;
}

export async function refreshDriveAuthStatus(): Promise<DriveAuthSnapshot> {
  if (!canFetchDriveApi()) {
    return getSnapshot();
  }
  if (inFlightStatusPromise) {
    return inFlightStatusPromise;
  }

  inFlightStatusPromise = (async () => {
    try {
      const status = await fetchStatusPayload();
      applyStatusResponse(status);
      notifySubscribers();
      return getSnapshot();
    } catch (err) {
      statusLoadedState = true;
      cachedError =
        err instanceof Error
          ? err.message
          : 'Failed to check Google Drive connection status.';
      notifySubscribers();
      return getSnapshot();
    } finally {
      inFlightStatusPromise = null;
    }
  })();

  return inFlightStatusPromise;
}

/**
 * Subscribes to Google Drive Desktop OAuth state and loads current connection
 * status from `/api/google-drive/auth/status` in interactive sessions.
 */
export function initDriveAuth(
  onAuthSuccess?: (user: DriveAuthUserSummary, token: string) => void,
  onAuthFailure?: () => void,
): () => void {
  const unsubscribe = subscribeDriveAuth((snap) => {
    if (snap.connected) {
      const summary = snap.user ?? {
        uid: 'google-drive-user',
        email: null,
        displayName: null,
        photoURL: null,
      };
      onAuthSuccess?.(summary, cachedAccessToken ?? '');
    } else {
      onAuthFailure?.();
    }
  });

  if (canFetchDriveApi()) {
    void refreshDriveAuthStatus();
  }

  return unsubscribe;
}

export function subscribeDriveAuth(
  listener: (snapshot: DriveAuthSnapshot) => void,
): () => void {
  subscribers.add(listener);
  listener(getSnapshot());
  return () => {
    subscribers.delete(listener);
  };
}

export function getDriveAuthSnapshot(): DriveAuthSnapshot {
  return getSnapshot();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Initiates Loopback PKCE browser Google Sign-In via `/api/google-drive/auth/start`
 * and polls `/api/google-drive/auth/status` until connected or terminated.
 */
export async function googleDriveSignIn(opts?: {
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  user: DriveAuthUserSummary;
  accessToken: string;
}> {
  if (!canFetchDriveApi()) {
    throw new Error('Google Drive authentication endpoint is unavailable.');
  }

  const gen = ++activeSignInAttemptGen;
  cachedError = null;
  cachedErrorCode = null;

  const startRes = await driveFetch(authEndpoint('/api/google-drive/auth/start'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });

  if (!startRes.ok) {
    const parsed = await parseAuthError(
      startRes,
      `Failed to start Google Drive sign-in (${startRes.status})`,
    );
    if (gen !== activeSignInAttemptGen) {
      throw new Error('Google Sign-In was cancelled.');
    }
    if (
      startRes.status === 400 &&
      parsed.errorCode === 'GOOGLE_DRIVE_NOT_CONFIGURED'
    ) {
      configuredState = false;
      statusLoadedState = true;
    }
    authInProgressState = false;
    cachedAuthStage = 'failed';
    cachedErrorCode = parsed.errorCode ?? null;
    cachedAuthUrl = null;
    cachedError = parsed.message;
    notifySubscribers();
    throw new Error(parsed.message);
  }

  const started = (await startRes.json()) as {
    authUrl: string;
    attemptId: string;
    redirectUri: string;
    expiresAt: number;
  };

  if (gen !== activeSignInAttemptGen || opts?.signal?.aborted) {
    throw new Error('Google Sign-In was cancelled.');
  }

  const targetAttemptId = started.attemptId;
  configuredState = true;
  statusLoadedState = true;
  authInProgressState = true;
  cachedAttemptId = targetAttemptId ?? null;
  cachedAuthStage = 'waiting_callback';
  cachedErrorCode = null;
  cachedAuthUrl = started.authUrl;
  cachedError = null;
  notifySubscribers();

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      window.open(started.authUrl, '_blank', 'noopener,noreferrer');
    } catch {
      // Popup blockers leave the clickable fallback link visible via snapshot.authUrl
    }
  }

  const pollIntervalMs =
    opts?.pollIntervalMs ??
    pollIntervalOverrideMs ??
    (typeof window !== 'undefined'
      ? DEFAULT_BROWSER_POLL_INTERVAL_MS
      : DEFAULT_NODE_POLL_INTERVAL_MS);

  const maxWaitMs = opts?.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
  const expiresDeadline =
    typeof started.expiresAt === 'number' && started.expiresAt > Date.now()
      ? started.expiresAt + 5_000
      : Date.now() + maxWaitMs;
  const deadline = Math.min(Date.now() + maxWaitMs, expiresDeadline);

  let consecutivePollErrors = 0;

  while (true) {
    await sleepMs(pollIntervalMs);

    if (gen !== activeSignInAttemptGen) {
      throw new Error('Google Sign-In was cancelled.');
    }
    if (opts?.signal?.aborted) {
      authInProgressState = false;
      cachedAuthStage = 'cancelled';
      cachedAuthUrl = null;
      notifySubscribers();
      throw new Error('Google Sign-In was cancelled.');
    }

    let status: DriveAuthStatusResponse;
    try {
      status = await fetchStatusPayload();
      consecutivePollErrors = 0;
    } catch (pollErr) {
      if (gen !== activeSignInAttemptGen) {
        throw new Error('Google Sign-In was cancelled.');
      }
      consecutivePollErrors += 1;
      if (consecutivePollErrors >= 3 || Date.now() >= deadline) {
        authInProgressState = false;
        cachedAuthStage = 'failed';
        cachedAuthUrl = null;
        cachedError =
          pollErr instanceof Error
            ? pollErr.message
            : 'Failed while polling Google Sign-In status.';
        notifySubscribers();
        throw new Error(cachedError);
      }
      continue;
    }

    if (gen !== activeSignInAttemptGen) {
      throw new Error('Google Sign-In was cancelled.');
    }
    if (opts?.signal?.aborted) {
      authInProgressState = false;
      cachedAuthStage = 'cancelled';
      cachedAuthUrl = null;
      notifySubscribers();
      throw new Error('Google Sign-In was cancelled.');
    }

    const isOtherActiveAttempt = Boolean(
      targetAttemptId &&
        status.attemptId &&
        status.attemptId !== targetAttemptId &&
        (status.authInProgress === true || isPendingAuthStage(status.authStage)),
    );

    if (!isOtherActiveAttempt) {
      applyStatusResponse(status);
      if (
        status.attemptId === undefined &&
        targetAttemptId &&
        authInProgressState
      ) {
        cachedAttemptId = targetAttemptId;
      }
    }

    if (status.connected && !isOtherActiveAttempt) {
      authInProgressState = false;
      cachedAuthStage = 'succeeded';
      cachedErrorCode = null;
      cachedAuthUrl = null;
      cachedError = null;
      notifySubscribers();

      const accessToken = await getGoogleDriveAccessToken();
      if (!accessToken) {
        throw new Error(
          'Failed to retrieve Google Drive access token after sign-in.',
        );
      }
      const user = cachedUser ?? {
        uid: 'google-drive-user',
        email: null,
        displayName: null,
        photoURL: null,
      };
      return { user, accessToken };
    }

    const isSameAttemptPendingStage =
      Boolean(targetAttemptId) &&
      status.attemptId === targetAttemptId &&
      isPendingAuthStage(status.authStage);

    const keepPolling =
      status.authInProgress === true ||
      isSameAttemptPendingStage ||
      isPendingAuthStage(status.authStage);

    if (!keepPolling) {
      const msg =
        status.error ||
        (status.authStage === 'timed_out'
          ? 'Google Sign-In timed out. Please try again.'
          : status.authStage === 'cancelled'
            ? 'Google Sign-In was cancelled.'
            : 'Google Sign-In did not complete. Please try again.');
      authInProgressState = false;
      if (!status.authStage) {
        cachedAuthStage = 'failed';
      }
      cachedAuthUrl = null;
      cachedError = msg;
      notifySubscribers();
      throw new Error(msg);
    }

    if (Date.now() >= deadline) {
      const timeoutMsg = 'Google Sign-In timed out. Please try again.';
      authInProgressState = false;
      cachedAuthStage = 'timed_out';
      cachedErrorCode = 'timeout';
      cachedAuthUrl = null;
      cachedError = timeoutMsg;
      notifySubscribers();
      throw new Error(timeoutMsg);
    }

    notifySubscribers();
  }
}

export async function getGoogleDriveAccessToken(opts?: {
  forceRefresh?: boolean;
}): Promise<string | null> {
  const forceRefresh = Boolean(opts?.forceRefresh);
  if (!forceRefresh && hasValidCachedAccessToken()) {
    return cachedAccessToken;
  }
  if (!canFetchDriveApi()) {
    return null;
  }
  if (statusLoadedState && !connectedState && !forceRefresh) {
    return null;
  }

  if (forceRefresh && inFlightForceRefreshPromise) {
    return inFlightForceRefreshPromise;
  }
  if (!forceRefresh && inFlightTokenPromise) {
    return inFlightTokenPromise;
  }

  const runFetch = (async (): Promise<string | null> => {
    try {
      const url = authEndpoint(
        `/api/google-drive/auth/token${forceRefresh ? '?forceRefresh=1' : ''}`,
      );
      const res = await driveFetch(url, { method: 'GET' });

      if (res.status === 401) {
        const parsed = await parseAuthError(
          res,
          'Google Drive session expired or revoked.',
        );
        cachedAccessToken = null;
        cachedAccessTokenExpiresAt = 0;
        connectedState = false;
        statusLoadedState = true;
        if (parsed.errorCode === 'GOOGLE_DRIVE_TOKEN_REVOKED') {
          cachedError = parsed.message;
          cachedErrorCode = parsed.errorCode;
          cachedAuthStage = 'failed';
        }
        notifySubscribers();
        return null;
      }

      if (!res.ok) {
        // Keep `connectedState` intact on transient 502/503 upstream errors
        cachedAccessToken = null;
        cachedAccessTokenExpiresAt = 0;
        const parsed = await parseAuthError(
          res,
          `Failed to obtain Google Drive access token (${res.status})`,
        );
        throw new Error(parsed.message);
      }

      const payload = (await res.json()) as {
        accessToken?: string;
        expiresAt?: number;
      };
      if (!payload?.accessToken) {
        return null;
      }

      cachedAccessToken = payload.accessToken;
      cachedAccessTokenExpiresAt =
        typeof payload.expiresAt === 'number' && Number.isFinite(payload.expiresAt)
          ? payload.expiresAt
          : Date.now() + 300_000;
      connectedState = true;
      statusLoadedState = true;
      cachedAuthStage = 'succeeded';
      cachedErrorCode = null;
      cachedError = null;
      notifySubscribers();
      return cachedAccessToken;
    } finally {
      if (forceRefresh) {
        inFlightForceRefreshPromise = null;
      } else {
        inFlightTokenPromise = null;
      }
    }
  })();

  if (forceRefresh) {
    inFlightForceRefreshPromise = runFetch;
  } else {
    inFlightTokenPromise = runFetch;
  }

  return runFetch;
}

export async function saveGoogleDriveClientConfig(
  payload: SaveGoogleDriveClientConfigPayload,
): Promise<DriveAuthSnapshot> {
  if (!canFetchDriveApi()) {
    throw new Error('Google Drive client config endpoint is unavailable.');
  }
  const res = await driveFetch(
    authEndpoint('/api/google-drive/auth/client-config'),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    const parsed = await parseAuthError(
      res,
      `Failed to save Google Drive OAuth client configuration (${res.status})`,
    );
    throw new Error(parsed.message);
  }
  const data = (await res.json()) as {
    ok: boolean;
    status: DriveAuthStatusResponse;
  };
  if (data?.status) {
    applyStatusResponse(data.status);
  }
  notifySubscribers();
  return getSnapshot();
}

export async function clearGoogleDriveClientConfig(): Promise<DriveAuthSnapshot> {
  activeSignInAttemptGen += 1;
  if (!canFetchDriveApi()) {
    throw new Error('Google Drive client config endpoint is unavailable.');
  }
  const res = await driveFetch(
    authEndpoint('/api/google-drive/auth/client-config'),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clear: true }),
    },
  );
  if (!res.ok) {
    const parsed = await parseAuthError(
      res,
      `Failed to clear Google Drive OAuth client configuration (${res.status})`,
    );
    throw new Error(parsed.message);
  }
  const data = (await res.json()) as {
    ok: boolean;
    status: DriveAuthStatusResponse;
  };
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  cachedAttemptId = null;
  cachedAuthStage = 'idle';
  cachedErrorCode = null;
  cachedAuthUrl = null;
  authInProgressState = false;
  if (data?.status) {
    applyStatusResponse(data.status);
  }
  notifySubscribers();
  return getSnapshot();
}

export function clearExpiredDriveAccessToken(): void {
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  connectedState = false;
  notifySubscribers();
}

export async function googleDriveLogout(): Promise<void> {
  activeSignInAttemptGen += 1;
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  connectedState = false;
  authInProgressState = false;
  cachedAttemptId = null;
  cachedAuthStage = 'idle';
  cachedErrorCode = null;
  cachedUser = null;
  cachedAuthUrl = null;
  cachedError = null;
  notifySubscribers();

  if (!canFetchDriveApi()) {
    return;
  }
  try {
    const res = await driveFetch(authEndpoint('/api/google-drive/auth/logout'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        ok: boolean;
        status?: DriveAuthStatusResponse;
      };
      if (data?.status) {
        applyStatusResponse(data.status);
        notifySubscribers();
      }
    }
  } catch {
    // Local disconnect state is already cleared cleanly
  }
}

export function setDriveAuthFetchForTest(fetchImpl: typeof fetch | null): void {
  customFetchOverride = fetchImpl;
}

export function setDriveAuthPollIntervalForTest(ms: number | null): void {
  pollIntervalOverrideMs = ms;
}

export function resetDriveAuthStateForTest(): void {
  activeSignInAttemptGen += 1;
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
  configuredState = true;
  connectedState = false;
  authInProgressState = false;
  statusLoadedState = false;
  cachedAttemptId = null;
  cachedAuthStage = 'idle';
  cachedErrorCode = null;
  cachedUser = null;
  cachedScopes = [];
  cachedConfigSource = 'none';
  cachedClientIdHint = null;
  cachedError = null;
  cachedAuthUrl = null;
  inFlightStatusPromise = null;
  inFlightTokenPromise = null;
  inFlightForceRefreshPromise = null;
  customFetchOverride = null;
  pollIntervalOverrideMs = null;
  subscribers.clear();
}
