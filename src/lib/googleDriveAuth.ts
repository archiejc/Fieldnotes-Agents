import { getApiBaseUrl } from '../api/client';

/** Google Drive Desktop OAuth 2.0 scopes requested by the FieldNotes local loopback flow. */
export const GOOGLE_DRIVE_SCOPES = [
  'openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive',
] as const;

export type DriveConfigSource = 'env' | 'bundled' | 'user_file' | 'none';
export type DriveAuthStage = 'idle' | 'waiting_callback' | 'exchanging_token' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

export interface DriveAuthUserSummary { uid: string; email: string | null; displayName: string | null; photoURL: string | null }
export interface DriveAuthStatusResponse {
  configured: boolean; connected: boolean; authInProgress: boolean;
  attemptId?: string | null; authStage?: DriveAuthStage; errorCode?: string | null;
  user: { email: string | null; displayName: string | null; photoUrl: string | null } | null;
  scopes: string[]; configSource: DriveConfigSource; clientIdHint?: string | null; error?: string | null;
}
export interface DriveAuthSnapshot {
  configured: boolean; connected: boolean; authInProgress: boolean;
  attemptId?: string | null; authStage?: DriveAuthStage; errorCode?: string | null;
  statusLoaded: boolean; user: DriveAuthUserSummary | null; scopes: string[];
  configSource: DriveConfigSource; clientIdHint: string | null;
  hasAccessToken: boolean; needsAuth: boolean; error: string | null; authUrl: string | null;
}

export type SaveGoogleDriveClientConfigPayload =
  | { clientId: string; clientSecret?: string }
  | { credentialsJson: string | { installed?: { client_id?: string; client_secret?: string }; web?: { client_id?: string; client_secret?: string } } };

const TOKEN_REFRESH_BUFFER_MS = 30_000, BROWSER_POLL_MS = 800, NODE_POLL_MS = 10, SIGN_IN_TIMEOUT_MS = 190_000;
const CANCELLED_MSG = 'Google Sign-In was cancelled.';
const FALLBACK_USER: DriveAuthUserSummary = { uid: 'google-drive-user', email: null, displayName: null, photoURL: null };

interface AuthState {
  // Strictly in-memory OAuth access token (never written to localStorage/sessionStorage).
  accessToken: string | null; accessTokenExpiresAt: number;
  configured: boolean; connected: boolean; authInProgress: boolean; statusLoaded: boolean;
  attemptId: string | null; authStage: DriveAuthStage; errorCode: string | null;
  user: DriveAuthUserSummary | null; scopes: string[]; configSource: DriveConfigSource;
  clientIdHint: string | null; error: string | null; authUrl: string | null;
}

const createInitialState = (): AuthState => ({
  accessToken: null, accessTokenExpiresAt: 0, configured: true, connected: false,
  authInProgress: false, statusLoaded: false, attemptId: null, authStage: 'idle',
  errorCode: null, user: null, scopes: [], configSource: 'none',
  clientIdHint: null, error: null, authUrl: null,
});

const state: AuthState = createInitialState();
let attemptGen = 0;
let inFlightStatus: Promise<DriveAuthSnapshot> | null = null;
let inFlightToken: Promise<string | null> | null = null;
let inFlightForceToken: Promise<string | null> | null = null;
let customFetch: typeof fetch | null = null;
let pollIntervalOverride: number | null = null;
const subscribers = new Set<(snapshot: DriveAuthSnapshot) => void>();

const driveFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const fn = customFetch ?? globalThis.fetch;
  if (typeof fn !== 'function') throw new Error('Fetch implementation is unavailable for Google Drive auth.');
  return fn(input, init);
};
const canFetchApi = () => typeof window !== 'undefined' || customFetch !== null || getApiBaseUrl().length > 0;
const endpoint = (pathname: string) => `${getApiBaseUrl()}${pathname}`;
const hasValidToken = () => Boolean(state.accessToken) && Date.now() < state.accessTokenExpiresAt - TOKEN_REFRESH_BUFFER_MS;
const isPendingStage = (s?: DriveAuthStage) => s === 'waiting_callback' || s === 'exchanging_token';
const clearToken = () => {
  state.accessToken = null;
  state.accessTokenExpiresAt = 0;
};
const resetTransient = (stage: DriveAuthStage = 'idle') => {
  Object.assign(state, { authInProgress: false, attemptId: null, authStage: stage, errorCode: null, authUrl: null });
};
const toUser = (u: DriveAuthStatusResponse['user'] | null | undefined): DriveAuthUserSummary | null =>
  u ? { uid: (u.email || u.displayName || FALLBACK_USER.uid).trim(), email: u.email ?? null, displayName: u.displayName ?? null, photoURL: u.photoUrl ?? null } : null;

const getSnapshot = (): DriveAuthSnapshot => ({
  configured: state.configured, connected: state.connected, authInProgress: state.authInProgress,
  attemptId: state.attemptId, authStage: state.authStage, errorCode: state.errorCode,
  statusLoaded: state.statusLoaded, user: state.user, scopes: [...state.scopes],
  configSource: state.configSource, clientIdHint: state.clientIdHint,
  hasAccessToken: hasValidToken(), needsAuth: !state.connected, error: state.error, authUrl: state.authUrl,
});
const notify = () => {
  const snap = getSnapshot();
  for (const l of subscribers) l(snap);
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function applyStatus(status: DriveAuthStatusResponse): void {
  state.configured = Boolean(status.configured);
  state.connected = Boolean(status.connected);
  state.authInProgress = Boolean(status.authInProgress || (!state.connected && isPendingStage(status.authStage)));
  state.statusLoaded = true;
  state.attemptId = status.attemptId ?? null;
  state.authStage = status.authStage !== undefined
    ? status.authStage
    : state.connected ? 'succeeded' : state.authInProgress ? 'waiting_callback' : status.error ? 'failed' : 'idle';
  state.errorCode = status.errorCode ?? null;
  state.user = toUser(status.user);
  state.scopes = Array.isArray(status.scopes) ? [...status.scopes] : [];
  state.configSource = status.configSource ?? 'none';
  state.clientIdHint = status.clientIdHint ?? null;
  state.error = status.error ?? null;
  if (!state.connected) clearToken();
  if (!state.authInProgress) state.authUrl = null;
}

async function parseError(res: Response, fallback: string): Promise<{ message: string; errorCode?: string }> {
  try {
    const b = (await res.json()) as { message?: string; error?: string; errorCode?: string; code?: string };
    const message = (typeof b?.message === 'string' && b.message.trim()) ? b.message
      : (typeof b?.error === 'string' && b.error.trim()) ? b.error : fallback;
    return { message, errorCode: b?.errorCode ?? b?.code ?? (typeof b?.error === 'string' ? b.error : undefined) };
  } catch {
    return { message: fallback };
  }
}

async function fetchStatus(): Promise<DriveAuthStatusResponse> {
  const res = await driveFetch(endpoint('/api/google-drive/auth/status'), { method: 'GET' });
  if (!res.ok) throw new Error((await parseError(res, `Failed to read Google Drive status (${res.status})`)).message);
  return (await res.json()) as DriveAuthStatusResponse;
}

async function postAuth(pathname: string, body: unknown, fallbackPrefix: string): Promise<Response> {
  const res = await driveFetch(endpoint(pathname), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) {
    const parsed = await parseError(res, `${fallbackPrefix} (${res.status})`);
    const err = Object.assign(new Error(parsed.message), { status: res.status, errorCode: parsed.errorCode });
    throw err;
  }
  return res;
}

function failSignIn(stage: DriveAuthStage, message: string, errorCode?: string | null): never {
  state.authInProgress = false;
  state.authStage = stage;
  if (errorCode !== undefined) state.errorCode = errorCode;
  state.authUrl = null;
  state.error = message;
  notify();
  throw new Error(message);
}

const isGuestBrowserMode = (): boolean =>
  customFetch === null &&
  typeof document !== 'undefined' &&
  document.documentElement?.getAttribute('data-fn-guest') === 'true';

export async function refreshDriveAuthStatus(): Promise<DriveAuthSnapshot> {
  if (!canFetchApi()) return getSnapshot();
  if (isGuestBrowserMode()) {
    applyStatus({
      configured: false,
      connected: false,
      authInProgress: false,
      user: null,
      scopes: [],
      configSource: 'none',
    });
    notify();
    return getSnapshot();
  }
  if (inFlightStatus) return inFlightStatus;
  inFlightStatus = (async () => {
    try {
      applyStatus(await fetchStatus());
    } catch (err) {
      state.statusLoaded = true;
      state.error = err instanceof Error ? err.message : 'Failed to check Google Drive connection status.';
    } finally {
      inFlightStatus = null;
      notify();
    }
    return getSnapshot();
  })();
  return inFlightStatus;
}

/** Subscribes to Google Drive Desktop OAuth state and hydrates from `/api/google-drive/auth/status`. */
export function initDriveAuth(
  onAuthSuccess?: (user: DriveAuthUserSummary, token: string) => void,
  onAuthFailure?: () => void,
): () => void {
  const unsub = subscribeDriveAuth((snap) => {
    if (snap.connected) onAuthSuccess?.(snap.user ?? { ...FALLBACK_USER }, state.accessToken ?? '');
    else onAuthFailure?.();
  });
  if (canFetchApi()) void refreshDriveAuthStatus();
  return unsub;
}

export function subscribeDriveAuth(listener: (snapshot: DriveAuthSnapshot) => void): () => void {
  subscribers.add(listener);
  listener(getSnapshot());
  return () => { subscribers.delete(listener); };
}

export function getDriveAuthSnapshot(): DriveAuthSnapshot {
  return getSnapshot();
}

/** Initiates Loopback PKCE browser sign-in via `/start` and polls `/status` until terminal. */
export async function googleDriveSignIn(opts?: {
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ user: DriveAuthUserSummary; accessToken: string }> {
  if (!canFetchApi()) throw new Error('Google Drive authentication endpoint is unavailable.');
  const gen = ++attemptGen;
  state.error = null;
  state.errorCode = null;

  let startRes: Response;
  try {
    startRes = await postAuth('/api/google-drive/auth/start', {}, 'Failed to start Google Drive sign-in');
  } catch (err) {
    if (gen !== attemptGen) throw new Error(CANCELLED_MSG);
    const e = err as Error & { status?: number; errorCode?: string };
    if (e.status === 400 && e.errorCode === 'GOOGLE_DRIVE_NOT_CONFIGURED') {
      state.configured = false;
      state.statusLoaded = true;
    }
    failSignIn('failed', e.message, e.errorCode ?? null);
  }

  const started = (await startRes.json()) as { authUrl: string; attemptId: string; redirectUri: string; expiresAt: number };
  if (gen !== attemptGen || opts?.signal?.aborted) throw new Error(CANCELLED_MSG);

  const targetId = started.attemptId;
  Object.assign(state, {
    configured: true, statusLoaded: true, authInProgress: true, attemptId: targetId ?? null,
    authStage: 'waiting_callback' as DriveAuthStage, errorCode: null, authUrl: started.authUrl, error: null,
  });
  notify();

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try { window.open(started.authUrl, '_blank', 'noopener,noreferrer'); } catch { /* fallback link shown */ }
  }

  const pollMs = opts?.pollIntervalMs ?? pollIntervalOverride ?? (typeof window !== 'undefined' ? BROWSER_POLL_MS : NODE_POLL_MS);
  const maxWaitMs = opts?.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const deadline = Math.min(
    Date.now() + maxWaitMs,
    typeof started.expiresAt === 'number' && started.expiresAt > Date.now() ? started.expiresAt + 5_000 : Date.now() + maxWaitMs,
  );
  let pollErrors = 0;

  const guardCancel = () => {
    if (gen !== attemptGen) throw new Error(CANCELLED_MSG);
    if (opts?.signal?.aborted) {
      Object.assign(state, { authInProgress: false, authStage: 'cancelled' as DriveAuthStage, authUrl: null });
      notify();
      throw new Error(CANCELLED_MSG);
    }
  };

  while (true) {
    await sleep(pollMs);
    guardCancel();
    let status: DriveAuthStatusResponse;
    try {
      status = await fetchStatus();
      pollErrors = 0;
    } catch (pollErr) {
      if (gen !== attemptGen) throw new Error(CANCELLED_MSG);
      if (++pollErrors >= 3 || Date.now() >= deadline) {
        failSignIn('failed', pollErr instanceof Error ? pollErr.message : 'Failed while polling Google Sign-In status.');
      }
      continue;
    }
    guardCancel();

    const otherActive = Boolean(
      targetId && status.attemptId && status.attemptId !== targetId && (status.authInProgress || isPendingStage(status.authStage)),
    );
    if (!otherActive) {
      applyStatus(status);
      if (status.attemptId === undefined && targetId && state.authInProgress) state.attemptId = targetId;
    }

    if (status.connected && !otherActive) {
      Object.assign(state, { authInProgress: false, authStage: 'succeeded' as DriveAuthStage, errorCode: null, authUrl: null, error: null });
      notify();
      const accessToken = await getGoogleDriveAccessToken();
      if (!accessToken) throw new Error('Failed to retrieve Google Drive access token after sign-in.');
      return { user: state.user ?? { ...FALLBACK_USER }, accessToken };
    }

    if (!(status.authInProgress === true || isPendingStage(status.authStage))) {
      const msg = status.error || (status.authStage === 'timed_out' ? 'Google Sign-In timed out. Please try again.' : status.authStage === 'cancelled' ? CANCELLED_MSG : 'Google Sign-In did not complete. Please try again.');
      failSignIn(status.authStage || 'failed', msg);
    }
    if (Date.now() >= deadline) failSignIn('timed_out', 'Google Sign-In timed out. Please try again.', 'timeout');
    notify();
  }
}

export async function getGoogleDriveAccessToken(opts?: { forceRefresh?: boolean }): Promise<string | null> {
  const force = Boolean(opts?.forceRefresh);
  if (!force && hasValidToken()) return state.accessToken;
  if (!canFetchApi()) return null;
  if (state.statusLoaded && !state.connected && !force) return null;

  const existing = force ? inFlightForceToken : inFlightToken;
  if (existing) return existing;

  const run = (async (): Promise<string | null> => {
    try {
      const res = await driveFetch(endpoint(`/api/google-drive/auth/token${force ? '?forceRefresh=1' : ''}`), { method: 'GET' });
      if (res.status === 401) {
        const parsed = await parseError(res, 'Google Drive session expired or revoked.');
        clearToken();
        state.connected = false;
        state.statusLoaded = true;
        if (parsed.errorCode === 'GOOGLE_DRIVE_TOKEN_REVOKED') {
          Object.assign(state, { error: parsed.message, errorCode: parsed.errorCode, authStage: 'failed' as DriveAuthStage });
        }
        notify();
        return null;
      }
      if (!res.ok) {
        // Keep `connected` intact on transient 502/503 upstream errors.
        clearToken();
        throw new Error((await parseError(res, `Failed to obtain Google Drive access token (${res.status})`)).message);
      }
      const payload = (await res.json()) as { accessToken?: string; expiresAt?: number };
      if (!payload?.accessToken) return null;
      state.accessToken = payload.accessToken;
      state.accessTokenExpiresAt = typeof payload.expiresAt === 'number' && Number.isFinite(payload.expiresAt) ? payload.expiresAt : Date.now() + 300_000;
      Object.assign(state, { connected: true, statusLoaded: true, authStage: 'succeeded' as DriveAuthStage, errorCode: null, error: null });
      notify();
      return state.accessToken;
    } finally {
      if (force) inFlightForceToken = null;
      else inFlightToken = null;
    }
  })();

  if (force) inFlightForceToken = run;
  else inFlightToken = run;
  return run;
}

async function mutateConfig(body: unknown, fallback: string, reset: boolean): Promise<DriveAuthSnapshot> {
  if (!canFetchApi()) throw new Error('Google Drive client config endpoint is unavailable.');
  const res = await postAuth('/api/google-drive/auth/client-config', body, fallback);
  const data = (await res.json()) as { ok: boolean; status: DriveAuthStatusResponse };
  if (reset) {
    clearToken();
    resetTransient('idle');
  }
  if (data?.status) applyStatus(data.status);
  notify();
  return getSnapshot();
}

export const saveGoogleDriveClientConfig = (payload: SaveGoogleDriveClientConfigPayload): Promise<DriveAuthSnapshot> =>
  mutateConfig(payload, 'Failed to save Google Drive OAuth client configuration', false);

export const clearGoogleDriveClientConfig = (): Promise<DriveAuthSnapshot> => {
  attemptGen += 1;
  return mutateConfig({ clear: true }, 'Failed to clear Google Drive OAuth client configuration', true);
};

export function clearExpiredDriveAccessToken(): void {
  clearToken();
  state.connected = false;
  notify();
}

export async function googleDriveLogout(): Promise<void> {
  attemptGen += 1;
  clearToken();
  Object.assign(state, { connected: false, user: null, error: null });
  resetTransient('idle');
  notify();
  if (!canFetchApi()) return;
  try {
    const res = await postAuth('/api/google-drive/auth/logout', {}, 'Failed to log out of Google Drive');
    const data = (await res.json()) as { ok: boolean; status?: DriveAuthStatusResponse };
    if (data?.status) {
      applyStatus(data.status);
      notify();
    }
  } catch { /* Local disconnect state is already cleared cleanly. */ }
}

export function setDriveAuthFetchForTest(fetchImpl: typeof fetch | null): void { customFetch = fetchImpl; }
export function setDriveAuthPollIntervalForTest(ms: number | null): void { pollIntervalOverride = ms; }
export function resetDriveAuthStateForTest(): void {
  attemptGen += 1;
  Object.assign(state, createInitialState());
  inFlightStatus = null;
  inFlightToken = null;
  inFlightForceToken = null;
  customFetch = null;
  pollIntervalOverride = null;
  subscribers.clear();
}
